const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CONFIG = {
  timeout: 60000,
  navigationTimeout: 60000,
  sessionsDir: path.join(__dirname, 'sessions'),
  reportsDir: path.join(__dirname, 'reports'),
  statusPriority: ['publish', 'draft', 'pending', 'private', 'future'],
  pageSize: 100,
};

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, answer => {
    rl.close();
    resolve(answer.trim());
  }));
}

function normalizeSiteUrl(input) {
  let value = input.trim();
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

function joinSitePath(siteUrl, suffix) {
  return `${siteUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`;
}

function sessionFileFor(siteUrl) {
  const u = new URL(siteUrl);
  const pathPart = u.pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9._-]+/gi, '_');
  const name = pathPart ? `${u.hostname}_${pathPart}.json` : `${u.hostname}.json`;
  return path.join(CONFIG.sessionsDir, name);
}

function safeSitePart(siteUrl) {
  const u = new URL(siteUrl);
  return `${u.hostname}${u.pathname}`.replace(/\/+$/, '').replace(/[^a-z0-9._-]+/gi, '_');
}

async function isAuthenticated(page, siteUrl) {
  const adminUrl = joinSitePath(siteUrl, 'wp-admin/');
  try {
    await page.goto(adminUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.navigationTimeout });
    await page.waitForTimeout(900);
  } catch {
    return false;
  }

  const current = page.url();
  if (/wp-login\.php/i.test(current)) return false;
  if (/login\.microsoftonline\.com|accounts\.google\.com|okta\.com|auth0\.com/i.test(current)) return false;

  const loginForm = await page.locator('#loginform, input[name="log"], input[name="pwd"]').count().catch(() => 0);
  if (loginForm) return false;

  const markers = await page.locator(
    '#wpadminbar, #wpbody, #wpbody-content, #wpcontent, body.wp-admin, a[href*="wp-login.php?action=logout"]'
  ).count().catch(() => 0);

  return markers > 0;
}

async function getRestNonce(page) {
  return page.evaluate(() => {
    if (window.wpApiSettings?.nonce) return window.wpApiSettings.nonce;
    try {
      if (window.wp?.api?.settings?.get) {
        const nonce = window.wp.api.settings.get('nonce');
        if (nonce) return nonce;
      }
    } catch {}
    return null;
  }).catch(() => null);
}

async function browserRestGet(page, url, nonce) {
  return page.evaluate(async ({ url, nonce }) => {
    try {
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: nonce ? { 'X-WP-Nonce': nonce } : {},
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      const headers = {};
      for (const [key, value] of response.headers.entries()) headers[key.toLowerCase()] = value;
      return {
        ok: response.ok,
        status: response.status,
        headers,
        json,
        text: text.slice(0, 1000),
      };
    } catch (error) {
      return { ok: false, status: 0, headers: {}, json: null, text: '', error: error.message };
    }
  }, { url, nonce });
}

function reportFilesForSite(siteUrl) {
  if (!fs.existsSync(CONFIG.reportsDir)) return [];
  const prefix = `post-types-${safeSitePart(siteUrl)}-`;
  return fs.readdirSync(CONFIG.reportsDir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.json'))
    .map(name => ({ name, path: path.join(CONFIG.reportsDir, name), mtime: fs.statSync(path.join(CONFIG.reportsDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

function loadPhase2AReport(siteUrl) {
  const files = reportFilesForSite(siteUrl);
  for (const file of files) {
    try {
      const report = JSON.parse(fs.readFileSync(file.path, 'utf8'));
      if (report?.phase === '2A' && Array.isArray(report.postTypes)) {
        return { report, file: file.path };
      }
    } catch {}
  }
  return null;
}

function getStatusCountsFromRow(row) {
  const b = row.statusBreakdown || {};
  return CONFIG.statusPriority
    .map(status => ({ slug: status, count: Number(b[status]?.count) }))
    .filter(item => Number.isFinite(item.count) && item.count > 0);
}

function titleFromPost(post) {
  if (!post?.title) return '';
  if (typeof post.title === 'string') return post.title;
  if (typeof post.title.rendered === 'string') return post.title.rendered;
  return '';
}

async function getAllContentForStatus(page, collectionUrl, status, nonce, expectedCount) {
  const items = [];
  let pageNumber = 1;
  let lastTotal = null;

  while (true) {
    const url = new URL(collectionUrl);
    url.searchParams.set('per_page', String(CONFIG.pageSize));
    url.searchParams.set('page', String(pageNumber));
    url.searchParams.set('status', status);
    url.searchParams.set('_fields', 'id,slug,title,status,date,modified,link,type');

    const response = await browserRestGet(page, url.toString(), nonce);

    if (!response.ok) {
      return {
        ok: false,
        status: `HTTP_${response.status}`,
        items,
        pagesRequested: pageNumber,
        totalHeader: lastTotal,
        error: response.text || response.error || '',
      };
    }

    if (!Array.isArray(response.json)) {
      return { ok: false, status: 'INVALID_RESPONSE', items, pagesRequested: pageNumber, totalHeader: lastTotal };
    }

    const headerTotal = Number(response.headers['x-wp-total']);
    const headerPages = Number(response.headers['x-wp-totalpages']);
    if (Number.isFinite(headerTotal)) lastTotal = headerTotal;

    for (const post of response.json) {
      items.push({
        id: post.id,
        slug: post.slug || '',
        title: titleFromPost(post),
        status: post.status || status,
        date: post.date || null,
        modified: post.modified || null,
        link: post.link || null,
        type: post.type || null,
      });
    }

    if (response.json.length === 0) break;
    if (Number.isFinite(headerPages) && pageNumber >= headerPages) break;
    if (response.json.length < CONFIG.pageSize) break;
    if (Number.isFinite(lastTotal) && items.length >= lastTotal) break;
    if (pageNumber >= 10000) break;

    pageNumber += 1;
  }

  return {
    ok: true,
    status: 'OK',
    items,
    pagesRequested: pageNumber,
    totalHeader: lastTotal,
    expectedCount,
  };
}

async function getAllContent(page, postType, nonce) {
  const statusCounts = getStatusCountsFromRow(postType);
  const all = [];
  const statusResults = {};

  for (const { slug, count } of statusCounts) {
    console.log(`      ${slug}: retrieving ${count} item(s)...`);
    const result = await getAllContentForStatus(page, postType.collectionUrl, slug, nonce, count);
    statusResults[slug] = {
      expectedCount: count,
      retrievedCount: result.items.length,
      status: result.status,
      totalHeader: result.totalHeader,
      pagesRequested: result.pagesRequested,
    };

    if (result.ok) all.push(...result.items);
    else console.log(`      ⚠️  ${postType.name} / ${slug}: ${result.status}`);
  }

  const unique = new Map();
  for (const item of all) unique.set(`${item.type || postType.slug}:${item.id}`, item);

  return { items: [...unique.values()], statusResults };
}

function buildEditUrl(siteUrl, postId) {
  const url = new URL(joinSitePath(siteUrl, 'wp-admin/post.php'));
  url.searchParams.set('post', String(postId));
  url.searchParams.set('action', 'edit');
  return url.toString();
}

async function detectEditor(page, editUrl) {
  try {
    await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.navigationTimeout });
    await page.waitForTimeout(1200);

    const currentUrl = page.url();
    const loginVisible = await page.locator('#loginform, input[name="log"], input[name="pwd"]').count().catch(() => 0);
    if (loginVisible || /wp-login\.php/i.test(currentUrl)) {
      return { editor: 'Authentication Required', confidence: 'HIGH', reason: 'Edit URL redirected to WordPress login.' };
    }

    const result = await page.evaluate(() => {
      const selectors = {
        gutenberg: [
          '.block-editor-page',
          '.block-editor',
          '.edit-post-layout',
          '.interface-interface-skeleton',
          '#editor .block-editor-block-list__layout',
          '.wp-block-post-title',
        ],
        classic: [
          '#postdivrich',
          '#wp-content-editor-tools',
          '#wp-content-editor-container',
          '#content_ifr',
          '.wp-editor-area',
          '#wp-content-editor-tools .wp-editor-tabs',
        ],
      };

      const has = list => list.some(selector => !!document.querySelector(selector));
      const bodyClass = document.body?.className || '';

      if (has(selectors.gutenberg) || /block-editor|gutenberg/i.test(bodyClass)) {
        return { editor: 'Gutenberg', confidence: 'HIGH', reason: 'Gutenberg editor UI markers detected.' };
      }

      if (has(selectors.classic) || /wp-editor|classic-editor/i.test(bodyClass)) {
        return { editor: 'Classic Editor', confidence: 'HIGH', reason: 'Classic Editor UI markers detected.' };
      }

      const iframeCount = document.querySelectorAll('iframe').length;
      const text = (document.body?.innerText || '').slice(0, 20000);
      if (/Edit with Gutenberg|Switch to block editor/i.test(text)) {
        return { editor: 'Classic Editor', confidence: 'MEDIUM', reason: 'Classic editor page exposes Gutenberg switch text.' };
      }

      return {
        editor: 'Other / Custom / Unknown',
        confidence: 'LOW',
        reason: `No known Gutenberg or Classic Editor markers detected (iframes: ${iframeCount}).`,
      };
    });

    return result;
  } catch (error) {
    return { editor: 'Detection Error', confidence: 'LOW', reason: error.message };
  }
}

function chooseRepresentative(items) {
  for (const status of CONFIG.statusPriority) {
    const item = items.find(candidate => candidate.status === status);
    if (item) return item;
  }
  return items[0] || null;
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function findRepresentativeItem(page, collectionUrl, status, nonce) {
  if (!collectionUrl) return null;

  const url = new URL(collectionUrl);
  url.searchParams.set('per_page', '1');
  url.searchParams.set('page', '1');
  url.searchParams.set('status', status);
  url.searchParams.set('_fields', 'id,slug,title,status,date,modified,link,type');

  const response = await browserRestGet(page, url.toString(), nonce);
  if (!response.ok || !Array.isArray(response.json) || response.json.length === 0) return null;

  const post = response.json[0];
  return {
    id: post.id,
    slug: post.slug || '',
    title: titleFromPost(post),
    status: post.status || status,
    date: post.date || null,
    modified: post.modified || null,
    link: post.link || null,
    type: post.type || null,
  };
}

async function findRepresentativeForPostType(page, postType, nonce) {
  const breakdown = postType.statusBreakdown || {};
  const priority = CONFIG.statusPriority;

  for (const status of priority) {
    const count = Number(breakdown?.[status]?.count);
    if (!Number.isFinite(count) || count <= 0) continue;

    console.log(`   🔎 Looking for one ${status} representative...`);
    const item = await findRepresentativeItem(page, postType.collectionUrl, status, nonce);
    if (item) return item;
  }

  return null;
}

function statusCount(breakdown, status) {
  const count = Number(breakdown?.[status]?.count);
  return Number.isFinite(count) ? count : null;
}

function totalFromPostType(postType) {
  if (Number.isFinite(Number(postType.count))) return Number(postType.count);
  const breakdown = postType.statusBreakdown || {};
  const counts = CONFIG.statusPriority
    .map(status => Number(breakdown?.[status]?.count))
    .filter(Number.isFinite);
  return counts.length ? counts.reduce((a, b) => a + b, 0) : null;
}

async function main() {
  console.log(`
================================================
 WordPress Gutenberg Block Crash Scanner
 Editor Classification — Post Type Editor Detection
================================================
`);

  const raw = process.env.SCAN_SITE_URL || await ask('Enter WordPress site URL:\n> ');
  if (!raw) throw new Error('A site URL is required.');

  const siteUrl = normalizeSiteUrl(raw);
  const sessionFile = sessionFileFor(siteUrl);
  console.log(`\n🎯 Target site: ${siteUrl}`);

  if (!fs.existsSync(sessionFile)) {
    console.log(`\n❌ No saved Phase 1 session found for this site.`);
    console.log(`   Expected: ${sessionFile}`);
    console.log('   Run "npm run authentication" for this exact site first.');
    process.exitCode = 1;
    return;
  }

  const phase2a = loadPhase2AReport(siteUrl);
  if (!phase2a) {
    console.log('\n❌ No Content Discovery JSON report was found for this site.');
    console.log('   Run "npm run content-discovery" first, then run Phase 2B v2.');
    process.exitCode = 1;
    return;
  }

  console.log(`📄 Using Content Discovery report: ${phase2a.file}`);

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ storageState: sessionFile });
  const page = await context.newPage();

  try {
    console.log('\n🔎 Validating saved session...');
    if (!(await isAuthenticated(page, siteUrl))) {
      console.log('❌ Saved session is no longer authenticated.');
      console.log('   Run "npm run authentication" to refresh it.');
      process.exitCode = 1;
      return;
    }
    console.log('✅ Saved session is valid.');

    const nonce = await getRestNonce(page);
    if (!nonce) {
      throw new Error('WordPress REST nonce was not found on /wp-admin/. Refresh the Phase 1 session and retry.');
    }
    console.log('✅ Authenticated REST nonce detected.');

    const postTypes = (phase2a.report.postTypes || []).filter(type => type?.collectionUrl);
    console.log(`\n📚 Content Discovery supplied ${postTypes.length} post type(s).`);
    console.log('   Phase 2B v2 will NOT download the full content inventory.');
    console.log('   One representative item will be retrieved per non-empty post type.');

    const summaries = [];

    for (const postType of postTypes) {
      const name = postType.name || postType.restName || postType.slug;
      const total = totalFromPostType(postType);
      const breakdown = postType.statusBreakdown || {};

      console.log(`\n▶ ${name} (${postType.slug})`);
      console.log(`   Total content: ${total ?? 'Unknown'}`);

      // Skip editor detection entirely when Content Discovery confirms there is no content.
      const statusCounts = CONFIG.statusPriority
        .map(status => statusCount(breakdown, status))
        .filter(count => count !== null);
      const hasKnownZeroContent = statusCounts.length > 0 && statusCounts.every(count => count === 0);

      if (total === 0 || hasKnownZeroContent) {
        console.log('   ⏭️  No content found. Skipping editor detection.');
        summaries.push({
          postType: name,
          slug: postType.slug,
          total: 0,
          published: statusCount(breakdown, 'publish'),
          scheduled: statusCount(breakdown, 'future'),
          draft: statusCount(breakdown, 'draft'),
          pending: statusCount(breakdown, 'pending'),
          private: statusCount(breakdown, 'private'),
          representativeId: null,
          representativeStatus: null,
          representativeTitle: null,
          representativePublicUrl: null,
          representativeEditUrl: null,
          editor: 'Not Applicable',
          editorConfidence: 'N/A',
          scanEligible: false,
          detectionReason: 'Skipped because this post type contains no content.',
          editorCheck: 'Skipped',
        });
        continue;
      }

      const representative = await findRepresentativeForPostType(page, postType, nonce);

      let editorResult = {
        editor: 'No Content',
        confidence: 'N/A',
        reason: 'No content item was available for representative detection.',
      };
      let editUrl = '';

      if (representative) {
        editUrl = buildEditUrl(siteUrl, representative.id);
        console.log(`   🔬 Representative: #${representative.id} — ${representative.title || '(untitled)'} [${representative.status}]`);
        console.log('   🔎 Opening exactly ONE editor page for this post type...');
        editorResult = await detectEditor(page, editUrl);
        console.log(`   🧩 Editor: ${editorResult.editor} (${editorResult.confidence})`);
      } else {
        console.log('   ⚪ No representative content item found; no editor page opened.');
      }

      const scanEligible = editorResult.editor === 'Gutenberg';
      summaries.push({
        postType: name,
        slug: postType.slug,
        total,
        published: statusCount(breakdown, 'publish'),
        scheduled: statusCount(breakdown, 'future'),
        draft: statusCount(breakdown, 'draft'),
        pending: statusCount(breakdown, 'pending'),
        private: statusCount(breakdown, 'private'),
        representativeId: representative?.id ?? null,
        representativeStatus: representative?.status ?? null,
        representativeTitle: representative?.title ?? null,
        representativePublicUrl: representative?.link ?? null,
        representativeEditUrl: editUrl || null,
        editor: editorResult.editor,
        editorConfidence: editorResult.confidence,
        scanEligible,
        detectionReason: editorResult.reason,
        editorCheck: representative ? 'Checked' : 'Skipped',
      });

      // Return to the stable admin page before the next post type. This is only one admin
      // navigation per post type and is NOT an edit.php navigation.
      await page.goto(joinSitePath(siteUrl, 'wp-admin/'), {
        waitUntil: 'domcontentloaded',
        timeout: CONFIG.navigationTimeout,
      }).catch(() => {});
      await page.waitForTimeout(200);
    }

    console.log(`
================================================
 PHASE 2B v2 — EDITOR CLASSIFICATION
================================================
Site: ${siteUrl}
`);

    console.table(summaries.map(row => ({
      'Post Type': row.postType,
      Slug: row.slug,
      Total: row.total ?? 'Unknown',
      Published: row.published ?? 0,
      Draft: row.draft ?? 0,
      Pending: row.pending ?? 0,
      Private: row.private ?? 0,
      Scheduled: row.scheduled ?? 0,
      Representative: row.representativeId ? `#${row.representativeId}` : '—',
      Editor: row.editor,
      'Editor Check': row.editorCheck || 'Checked',
      Eligible: row.scanEligible ? 'Yes' : 'No',
    })));

    const editorVisitCount = summaries.filter(row => row.representativeId).length;
    const eligibleTypes = summaries.filter(row => row.scanEligible);
    const eligibleItems = eligibleTypes.reduce((sum, row) => sum + (Number.isFinite(row.total) ? row.total : 0), 0);

    console.log(`Post types classified: ${summaries.length}`);
    console.log(`Representative editor pages opened: ${editorVisitCount}`);
    console.log(`Gutenberg post types: ${eligibleTypes.length}`);
    console.log(`Gutenberg content represented by those post types: ${eligibleItems}`);
    console.log('Full content inventory downloaded: 0');

    fs.mkdirSync(CONFIG.reportsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const baseName = `editor-classification-${safeSitePart(siteUrl) || 'site'}-${stamp}`;
    const jsonFile = path.join(CONFIG.reportsDir, `${baseName}.json`);
    const csvFile = path.join(CONFIG.reportsDir, `${baseName}.csv`);

    fs.writeFileSync(jsonFile, JSON.stringify({
      phase: '2B',
      version: '2',
      site: siteUrl,
      generatedAt: new Date().toISOString(),
      sourcePhase2AReport: phase2a.file,
      strategy: {
        fullContentInventoryDownloaded: false,
        representativeOnly: true,
        representativeStatusPriority: CONFIG.statusPriority,
        maxEditorVisitsPerPostType: 1,
      },
      postTypeSummaries: summaries,
    }, null, 2));

    const headers = [
      'Post Type', 'Slug', 'Total', 'Published', 'Scheduled', 'Draft', 'Pending', 'Private',
      'Representative ID', 'Representative Status', 'Representative Title',
      'Representative Public URL', 'Representative Edit URL', 'Editor',
      'Editor Confidence', 'Scan Eligible', 'Detection Reason'
    ];
    const lines = [headers.join(',')];
    for (const row of summaries) {
      lines.push([
        row.postType, row.slug, row.total, row.published, row.scheduled, row.draft,
        row.pending, row.private, row.representativeId, row.representativeStatus,
        row.representativeTitle, row.representativePublicUrl, row.representativeEditUrl,
        row.editor, row.editorConfidence, row.scanEligible, row.editorCheck, row.detectionReason,
      ].map(csvEscape).join(','));
    }
    fs.writeFileSync(csvFile, lines.join('\n'));

    console.log('\n📄 Phase 2B v2 reports saved:');
    console.log(`   ${jsonFile}`);
    console.log(`   ${csvFile}`);
    console.log('\n🚫 No full content inventory was downloaded.');
    console.log('🚫 No millions-of-rows CSV was generated.');
    console.log('🚫 No Gutenberg block-crash scan was performed.');
    console.log('\n✅ Phase 2B v2 complete.');
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch(error => {
  console.error('\n❌ Phase 2B v2 failed:', error.message);
  process.exitCode = 1;
});
