const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CONFIG = {
  headless: false,
  timeout: 60000,
  sessionDir: path.resolve('./sessions'),
  reportsDir: path.resolve('./reports'),
};

function ask(question, { silent = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (!silent) {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
      return;
    }

    // Passwords are intentionally not stored by this script. This fallback is used only
    // when the terminal supports raw input; otherwise users can leave credentials blank
    // and complete the login manually in the browser.
    if (!process.stdin.isTTY) {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
      return;
    }

    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = '';
    process.stdout.write(question);
    const onData = (chunk) => {
      const key = chunk.toString('utf8');
      if (key === '\u0003') {
        process.stdin.setRawMode(false);
        process.stdin.removeListener('data', onData);
        rl.close();
        process.stdout.write('\n');
        process.exit(130);
      }
      if (key === '\r' || key === '\n') {
        process.stdin.setRawMode(false);
        process.stdin.removeListener('data', onData);
        rl.close();
        process.stdout.write('\n');
        resolve(value);
      } else if (key === '\u007f') {
        value = value.slice(0, -1);
      } else {
        value += key;
      }
    };
    process.stdin.on('data', onData);
  });
}

function normalizeSiteUrl(input) {
  let value = input.trim();
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  url.hash = '';
  url.search = '';
  // The entered path is significant for WordPress Multisite subdirectory installs.
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

function safeSessionName(siteUrl) {
  const url = new URL(siteUrl);
  const identity = `${url.hostname}${url.port ? `_${url.port}` : ''}${url.pathname}`;
  const safe = identity.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return path.join(CONFIG.sessionDir, `${safe || 'wordpress-site'}.json`);
}

function joinSitePath(siteUrl, relativePath) {
  return `${siteUrl.replace(/\/$/, '')}/${relativePath.replace(/^\//, '')}`;
}

function isWpLoginUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    return pathname.endsWith('/wp-login.php') || pathname.includes('/wp-login.php');
  } catch {
    return false;
  }
}

async function isAuthenticated(page, siteUrl, { navigate = true } = {}) {
  if (navigate) {
    const adminUrl = joinSitePath(siteUrl, 'wp-admin/');
    try {
      await page.goto(adminUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.timeout });
      await page.waitForTimeout(1500);
    } catch {
      return false;
    }
  }

  const current = page.url();

  // Never treat an active login/SSO page as authenticated.
  if (isWpLoginUrl(current)) return false;
  if (/login\.microsoftonline\.com|accounts\.google\.com|okta\.com|auth0\.com/i.test(current)) {
    return false;
  }

  const loginForm = await page.locator(
    '#loginform, form[action*="wp-login.php"], input[name="log"], input[name="pwd"]'
  ).count().catch(() => 0);
  if (loginForm > 0) return false;

  // WordPress admin pages can expose different markers depending on version/theme/plugins.
  const adminMarkers = await page.locator(
    '#wpadminbar, #wpbody, #wpbody-content, #wpcontent, body.wp-admin, ' +
    'a[href*="wp-login.php?action=logout"], a[href*="wp-login.php?action=logout&_wpnonce="]'
  ).count().catch(() => 0);

  if (adminMarkers > 0) return true;

  const title = await page.title().catch(() => '');
  if (/dashboard|wordpress/i.test(title) && /wp-admin/i.test(current)) return true;

  // A successful SSO flow may briefly land on wp-admin before all admin DOM markers appear.
  if (/\/wp-admin(?:\/|$)/i.test(new URL(current).pathname)) {
    await page.waitForTimeout(1000);
    const delayedMarkers = await page.locator(
      '#wpadminbar, #wpbody, #wpbody-content, #wpcontent, body.wp-admin, ' +
      'a[href*="wp-login.php?action=logout"]'
    ).count().catch(() => 0);
    return delayedMarkers > 0;
  }

  return false;
}

async function detectLoginMethod(page) {
  const currentUrl = page.url();
  const loginForm = await page.locator('#loginform, form[action*="wp-login.php"]').count().catch(() => 0);
  const usernameField = await page.locator('#user_login, input[name="log"], input[type="email"], input[autocomplete="username"]').count().catch(() => 0);
  const passwordField = await page.locator('#user_pass, input[name="pwd"], input[type="password"], input[autocomplete="current-password"]').count().catch(() => 0);

  if (loginForm > 0 && usernameField > 0 && passwordField > 0) return 'wordpress-credentials';
  if (isWpLoginUrl(currentUrl)) return 'wordpress-custom-or-sso';
  return 'sso-or-external';
}

async function waitForManualAuthentication(page, siteUrl) {
  console.log('\n🔐 Complete the login in the browser window.');
  console.log('   Standard WordPress login, 2FA, Google/Microsoft SSO, and custom');
  console.log('   authentication flows can be completed manually.');
  console.log('   IMPORTANT: the script will NOT repeatedly navigate to /wp-admin/');
  console.log('   while you are completing the login. This prevents SSO/login loops.\n');

  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    // Do not navigate here. Authentication can happen on an external IdP and then
    // redirect back to WordPress. Re-navigation to /wp-admin/ can restart SSO.
    if (await isAuthenticated(page, siteUrl, { navigate: false })) return true;
    await page.waitForTimeout(2000);
  }
  return false;
}

async function openNormalLogin(page, siteUrl) {
  const normalUrl = joinSitePath(siteUrl, 'wp-login.php?normal');
  console.log(`\n🧩 SSO detected on /wp-admin/. Trying normal WordPress login:`);
  console.log(`   ${normalUrl}`);
  await page.goto(normalUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.timeout });
  await page.waitForTimeout(1200);
  return normalUrl;
}

async function authenticate(siteUrl, sessionFile) {
  fs.mkdirSync(CONFIG.sessionDir, { recursive: true });
  const browser = await chromium.launch({ headless: CONFIG.headless });

  let context;
  if (fs.existsSync(sessionFile)) {
    console.log(`\n🔎 Saved session found: ${path.relative(process.cwd(), sessionFile)}`);
    context = await browser.newContext({ storageState: sessionFile });
    const page = await context.newPage();
    if (await isAuthenticated(page, siteUrl)) {
      console.log('✅ Saved session is still valid. No login required.');
      await context.close();
      await browser.close();
      return sessionFile;
    }
    console.log('⚠️  Saved session is expired or not valid for this site.');
    await context.close();
  }

  context = await browser.newContext();
  const page = await context.newPage();

  // STEP 1: Let /wp-admin/ reveal whether this site uses standard WP auth or SSO.
  const adminUrl = joinSitePath(siteUrl, 'wp-admin/');
  console.log(`\n🌐 Opening admin entry point: ${adminUrl}`);
  await page.goto(adminUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.timeout });
  await page.waitForTimeout(1000);

  if (await isAuthenticated(page, siteUrl, { navigate: false })) {
    console.log('✅ Already authenticated.');
  } else {
    let method = await detectLoginMethod(page);
    console.log(`🔐 Initial authentication flow detected: ${method}`);

    // STEP 2: If /wp-admin/ sends us directly to SSO, do NOT call page.goto(/wp-admin/)
    // again. Instead, try the site's explicit normal-login bypass URL exactly once.
    if (method === 'sso-or-external') {
      await openNormalLogin(page, siteUrl);
      method = await detectLoginMethod(page);
      console.log(`🔐 Normal-login endpoint result: ${method}`);

      const current = page.url();
      if (isWpLoginUrl(current)) {
        console.log('📝 WordPress login page is open.');
      } else {
        console.log('⚠️  The normal-login endpoint redirected away from WordPress login.');
        console.log(`   Current URL: ${current}`);
      }
    } else if (method === 'wordpress-credentials') {
      console.log('📝 Standard WordPress username/password login page is open.');
    }

    console.log('\n🔐 Complete the login entirely in the browser window.');
    console.log('   Enter username/email and password in the browser itself.');
    console.log('   Complete 2FA, Microsoft/Azure, Google, or any other SSO steps there.');
    console.log('   The script will detect successful authentication automatically.');
    console.log('   The browser will close automatically after authentication succeeds.\n');

    // Crucially, this checks the current page without navigating to /wp-admin/.

    if (!(await isAuthenticated(page, siteUrl, { navigate: false }))) {
      const authenticated = await waitForManualAuthentication(page, siteUrl);
      if (!authenticated) {
        await context.close();
        await browser.close();
        throw new Error('Authentication was not completed within 10 minutes.');
      }
    }
  }

  await context.storageState({ path: sessionFile });
  console.log(`💾 Session saved: ${path.relative(process.cwd(), sessionFile)}`);
  console.log('   The saved state is sensitive and should not be committed to Git.');

  await context.close();
  await browser.close();
  return sessionFile;
}

async function main() {
  console.log('\n==============================================');
  console.log(' WordPress Gutenberg Block Crash Scanner');
  console.log(' Authentication — Dynamic Site & Session');
  console.log('==============================================\n');
  console.log('Supported site types:');
  console.log('  • Standard WordPress      https://example.com');
  console.log('  • Multisite subdirectory  https://example.com/investor');
  console.log('  • Multisite subdomain     https://investor.example.com');
  console.log('  • Standard WP login       /wp-login.php');
  console.log('  • Normal-login bypass     /wp-login.php?normal');
  console.log('  • SSO / 2FA / custom auth (manual browser completion)\n');

  const input = process.env.SCAN_SITE_URL || await ask('Enter WordPress site URL: ');
  if (!input) throw new Error('No site URL was provided.');

  const siteUrl = normalizeSiteUrl(input);
  const sessionFile = safeSessionName(siteUrl);

  console.log(`\n🎯 Target WordPress site: ${siteUrl}`);
  console.log(`🗂️  Session identity: ${path.basename(sessionFile)}`);

  await authenticate(siteUrl, sessionFile);

  console.log('\n==============================================');
  console.log(' PHASE 1 COMPLETE');
  console.log('==============================================');
  console.log(`Site:       ${siteUrl}`);
  console.log(`Session:    ${path.relative(process.cwd(), sessionFile)}`);
  console.log('Status:     Authentication successful');
  console.log('\nNo post types or content were scanned yet.');
  console.log('That will be implemented in Phase 2.\n');
}

main().catch((error) => {
  console.error(`\n❌ ${error.message}`);
  process.exitCode = 1;
});
