const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CONFIG = {
  timeout: 60000,
  sessionsDir: path.join(__dirname, 'sessions'),
  reportsDir: path.join(__dirname, 'reports'),
  statuses: [
    { slug: 'publish', name: 'Published' },
    { slug: 'future', name: 'Scheduled' },
    { slug: 'draft', name: 'Draft' },
    { slug: 'pending', name: 'Pending' },
    { slug: 'private', name: 'Private' },
  ],
  // REST exposes a number of internal/plugin object types that are not editorial
  // post types and cannot be scanned as normal post collections.
  excludedTypes: new Set([
    'attachment',
    'nav_menu_item',
    'wp_block',
    'wp_template',
    'wp_template_part',
    'wp_navigation',
    'wp_font_face',
    'wp_font_family',
    'wp_global_styles',
    'jp_act_log_event',
    'jp_pay_order',
    'jp_pay_product',
    'jp_search_overlay',
    'jetpack_form',
    'feedback',
  ]),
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
  const base = siteUrl.replace(/\/+$/, '');
  return `${base}/${suffix.replace(/^\/+/, '')}`;
}

function sessionFileFor(siteUrl) {
  const u = new URL(siteUrl);
  const pathPart = u.pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9._-]+/gi, '_');
  const name = pathPart ? `${u.hostname}_${pathPart}.json` : `${u.hostname}.json`;
  return path.join(CONFIG.sessionsDir, name);
}

async function isAuthenticated(page, siteUrl) {
  const adminUrl = joinSitePath(siteUrl, 'wp-admin/');
  try {
    await page.goto(adminUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.timeout });
    await page.waitForTimeout(1000);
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

/**
 * All REST work after authentication is executed from the authenticated browser
 * page. This is intentional: WordPress cookie authentication for edit/private
 * content requires the REST nonce (X-WP-Nonce). The earlier v2 implementation
 * used context.request without supplying that nonce, which caused HTTP 401 for
 * published content and HTTP 400 for the other statuses.
 */
async function getRestNonce(page) {
  return page.evaluate(() => {
    if (window.wpApiSettings?.nonce) return window.wpApiSettings.nonce;

    // Some WordPress/plugin versions expose the REST nonce through wp.api.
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

async function discoverFromRest(page, siteUrl, nonce) {
  const endpoint = joinSitePath(siteUrl, 'wp-json/wp/v2/types?context=edit');
  let res = await browserRestGet(page, endpoint, nonce);

  // If context=edit is rejected, fall back to the public type registry. Counts
  // for non-public statuses still use the authenticated nonce later.
  if (!res.ok || !res.json || Array.isArray(res.json)) {
    const publicEndpoint = joinSitePath(siteUrl, 'wp-json/wp/v2/types');
    res = await browserRestGet(page, publicEndpoint, nonce);
    if (!res.ok || !res.json || Array.isArray(res.json)) {
      return { endpoint: null, found: new Map(), error: `HTTP_${res.status}` };
    }
  }

  const found = new Map();

  for (const [key, type] of Object.entries(res.json)) {
    const slug = type.slug || key;
    if (CONFIG.excludedTypes.has(slug)) continue;

    const collectionLink = type?._links?.['wp:items']?.[0]?.href || null;
    const restBase = type.rest_base || null;

    // Only treat a type as a content collection when WordPress gives us a
    // collection endpoint. This avoids template/font/internal endpoints.
    if (!collectionLink && !restBase) continue;

    let collectionUrl = collectionLink;
    if (!collectionUrl) {
      collectionUrl = joinSitePath(siteUrl, `wp-json/wp/v2/${restBase}`);
    }

    found.set(slug, {
      slug,
      name: type.name || type.labels?.name || slug,
      restAvailable: true,
      collectionUrl,
      restBase,
      supports: type.supports || {},
      hierarchical: type.hierarchical ?? null,
      capabilities: type.capabilities || {},
    });
  }

  return { endpoint, found };
}

async function getStatusCount(page, collectionUrl, status, nonce) {
  if (!collectionUrl) return { count: null, status: 'NO_ENDPOINT' };

  const url = new URL(collectionUrl);
  url.searchParams.set('per_page', '1');
  url.searchParams.set('status', status);

  // Do not add context=edit here. The status filter is sufficient; the REST
  // nonce supplies permission for non-public content.
  const res = await browserRestGet(page, url.toString(), nonce);

  if (!res.ok) return { count: null, status: `HTTP_${res.status}` };

  const totalHeader = res.headers['x-wp-total'];
  if (totalHeader !== undefined) {
    const count = Number(totalHeader);
    return { count: Number.isFinite(count) ? count : null, status: 'OK' };
  }

  if (Array.isArray(res.json)) {
    return { count: res.json.length, status: 'PARTIAL' };
  }

  return { count: null, status: 'UNKNOWN' };
}

async function getRestCounts(page, collectionUrl, statuses, nonce) {
  // Five lightweight HEAD-equivalent list queries, executed concurrently.
  const results = await Promise.all(
    statuses.map(async status => ({
      status,
      result: await getStatusCount(page, collectionUrl, status.slug, nonce),
    }))
  );

  const breakdown = {};
  let total = 0;
  let successful = 0;

  for (const { status, result } of results) {
    breakdown[status.slug] = {
      name: status.name,
      count: result.count,
      status: result.status,
    };

    if (result.count !== null) {
      total += result.count;
      successful++;
    }
  }

  return {
    total: successful === statuses.length ? total : (successful ? total : null),
    breakdown,
    successfulStatuses: successful,
    statusCount: statuses.length,
  };
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  console.log(`
================================================
 WordPress Gutenberg Block Crash Scanner
 Content Discovery — Post Types & Statuses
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
    console.log('   Run "npm run authentication" for this exact site first, then run Phase 2A again.');
    process.exitCode = 1;
    return;
  }

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ storageState: sessionFile });
  const page = await context.newPage();

  try {
    console.log('\n🔎 Validating saved session...');
    if (!(await isAuthenticated(page, siteUrl))) {
      console.log('❌ Saved session is no longer authenticated.');
      console.log('   Run "npm run authentication" to refresh the session, then retry Phase 2A.');
      process.exitCode = 1;
      return;
    }
    console.log('✅ Saved session is valid.');

    // The browser stays on /wp-admin/. There is intentionally no Admin-menu
    // discovery and no navigation to edit.php pages in Phase 2A.
    const nonce = await getRestNonce(page);
    if (!nonce) {
      console.log('⚠️  WordPress REST nonce was not found on the authenticated admin page.');
      console.log('   The script will still attempt the REST requests, but private/draft counts may be unavailable.');
    } else {
      console.log('✅ Authenticated REST nonce detected.');
    }

    console.log('\n🔎 Discovering post types from WordPress REST API...');
    const rest = await discoverFromRest(page, siteUrl, nonce);

    if (!rest.endpoint) {
      throw new Error(`REST post-type discovery failed (${rest.error || 'unknown error'}).`);
    }

    console.log(`✅ REST discovery available: ${rest.found.size} editorial candidate type(s).`);

    console.log('\n🔎 Determining content counts by status...');
    const rows = [];

    for (const [slug, type] of rest.found.entries()) {
      const counts = await getRestCounts(page, type.collectionUrl, CONFIG.statuses, nonce);

      rows.push({
        name: type.name,
        slug,
        restAvailable: true,
        total: counts.total,
        statusBreakdown: counts.breakdown,
        collectionUrl: type.collectionUrl,
        restBase: type.restBase,
        hierarchical: type.hierarchical,
      });

      const summary = Object.entries(counts.breakdown)
        .filter(([, v]) => v.count !== null)
        .map(([s, v]) => `${s}: ${v.count}`)
        .join(' | ');

      console.log(`   ${type.name} (${slug}) → ${summary || 'count unavailable'}`);
    }

    console.log(`
================================================
 WORDPRESS CONTENT DISCOVERY
================================================
Site: ${siteUrl}
`);

    console.table(rows.map(r => {
      const statusSummary = Object.entries(r.statusBreakdown || {})
        .filter(([, v]) => v.count !== null)
        .map(([slug, v]) => `${slug}: ${v.count}`)
        .join(' | ');

      return {
        Name: r.name,
        Slug: r.slug,
        Total: r.total ?? 'Unknown',
        Statuses: statusSummary || 'Unknown',
      };
    }));

    const knownTotal = rows.reduce(
      (sum, r) => sum + (Number.isFinite(r.total) ? r.total : 0),
      0
    );
    const unknown = rows.filter(r => r.total === null).length;

    console.log(`Post types found: ${rows.length}`);
    console.log(`Known content items: ${knownTotal}`);
    if (unknown) console.log(`Post types with unknown count: ${unknown}`);

    fs.mkdirSync(CONFIG.reportsDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const url = new URL(siteUrl);
    const sitePart = `${url.hostname}${url.pathname}`
      .replace(/\/+$/, '')
      .replace(/[^a-z0-9._-]+/gi, '_');

    const baseName = `post-types-${sitePart || 'site'}-${stamp}`;
    const jsonFile = path.join(CONFIG.reportsDir, `${baseName}.json`);
    const csvFile = path.join(CONFIG.reportsDir, `${baseName}.csv`);

    fs.writeFileSync(jsonFile, JSON.stringify({
      phase: '2A',
      version: '3',
      site: siteUrl,
      generatedAt: new Date().toISOString(),
      restTypesEndpoint: rest.endpoint,
      statuses: CONFIG.statuses,
      postTypes: rows,
    }, null, 2));

    const headers = [
      'Name',
      'Slug',
      'Total',
      'Published',
      'Scheduled',
      'Draft',
      'Pending',
      'Private',
      'REST Collection URL',
    ];

    const lines = [headers.join(',')];

    for (const r of rows) {
      const b = r.statusBreakdown || {};
      lines.push([
        r.name,
        r.slug,
        r.total,
        b.publish?.count ?? '',
        b.future?.count ?? '',
        b.draft?.count ?? '',
        b.pending?.count ?? '',
        b.private?.count ?? '',
        r.collectionUrl,
      ].map(csvEscape).join(','));
    }

    fs.writeFileSync(csvFile, lines.join('\n'));

    console.log('\n📄 Discovery reports saved:');
    console.log(`   ${jsonFile}`);
    console.log(`   ${csvFile}`);
    console.log('\n✅ Phase 2A complete.');
    console.log('   Browser remained on /wp-admin/; no edit.php pages were opened.');
    console.log('   No Gutenberg editor pages were scanned.');
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch(error => {
  console.error('\n❌ Phase 2A failed:', error.message);
  process.exitCode = 1;
});
