const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CONFIG = {
  timeout: 60000,
  navigationTimeout: 60000,
  stabilizationWait: 3500,
  scrollDistance: 400,
  scrollInterval: 300,
  scrollTimeout: 30000,
  maxRetries: 3,
  concurrency: 2,
  pageSize: 100,
  sessionsDir: path.join(__dirname, 'sessions'),
  reportsDir: path.join(__dirname, 'reports'),
  statusPriority: ['publish', 'draft', 'pending', 'private', 'future'],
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

function safeSitePart(siteUrl) {
  const u = new URL(siteUrl);
  return `${u.hostname}${u.pathname}`
    .replace(/\/+$/, '')
    .replace(/[^a-z0-9._-]+/gi, '_') || 'site';
}

function sessionFileFor(siteUrl) {
  const u = new URL(siteUrl);
  const pathPart = u.pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9._-]+/gi, '_');
  const name = pathPart ? `${u.hostname}_${pathPart}.json` : `${u.hostname}.json`;
  return path.join(CONFIG.sessionsDir, name);
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function statusCount(row, status) {
  // Phase 2B v3 stores flattened counts (published/draft/etc.).
  // Phase 2A stores the authoritative counts inside statusBreakdown.
  // Phase 3 must support both shapes because it consumes both reports.
  const flattened = row?.[status];
  if (Number.isFinite(Number(flattened))) return Number(flattened);

  const breakdownCount = row?.statusBreakdown?.[status]?.count;
  if (Number.isFinite(Number(breakdownCount))) return Number(breakdownCount);

  return 0;
}

function totalFromRow(row) {
  if (Number.isFinite(Number(row.total))) return Number(row.total);
  return CONFIG.statusPriority.reduce((sum, status) => sum + statusCount(row, status), 0);
}

async function retryAsync(fn) {
  let lastError;
  for (let attempt = 1; attempt <= CONFIG.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < CONFIG.maxRetries) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
      }
    }
  }
  throw lastError;
}

async function isAuthenticated(page, siteUrl) {
  try {
    await page.goto(joinSitePath(siteUrl, 'wp-admin/'), {
      waitUntil: 'domcontentloaded',
      timeout: CONFIG.navigationTimeout,
    });
    await page.waitForTimeout(900);
  } catch {
    return false;
  }

  const current = page.url();
  if (/wp-login\.php/i.test(current)) return false;
  if (/login\.microsoftonline\.com|accounts\.google\.com|okta\.com|auth0\.com/i.test(current)) return false;

  const loginForm = await page.locator('#loginform, input[name="log"], input[name="pwd"]').count().catch(() => 0);
  if (loginForm) return false;

  return (await page.locator(
    '#wpadminbar, #wpbody, #wpbody-content, #wpcontent, body.wp-admin, a[href*="wp-login.php?action=logout"]'
  ).count().catch(() => 0)) > 0;
}

async function getRestNonce(page) {
  return page.evaluate(() => {
    if (window.wpApiSettings?.nonce) return window.wpApiSettings.nonce;
    try {
      if (window.wp?.api?.settings?.get) return window.wp.api.settings.get('nonce') || null;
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
        text: text.slice(0, 1200),
      };
    } catch (error) {
      return { ok: false, status: 0, headers: {}, json: null, text: '', error: error.message };
    }
  }, { url, nonce });
}

function reportFilesForSite(siteUrl, prefix) {
  if (!fs.existsSync(CONFIG.reportsDir)) return [];
  const expected = `${prefix}-${safeSitePart(siteUrl)}-`;
  return fs.readdirSync(CONFIG.reportsDir)
    .filter(name => name.startsWith(expected) && name.endsWith('.json'))
    .map(name => ({
      name,
      path: path.join(CONFIG.reportsDir, name),
      mtime: fs.statSync(path.join(CONFIG.reportsDir, name)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);
}

function loadLatestPhase2BReport(siteUrl) {
  for (const file of reportFilesForSite(siteUrl, 'editor-classification')) {
    try {
      const report = JSON.parse(fs.readFileSync(file.path, 'utf8'));
      if (report?.phase === '2B' && Array.isArray(report.postTypeSummaries)) {
        return { report, file: file.path };
      }
    } catch {}
  }
  return null;
}

function titleFromPost(post) {
  if (!post?.title) return '';
  if (typeof post.title === 'string') return post.title;
  return typeof post.title.rendered === 'string' ? post.title.rendered : '';
}

function buildEditUrl(siteUrl, postId) {
  const url = new URL(joinSitePath(siteUrl, 'wp-admin/post.php'));
  url.searchParams.set('post', String(postId));
  url.searchParams.set('action', 'edit');
  return url.toString();
}

function getCollectionUrl(postType, phase2aMap) {
  return postType.collectionUrl || phase2aMap?.get(postType.slug)?.collectionUrl || null;
}

function loadLatestPhase2AReport(siteUrl) {
  for (const file of reportFilesForSite(siteUrl, 'post-types')) {
    try {
      const report = JSON.parse(fs.readFileSync(file.path, 'utf8'));
      if (Array.isArray(report?.postTypes)) return { report, file: file.path };
    } catch {}
  }
  return null;
}

function selectedStatusesForLimit(postType, limit) {
  const counts = CONFIG.statusPriority.map(status => ({ status, count: statusCount(postType, status) }))
    .filter(item => item.count > 0);
  if (!counts.length || limit <= 0) return [];

  // Distribute the requested sample across available statuses, with the remainder
  // going to the statuses that have the most content.
  const allocation = new Map(counts.map(item => [item.status, 0]));
  let remaining = limit;

  for (const item of counts) {
    if (remaining <= 0) break;
    allocation.set(item.status, 1);
    remaining -= 1;
  }

  while (remaining > 0) {
    let best = null;
    for (const item of counts) {
      const used = allocation.get(item.status);
      if (used < item.count && (!best || (item.count - used) > (best.count - best.used))) {
        best = { ...item, used };
      }
    }
    if (!best) break;
    allocation.set(best.status, allocation.get(best.status) + 1);
    remaining -= 1;
  }

  return [...allocation.entries()]
    .filter(([, count]) => count > 0)
    .map(([status, count]) => ({ status, limit: count }));
}

async function fetchContentPage(apiPage, collectionUrl, status, pageNumber, perPage, nonce) {
  const url = new URL(collectionUrl);
  url.searchParams.set('per_page', String(perPage));
  url.searchParams.set('page', String(pageNumber));
  if (status) url.searchParams.set('status', status);
  url.searchParams.set('_fields', 'id,slug,title,status,date,modified,link,type');

  const response = await browserRestGet(apiPage, url.toString(), nonce);
  if (!response.ok) {
    throw new Error(`REST HTTP ${response.status}: ${response.text || 'request failed'}`);
  }

  if (!Array.isArray(response.json)) throw new Error('REST returned a non-array response.');

  return {
    items: response.json.map(post => ({
      id: post.id,
      slug: post.slug || '',
      title: titleFromPost(post),
      contentStatus: post.status || status,
      date: post.date || null,
      modified: post.modified || null,
      link: post.link || null,
      type: post.type || null,
    })),
    total: Number(response.headers['x-wp-total']) || null,
    totalPages: Number(response.headers['x-wp-totalpages']) || null,
  };
}

async function collectWithoutStatus(apiPage, collectionUrl, nonce, limit) {
  const items = [];
  let pageNumber = 1;

  while (items.length < limit) {
    const pageSize = Math.min(CONFIG.pageSize, limit - items.length);
    const page = await fetchContentPage(apiPage, collectionUrl, null, pageNumber, pageSize, nonce);
    if (!page.items.length) break;

    items.push(...page.items);
    if (page.items.length < pageSize) break;
    pageNumber += 1;
  }

  return items.slice(0, limit);
}

async function collectSample(apiPage, postType, nonce, limit, phase2aMap) {
  const collectionUrl = getCollectionUrl(postType, phase2aMap);
  if (!collectionUrl) throw new Error(`No REST collection URL is available for ${postType.postType || postType.slug}.`);

  // IMPORTANT: Phase 2A may know the total number of items from wp-admin while
  // statusBreakdown counts remain null/unknown (this is common on VIP/private sites).
  // Phase 3 must not require editorial status counts to be present before querying
  // the authenticated REST collection itself.
  const allocations = selectedStatusesForLimit(postType, limit);
  if (!allocations.length) {
    const genericItems = await collectWithoutStatus(apiPage, collectionUrl, nonce, limit);
    if (genericItems.length) return genericItems;

    // If the default REST collection is empty, probe statuses directly. This is a
    // fallback for installations where the endpoint requires an explicit status.
    const items = [];
    const seen = new Set();
    for (const status of CONFIG.statusPriority) {
      const page = await fetchContentPage(apiPage, collectionUrl, status, 1, Math.min(CONFIG.pageSize, limit), nonce);
      for (const item of page.items) {
        const key = `${item.type || postType.slug}:${item.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push(item);
        }
        if (items.length >= limit) return items.slice(0, limit);
      }
    }
    return items.slice(0, limit);
  }

  const items = [];
  const seen = new Set();

  for (const allocation of allocations) {
    let pageNumber = 1;
    let collectedForStatus = 0;

    while (collectedForStatus < allocation.limit) {
      const pageSize = Math.min(CONFIG.pageSize, allocation.limit - collectedForStatus);
      const page = await fetchContentPage(
        apiPage,
        collectionUrl,
        allocation.status,
        pageNumber,
        pageSize,
        nonce
      );

      if (!page.items.length) break;

      for (const item of page.items) {
        const key = `${item.type || postType.slug}:${item.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push(item);
          collectedForStatus += 1;
        }
        if (collectedForStatus >= allocation.limit) break;
      }

      if (page.items.length < pageSize) break;
      pageNumber += 1;
    }
  }

  // If the report had stale/incomplete status counts and allocation under-filled,
  // top up from the authenticated collection without requiring counts.
  if (items.length < limit) {
    const genericItems = await collectWithoutStatus(apiPage, collectionUrl, nonce, limit);
    for (const item of genericItems) {
      const key = `${item.type || postType.slug}:${item.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        items.push(item);
      }
      if (items.length >= limit) break;
    }
  }

  return items.slice(0, limit);
}

async function* streamFullContent(apiPage, postType, nonce, phase2aMap) {
  const collectionUrl = getCollectionUrl(postType, phase2aMap);
  if (!collectionUrl) throw new Error(`No REST collection URL is available for ${postType.postType || postType.slug}.`);

  const expected = totalFromRow(postType);
  const seen = new Set();
  let yielded = 0;

  // First preference: use known editorial counts when available.
  const knownStatuses = CONFIG.statusPriority.filter(status => statusCount(postType, status) > 0);

  if (knownStatuses.length) {
    for (const status of CONFIG.statusPriority) {
      const statusExpected = statusCount(postType, status);
      if (statusExpected <= 0) continue;

      let pageNumber = 1;
      let fetchedForStatus = 0;
      while (fetchedForStatus < statusExpected) {
        const pageSize = Math.min(CONFIG.pageSize, statusExpected - fetchedForStatus);
        const page = await fetchContentPage(apiPage, collectionUrl, status, pageNumber, pageSize, nonce);
        if (!page.items.length) break;

        for (const item of page.items) {
          fetchedForStatus += 1;
          const key = `${item.type || postType.slug}:${item.id}`;
          if (!seen.has(key)) {
            seen.add(key);
            yielded += 1;
            yield item;
          }
          if (yielded >= expected) return;
          if (fetchedForStatus >= statusExpected) break;
        }

        if (page.items.length < pageSize) break;
        pageNumber += 1;
      }
    }
  }

  // Critical fallback: Phase 2A can report a valid total while all editorial
  // status counts are null because status-count REST calls are blocked/unsupported.
  // In that case, query the authenticated collection directly and trust the
  // X-WP-Total/X-WP-TotalPages headers returned by WordPress.
  if (yielded < expected) {
    let pageNumber = 1;
    while (yielded < expected) {
      const pageSize = Math.min(CONFIG.pageSize, expected - yielded);
      const page = await fetchContentPage(apiPage, collectionUrl, null, pageNumber, pageSize, nonce);
      if (!page.items.length) break;

      for (const item of page.items) {
        const key = `${item.type || postType.slug}:${item.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          yielded += 1;
          yield item;
        }
        if (yielded >= expected) return;
      }

      if (page.items.length < pageSize) break;
      pageNumber += 1;
    }
  }

  // Last fallback: explicitly probe the editorial statuses and add anything the
  // default collection did not expose. This preserves drafts/private content when
  // the authenticated account has permission to retrieve them.
  if (yielded < expected) {
    for (const status of CONFIG.statusPriority) {
      let pageNumber = 1;
      while (yielded < expected) {
        const requestedPageSize = Math.min(CONFIG.pageSize, expected - yielded);
        const page = await fetchContentPage(
          apiPage,
          collectionUrl,
          status,
          pageNumber,
          requestedPageSize,
          nonce
        );
        if (!page.items.length) break;

        for (const item of page.items) {
          const key = `${item.type || postType.slug}:${item.id}`;
          if (!seen.has(key)) {
            seen.add(key);
            yielded += 1;
            yield item;
          }
          if (yielded >= expected) return;
        }

        if (page.items.length < requestedPageSize) break;
        pageNumber += 1;
      }
    }
  }
}

async function detectEditor(page, editUrl) {
  try {
    await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.navigationTimeout });
    await page.waitForTimeout(CONFIG.stabilizationWait);

    const currentUrl = page.url();
    const loginVisible = await page.locator('#loginform, input[name="log"], input[name="pwd"]').count().catch(() => 0);
    if (loginVisible || /wp-login\.php/i.test(currentUrl)) {
      return { editor: 'Authentication Required', confidence: 'HIGH', reason: 'Edit URL redirected to login.' };
    }

    const result = await page.evaluate(() => {
      const gutenberg = [
        '.block-editor-page', '.block-editor', '.edit-post-layout',
        '.interface-interface-skeleton', '#editor .block-editor-block-list__layout',
        '.wp-block-post-title', '.editor-styles-wrapper'
      ];
      const classic = [
        '#postdivrich', '#wp-content-editor-tools', '#wp-content-editor-container',
        '#content_ifr', '.wp-editor-area', '#wp-content-editor-tools .wp-editor-tabs'
      ];
      const exists = selectors => selectors.some(selector => document.querySelector(selector));
      const bodyClass = document.body?.className || '';
      const bodyText = document.body?.innerText || '';

      if (exists(gutenberg) || /block-editor|gutenberg/i.test(bodyClass)) {
        return { editor: 'Gutenberg', confidence: 'HIGH', reason: 'Gutenberg editor markers detected.' };
      }
      if (exists(classic) || /wp-editor|classic-editor/i.test(bodyClass)) {
        return { editor: 'Classic Editor', confidence: 'HIGH', reason: 'Classic Editor markers detected.' };
      }
      if (/Edit with Gutenberg|Switch to block editor/i.test(bodyText)) {
        return { editor: 'Classic Editor', confidence: 'MEDIUM', reason: 'Classic editor screen exposes a Gutenberg switch.' };
      }
      return { editor: 'Other / Custom / Unknown', confidence: 'LOW', reason: 'No known editor markers detected.' };
    });

    return result;
  } catch (error) {
    return { editor: 'Detection Error', confidence: 'NONE', reason: error.message };
  }
}

async function autoScroll(page) {
  const payload = {
    distance: CONFIG.scrollDistance,
    interval: CONFIG.scrollInterval,
    timeout: CONFIG.scrollTimeout,
  };

  const scrollScript = async ({ distance, interval, timeout }) => {
    const findScrollable = () => {
      const candidates = Array.from(document.querySelectorAll(
        'body, html, div, section, main, article, .edit-post-layout__content, .block-editor__container, .editor-styles-wrapper'
      ));
      const scrollable = candidates.find(el => {
        const style = getComputedStyle(el);
        return el.scrollHeight > el.clientHeight && ['auto', 'scroll', 'overlay'].includes(style.overflowY);
      });
      return scrollable || document.scrollingElement || document.body;
    };

    const container = findScrollable();
    await new Promise(resolve => {
      let iterations = 0;
      const maxIterations = Math.ceil(timeout / interval) + 5;
      const timer = setInterval(() => {
        container.scrollTop += distance;
        iterations += 1;
        if (container.scrollTop + container.clientHeight >= container.scrollHeight || iterations >= maxIterations) {
          clearInterval(timer);
          resolve();
        }
      }, interval);
      setTimeout(() => { clearInterval(timer); resolve(); }, timeout);
    });
  };

  await page.evaluate(scrollScript, payload).catch(() => {});
  const frame = page.frame({ name: 'editor-canvas' });
  if (frame) await frame.evaluate(scrollScript, payload).catch(() => {});
}

async function scanPage(page, item, siteUrl) {
  const started = Date.now();
  const editUrl = buildEditUrl(siteUrl, item.id);

  try {
    await retryAsync(async () => {
      await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.navigationTimeout });
    });
    await page.waitForTimeout(CONFIG.stabilizationWait);

    const currentUrl = page.url();
    const loginVisible = await page.locator('#loginform, input[name="log"], input[name="pwd"]').count().catch(() => 0);
    if (loginVisible || /wp-login\.php/i.test(currentUrl)) {
      return {
        ...item,
        editUrl,
        editorCrashCount: 0,
        blockCrashCount: 0,
        blockRenderedEmptyCount: 0,
        scanStatus: 'ERROR',
        failureReason: 'Authentication required',
        error: 'Authentication required while opening editor.',
        durationMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      };
    }

    // NEW SIGNAL: complete Gutenberg editor failure.
    // WordPress can show a full-editor failure screen instead of rendering
    // the editor canvas. This is an editor crash/failure, not a block crash.
    // Check the top-level page before relying on the editor iframe.
    const editorCrashLocator = page.getByText(
      'The editor has encountered an unexpected error.',
      { exact: true }
    );
    const editorCrashCount = await editorCrashLocator.count().catch(() => 0);

    if (editorCrashCount > 0) {
      return {
        ...item,
        editUrl,
        editorCrashCount: 1,
        blockCrashCount: 0,
        blockRenderedEmptyCount: 0,
        scanStatus: 'FAILED',
        failureReason: 'Editor crash',
        error: '',
        durationMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      };
    }

    const iframeCount = await page.locator('iframe[name="editor-canvas"]').count();
    const root = iframeCount
      ? page.frameLocator('iframe[name="editor-canvas"]')
      : page;

    // Preserve the existing block-crash detector exactly: any visible
    // "Attempt recovery" control is a confirmed Gutenberg block crash.
    const recoveryLocator = root.locator('button:has-text("Attempt recovery")');

    // Additional signal only: "Block rendered as empty." means a block did
    // not render content, but it is NOT itself considered a block crash.
    // It can therefore coexist with either a PASS or a FAILED scan.
    const emptyBlockLocator = root.getByText('Block rendered as empty.', { exact: true });

    await autoScroll(page);

    // Re-check the editor-crash signal after scrolling/waiting because the
    // failure UI can appear asynchronously after the initial page load.
    const editorCrashCountAfterWait = await page.getByText(
      'The editor has encountered an unexpected error.',
      { exact: true }
    ).count().catch(() => 0);

    if (editorCrashCountAfterWait > 0) {
      return {
        ...item,
        editUrl,
        editorCrashCount: 1,
        blockCrashCount: 0,
        blockRenderedEmptyCount: 0,
        scanStatus: 'FAILED',
        failureReason: 'Editor crash',
        error: '',
        durationMs: Date.now() - started,
        timestamp: new Date().toISOString(),
      };
    }

    const blockCrashCount = await recoveryLocator.count();
    const blockRenderedEmptyCount = await emptyBlockLocator.count();

    const hasCrash = blockCrashCount > 0;
    const hasEmptyBlock = blockRenderedEmptyCount > 0;

    let scanStatus = 'PASSED';
    let failureReason = '';

    if (hasCrash) {
      scanStatus = 'FAILED';
      failureReason = hasEmptyBlock
        ? 'Attempt Recovery + Block rendered as empty'
        : 'Attempt Recovery';
    } else if (hasEmptyBlock) {
      scanStatus = 'PASSED';
      failureReason = 'Block rendered as empty (not counted as a crash)';
    }

    return {
      ...item,
      editUrl,
      editorCrashCount: 0,
      blockCrashCount,
      blockRenderedEmptyCount,
      scanStatus,
      failureReason,
      error: '',
      durationMs: Date.now() - started,
      timestamp: new Date().toISOString(),
    };
  } catch (error) {
    return {
      ...item,
      editUrl,
      editorCrashCount: 0,
      blockCrashCount: 0,
      blockRenderedEmptyCount: 0,
      scanStatus: 'ERROR',
      failureReason: 'Scanner error',
      error: error.message,
      durationMs: Date.now() - started,
      timestamp: new Date().toISOString(),
    };
  }
}

async function processConcurrently(items, browser, siteUrl, onResult) {
  const queue = [...items];
  const active = new Set();
  const results = [];

  while (queue.length || active.size) {
    while (active.size < CONFIG.concurrency && queue.length) {
      const item = queue.shift();
      const context = await browser.newContext({ storageState: sessionFileFor(siteUrl) });
      const page = await context.newPage();
      const promise = scanPage(page, item, siteUrl)
        .then(result => {
          results.push(result);
          if (onResult) onResult(result);
          return result;
        })
        .finally(async () => {
          await context.close().catch(() => {});
          active.delete(promise);
        });
      active.add(promise);
    }
    if (active.size) await Promise.race(active);
  }

  return results;
}

async function scanPostType({ apiPage, nonce, browser, siteUrl, postType, mode, limit, onResult, phase2aMap }) {
  if (mode === 'quick') {
    if (!postType.representativeId) {
      throw new Error(`No Phase 2B representative item is available for ${postType.postType || postType.slug}.`);
    }
    const item = {
      id: postType.representativeId,
      slug: '',
      title: postType.representativeTitle || '',
      contentStatus: postType.representativeStatus || 'publish',
      date: null,
      modified: null,
      link: postType.representativePublicUrl || null,
      type: postType.slug,
      postType: postType.postType,
      postTypeSlug: postType.slug,
    };
    console.log('      Using Phase 2B representative item — no REST content retrieval needed.');
    return processConcurrently([item], browser, siteUrl, onResult);
  }

  if (mode === 'full') {
    let processed = 0;
    let batch = [];
    const allResults = [];

    for await (const item of streamFullContent(apiPage, postType, nonce, phase2aMap)) {
      batch.push({ ...item, postType: postType.postType, postTypeSlug: postType.slug });
      if (batch.length >= 25) {
        const batchResults = await processConcurrently(batch, browser, siteUrl, onResult);
        allResults.push(...batchResults);
        processed += batchResults.length;
        console.log(`      Progress: ${processed.toLocaleString()} scanned...`);
        batch = [];
      }
    }

    if (batch.length) {
      const batchResults = await processConcurrently(batch, browser, siteUrl, onResult);
      allResults.push(...batchResults);
      processed += batchResults.length;
      console.log(`      Progress: ${processed.toLocaleString()} scanned...`);
    }

    const expected = totalFromRow(postType);
    if (expected > 0 && allResults.length === 0) {
      throw new Error(`REST full-scan retrieval returned 0 items for ${postType.postType || postType.slug}, although ${expected} item(s) are reported. The authenticated REST collection could not return any content.`);
    }

    return allResults;
  }

  const items = (await collectSample(apiPage, postType, nonce, limit, phase2aMap))
    .map(item => ({ ...item, postType: postType.postType, postTypeSlug: postType.slug }));
  console.log(`      Selected ${items.length} content item(s).`);
  if (items.length === 0) {
    throw new Error(`REST content selection returned 0 items for ${postType.postType || postType.slug}, although ${totalFromRow(postType)} item(s) are reported.`);
  }
  return processConcurrently(items, browser, siteUrl, onResult);
}

async function chooseScanPlan(postTypes) {
  console.log('\n================================================');
  console.log(' PHASE 3 — SCAN MODE');
  console.log('================================================\n');
  console.log('Gutenberg-enabled content post types:\n');
  postTypes.forEach((row, index) => {
    console.log(`  ${index + 1}. ${row.postType} (${row.slug}) — ${totalFromRow(row)} item(s)`);
  });

  console.log('\n1. Quick Scan  — 1 representative URL per Gutenberg post type');
  console.log('2. Sample Scan — choose N URLs per Gutenberg post type');
  console.log('3. Full Scan   — scan all Gutenberg content');
  console.log('4. Custom Scan — choose post types and URL limits');

  const choice = await ask('\nSelect scan mode (1-4): ');
  if (choice === '1') return { mode: 'quick', selections: postTypes.map(row => ({ row, limit: 1 })) };

  if (choice === '2') {
    const raw = await ask('How many URLs per post type?\n> ');
    const limit = Number.parseInt(raw, 10);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Sample size must be a positive integer.');
    return { mode: 'sample', selections: postTypes.map(row => ({ row, limit })) };
  }

  if (choice === '3') {
    const total = postTypes.reduce((sum, row) => sum + totalFromRow(row), 0);
    console.log(`\n🚨 FULL SCAN ALERT`);
    console.log(`⚠️ This scan will process up to ${total.toLocaleString()} Gutenberg content item(s).`);
    console.log('⚠️ Every eligible Gutenberg content item will be opened and scanned.');
    console.log('⚠️ Large sites may take a very long time to complete.');
    return { mode: 'full', selections: postTypes.map(row => ({ row })) };
  }

  if (choice === '4') {
    const rawIndexes = await ask(`Enter post type numbers separated by commas (e.g. 1,3). Valid range: 1-${postTypes.length}:\n> `);
    const indexes = rawIndexes.split(',').map(v => Number.parseInt(v.trim(), 10));
    const selected = indexes
      .filter(n => Number.isInteger(n) && n >= 1 && n <= postTypes.length)
      .map(n => postTypes[n - 1]);
    if (!selected.length) throw new Error('No valid post types were selected.');

    const rawLimit = await ask('How many URLs per selected post type?\n> ');
    const limit = Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Custom scan limit must be a positive integer.');

    return { mode: 'custom', selections: selected.map(row => ({ row, limit })) };
  }

  throw new Error('Invalid scan mode.');
}

async function main() {
  console.log(`
================================================
 WordPress Gutenberg Block Crash Scanner
 Gutenberg Scanner — Dynamic Editor Health Scan
================================================
`);

  const siteInput = process.env.SCAN_SITE_URL || await ask('Enter WordPress site URL:\n> ');
  if (!siteInput) throw new Error('A site URL is required.');
  const siteUrl = normalizeSiteUrl(siteInput);
  const sessionFile = sessionFileFor(siteUrl);

  console.log(`\n🎯 Target site: ${siteUrl}`);
  console.log(`🔐 Session: ${sessionFile}`);

  if (!fs.existsSync(sessionFile)) {
    throw new Error(`No saved session found for this site. Run Phase 1 first: ${sessionFile}`);
  }

  const phase2b = loadLatestPhase2BReport(siteUrl);
  if (!phase2b) {
    throw new Error('No Phase 2B editor-classification report found. Run Phase 2B v3 first.');
  }

  const phase2a = loadLatestPhase2AReport(siteUrl);
  if (!phase2a) {
    throw new Error('No Phase 2A post-type report found. Run Phase 2A first.');
  }

  console.log(`📄 Phase 2B report: ${phase2b.file}`);
  console.log(`📄 Phase 2A report: ${phase2a.file}`);

  // Phase 2B determines editor eligibility; Phase 2A supplies the REST collection URL.
  const phase2aMap = new Map((phase2a.report.postTypes || []).map(row => [row.slug, row]));
  const allPostTypes = (phase2b.report.postTypeSummaries || []).map(row => ({
    ...row,
    collectionUrl: row.collectionUrl || phase2aMap.get(row.slug)?.collectionUrl || null,
  }));
  const eligible = allPostTypes.filter(row => row.scanEligible === true && totalFromRow(row) > 0);
  const skipped = allPostTypes.filter(row => row.scanEligible !== true || totalFromRow(row) === 0);

  console.log(`\n📚 Discovered post types: ${allPostTypes.length}`);
  console.log(`✅ Gutenberg scan candidates: ${eligible.length}`);
  console.log(`⏭️  Skipped (non-Gutenberg / empty / unavailable): ${skipped.length}`);

  if (!eligible.length) {
    console.log('\nNothing to scan. Phase 3 complete.');
    return;
  }

  const plan = await chooseScanPlan(eligible);
  const plannedTotal = plan.mode === 'full'
    ? plan.selections.reduce((sum, item) => sum + totalFromRow(item.row), 0)
    : plan.selections.reduce((sum, item) => sum + Math.min(item.limit, totalFromRow(item.row)), 0);

  console.log('\n================================================');
  console.log(' PHASE 3 — SCAN PLAN');
  console.log('================================================');
  console.log(`Mode: ${plan.mode.toUpperCase()}`);
  console.log(`Post types selected: ${plan.selections.length}`);
  console.log(`Maximum planned scans: ${plannedTotal.toLocaleString()}`);
  console.log(`Concurrency: ${CONFIG.concurrency}`);

  const proceed = await ask('\nStart scan? (y/n): ');
  if (!['y', 'yes'].includes(proceed.toLowerCase())) {
    console.log('Scan cancelled.');
    return;
  }

  fs.mkdirSync(CONFIG.reportsDir, { recursive: true });
  const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results = [];
  const reportBase = `wordpress-editor-health-report-${safeSitePart(siteUrl)}-${runStamp}`;
  const logFile = path.join(CONFIG.reportsDir, `${reportBase}.log`);
  const log = message => {
    const line = `[${new Date().toISOString()}] ${message}`;
    console.log(line);
    fs.appendFileSync(logFile, line + '\n');
  };

  const browser = await chromium.launch({ headless: false });
  const apiContext = await browser.newContext({ storageState: sessionFile });
  const apiPage = await apiContext.newPage();

  try {
    if (!(await isAuthenticated(apiPage, siteUrl))) {
      throw new Error('Saved session is no longer authenticated. Run Phase 1 again.');
    }

    const nonce = await getRestNonce(apiPage);
    if (!nonce) log('⚠️ REST nonce was not exposed on the admin page; public endpoints may still work, but private statuses can fail.');
    else log('✅ Authenticated REST nonce detected.');

    let completed = 0;
    const totalExpected = plannedTotal;

    const onResult = result => {
      results.push(result);
      completed += 1;
      let outcome;
      if (result.scanStatus === 'ERROR') {
        outcome = '⚠️ ERROR';
      } else if (result.editorCrashCount > 0) {
        outcome = '❌ FAILED — Editor crash';
        if (result.blockRenderedEmptyCount > 0) {
          outcome += ` | Block rendered as empty: ${result.blockRenderedEmptyCount}`;
        }
      } else if (result.blockCrashCount > 0) {
        outcome = `❌ FAILED — Attempt Recovery: ${result.blockCrashCount}`;
        if (result.blockRenderedEmptyCount > 0) {
          outcome += ` | Block rendered as empty: ${result.blockRenderedEmptyCount}`;
        }
      } else if (result.blockRenderedEmptyCount > 0) {
        outcome = `✅ PASSED — Block rendered as empty: ${result.blockRenderedEmptyCount} (not a crash)`;
      } else {
        outcome = '✅ PASSED — No crash indicators';
      }
      log(`[${completed}/${totalExpected}] ${result.postType || 'Unknown'} #${result.id}: ${outcome}`);
    };

    for (const selection of plan.selections) {
      const row = selection.row;
      log(`\n▶ Scanning ${row.postType} (${row.slug}) — ${totalFromRow(row).toLocaleString()} total item(s)`);
      const typeResults = await scanPostType({
        apiPage,
        nonce,
        browser,
        siteUrl,
        postType: row,
        mode: plan.mode,
        limit: selection.limit || 1,
        onResult,
        phase2aMap,
      });

      // onResult already records each result. This fallback protects against future
      // changes to the processor where a result might be returned without callback.
      for (const result of typeResults) {
        if (!results.includes(result)) results.push(result);
      }
      if (typeResults.length === 0 && plan.mode !== 'full') {
        throw new Error(`No scan results were produced for ${row.postType || row.slug}.`);
      }
    }

    if (plannedTotal > 0 && results.length === 0) {
      throw new Error(`The scan completed without producing any scan results. Planned scans: ${plannedTotal}.`);
    }

    results.sort((a, b) => {
      const order = { FAILED: 0, ERROR: 1, PASSED: 2 };
      const statusDiff = (order[a.scanStatus] ?? 9) - (order[b.scanStatus] ?? 9);
      return statusDiff || (b.blockCrashCount || 0) - (a.blockCrashCount || 0);
    });

    const jsonPath = path.join(CONFIG.reportsDir, `${reportBase}.json`);
    const csvPath = path.join(CONFIG.reportsDir, `${reportBase}.csv`);

    const failed = results.filter(r => r.scanStatus === 'FAILED').length;
    const errors = results.filter(r => r.scanStatus === 'ERROR').length;
    const passed = results.filter(r => r.scanStatus === 'PASSED').length;
    const totalCrashes = results.reduce((sum, r) => sum + (Number(r.blockCrashCount) || 0), 0);
    const pagesWithEditorCrashes = results.filter(r => (Number(r.editorCrashCount) || 0) > 0).length;
    const totalEditorCrashes = results.reduce((sum, r) => sum + (Number(r.editorCrashCount) || 0), 0);
    const pagesWithEmptyBlocks = results.filter(r => (Number(r.blockRenderedEmptyCount) || 0) > 0).length;
    const totalEmptyBlockMessages = results.reduce((sum, r) => sum + (Number(r.blockRenderedEmptyCount) || 0), 0);

    fs.writeFileSync(jsonPath, JSON.stringify({
      phase: '3',
      version: '7',
      site: siteUrl,
      generatedAt: new Date().toISOString(),
      sourcePhase2BReport: phase2b.file,
      scanPlan: {
        mode: plan.mode,
        concurrency: CONFIG.concurrency,
        selectedPostTypes: plan.selections.map(item => ({
          postType: item.row.postType,
          slug: item.row.slug,
          total: totalFromRow(item.row),
          limit: item.limit || null,
        })),
      },
      summary: {
        attempted: results.length,
        passed,
        failed,
        errors,
        totalCrashes,
        pagesWithEditorCrashes,
        totalEditorCrashes,
        pagesWithEmptyBlocks,
        totalEmptyBlockMessages,
      },
      results,
    }, null, 2));

    const headers = [
      'Post Type', 'Post Type Slug', 'Post ID', 'Title', 'Content Status', 'Content Slug', 'Public URL', 'Edit URL',
      'Editor Crash Count', 'Block Crash Count', 'Block Rendered Empty Count', 'Scan Status', 'Failure Reason', 'Duration (ms)', 'Timestamp', 'Error'
    ];
    const lines = [headers.join(',')];
    for (const r of results) {
      lines.push([
        r.postType, r.postTypeSlug, r.id, r.title, r.contentStatus, r.slug, r.link, r.editUrl,
        r.editorCrashCount, r.blockCrashCount, r.blockRenderedEmptyCount, r.scanStatus, r.failureReason, r.durationMs, r.timestamp, r.error,
      ].map(csvEscape).join(','));
    }
    fs.writeFileSync(csvPath, lines.join('\n'));

    log('\n================================================');
    log(' PHASE 3 — SCAN SUMMARY');
    log('================================================');
    log(`Total scanned: ${results.length}`);
    log(`Passed: ${passed}`);
    log(`Pages with crashes: ${failed}`);
    log(`Errors: ${errors}`);
    log(`Total editor crashes: ${totalEditorCrashes}`);
    log(`Pages with editor crashes: ${pagesWithEditorCrashes}`);
    log(`Total block crashes (Attempt Recovery): ${totalCrashes}`);
    log(`Pages with 'Block rendered as empty': ${pagesWithEmptyBlocks}`);
    log(`Total 'Block rendered as empty' messages: ${totalEmptyBlockMessages}`);
    log(`CSV report: ${csvPath}`);
    log(`Temporary JSON debug report: ${jsonPath}`);
    log(`Temporary log: ${logFile}`);
    log('✅ Gutenberg editor health scan complete.');
  } finally {
    await apiContext.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch(error => {
  console.error(`\n❌ Phase 3 v7 failed: ${error.message}`);
  process.exitCode = 1;
});
