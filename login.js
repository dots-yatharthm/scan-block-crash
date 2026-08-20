const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto('https://www.adient.com/wp-login.php?normal');

  // 👇 Manual login (enter email, password, OTP)
  console.log("👉 Please login manually including 2FA...");

  await page.waitForURL('**/wp-admin/**', { timeout: 0 });

  // Save session
  await context.storageState({ path: 'storageState.json' });

  console.log("✅ Session saved!");

  await browser.close();
})();