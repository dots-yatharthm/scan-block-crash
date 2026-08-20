const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// Configuration
const CONFIG = {
  headless: false,
  timeout: 60000,
  navigationWait: 4000,
  scrollDistance: 400,
  scrollInterval: 300,
  maxRetries: 3,
  concurrency: 2,
  storageState: 'storageState.json',
  outputDir: './reports'
};

// Logger utility
class Logger {
  constructor(logFile) {
    this.logFile = logFile;
    this.ensureLogDir();
  }

  ensureLogDir() {
    const dir = path.dirname(this.logFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  log(level, message) {
    const timestamp = new Date().toISOString();
    const logEntry = `[${timestamp}] [${level}] ${message}`;
    console.log(logEntry);
    fs.appendFileSync(this.logFile, logEntry + '\n');
  }

  info(message) { this.log('INFO', message); }
  warn(message) { this.log('WARN', message); }
  error(message) { this.log('ERROR', message); }
}

// URL validation utility
class URLValidator {
  static validate(url) {
    try {
      new URL(url);
      return true;
    } catch {
      return false;
    }
  }

  static deduplicate(urls) {
    return [...new Set(urls)];
  }
}

// CSV export utility
class CSVExporter {
  static escapeCsvValue(value) {
    if (typeof value !== 'string') return value;
    if (value.includes(',') || value.includes('"') || value.includes('\n')) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  }

  static convert(data, timestamp) {
    const headers = ['URL', 'Block Crash Count', 'Status', 'Timestamp'];
    const rows = data.map(item => [
      this.escapeCsvValue(item.url),
      item.count,
      item.status,
      item.timestamp
    ]);

    return [
      headers.join(','),
      ...rows.map(row => row.map(v => this.escapeCsvValue(v)).join(','))
    ].join('\n');
  }
}

// Retry logic
async function retryAsync(fn, maxRetries = CONFIG.maxRetries, delay = 1000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === maxRetries) throw err;
      await new Promise(resolve => setTimeout(resolve, delay * attempt));
    }
  }
}

// Auto-scroll with timeout
async function autoScroll(page, logger) {
  try {
    const { scrollDistance, scrollInterval } = CONFIG;
    const payload = { distance: scrollDistance, interval: scrollInterval, timeout: 30000 };

    const scrollScript = async ({ distance, interval, timeout }) => {
      const findScrollable = () => {
        const candidates = Array.from(
          document.querySelectorAll(
            'body, html, div, section, main, article, .edit-post-layout__content, .block-editor__container, .editor-styles-wrapper'
          )
        );
        const scrollable = candidates.find(el => {
          const style = getComputedStyle(el);
          return (
            el.scrollHeight > el.clientHeight &&
            ['auto', 'scroll', 'overlay'].includes(style.overflowY)
          );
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

        setTimeout(() => {
          clearInterval(timer);
          resolve();
        }, timeout);
      });
    };

    await page.evaluate(scrollScript, payload);

    const frame = page.frame({ name: 'editor-canvas' });
    if (frame) {
      await frame.evaluate(scrollScript, payload);
    }

    if (!CONFIG.headless) {
      await page.waitForTimeout(500);
    }
  } catch (err) {
    logger.warn(`Auto-scroll failed: ${err.message}`);
  }
}

// Page scanner
async function scanPage(page, url, logger) {
  const startTime = Date.now();
  let locator;

  try {
    // Navigate with retry
    await retryAsync(async () => {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: CONFIG.timeout
      });
    });

    // Wait for Gutenberg stabilization
    await page.waitForTimeout(CONFIG.navigationWait);

    // Detect iframe (Gutenberg canvas)
    const iframeLocator = page.locator('iframe[name="editor-canvas"]');
    const hasIframe = await iframeLocator.count() > 0;

    if (hasIframe) {
      const frame = page.frameLocator('iframe[name="editor-canvas"]');
      locator = frame.locator('button:has-text("Attempt recovery")');
    } else {
      locator = page.locator('button:has-text("Attempt recovery")');
    }

    // Scroll and count blocks
    await autoScroll(page, logger);
    const count = await locator.count();

    const duration = Date.now() - startTime;
    logger.info(`✅ Scanned: ${url} (${duration}ms) - Found ${count} crash block(s)`);

    return {
      url,
      count,
      status: count > 0 ? 'FAILED' : 'PASSED',
      timestamp: new Date().toISOString(),
      duration
    };

  } catch (err) {
    const duration = Date.now() - startTime;
    logger.error(`Failed: ${url} - ${err.message}`);

    return {
      url,
      count: 0,
      status: 'ERROR',
      timestamp: new Date().toISOString(),
      duration,
      error: err.message
    };
  }
}

// Concurrent queue processor
async function processConcurrently(urls, browser, logger, concurrency = CONFIG.concurrency) {
  const results = [];
  const queue = [...urls];
  const processing = new Set();

  while (queue.length > 0 || processing.size > 0) {
    while (processing.size < concurrency && queue.length > 0) {
      const url = queue.shift();
      const page = await browser.newContext({ storageState: CONFIG.storageState }).then(ctx => ctx.newPage());

      const promise = scanPage(page, url, logger)
        .then(result => {
          results.push(result);
          return result;
        })
        .finally(() => {
          page.close();
          processing.delete(promise);
        });

      processing.add(promise);
    }

    if (processing.size > 0) {
      await Promise.race(processing);
    }
  }

  return results;
}

// Main execution
(async () => {
  const startTime = Date.now();
  const timestamp = new Date().toISOString().split('T')[0];
  const logger = new Logger(`${CONFIG.outputDir}/scan-${timestamp}.log`);

  // Ensure output directory
  if (!fs.existsSync(CONFIG.outputDir)) {
    fs.mkdirSync(CONFIG.outputDir, { recursive: true });
  }

  logger.info('🚀 Scan started');

  let urls = [
    "https://www.adient.com/czech-republic/wp-admin/post.php?post=65&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=4&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=93&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=325&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=82&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=75&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=394&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=30&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=99&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=88&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=406&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=55&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=114&action=edit",
  "https://www.adient.com/czech-republic/wp-admin/post.php?post=103&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=4&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=63&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=68&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=43&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=30&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=178&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=53&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=57&action=edit",
  "https://www.adient.com/hungary/wp-admin/post.php?post=222&action=edit",
  "https://www.adient.com/north-macedonia/wp-admin/post.php?post=157&action=edit",
  "https://www.adient.com/north-macedonia/wp-admin/post.php?post=24&action=edit",
  "https://www.adient.com/north-macedonia/wp-admin/post.php?post=37&action=edit",
  "https://www.adient.com/north-macedonia/wp-admin/post.php?post=3&action=edit",
  "https://www.adient.com/north-macedonia/wp-admin/post.php?post=48&action=edit",
  "https://www.adient.com/north-macedonia/wp-admin/post.php?post=42&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=48&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=71&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=62&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=75&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=99&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=80&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=85&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=103&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=89&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=107&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=58&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=111&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=232&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=6&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=118&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=38&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=184&action=edit",
  "https://www.adient.com/germany/wp-admin/post.php?post=420&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=50&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=43&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=31&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=55&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=6&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=60&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=93&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=64&action=edit",
  "https://www.adient.com/unitedkingdom/wp-admin/post.php?post=68&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=59&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=64&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=78&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=4&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=5&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=193&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=12&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=214&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=68&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=50&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=40&action=edit",
  "https://www.adient.com/spain/wp-admin/post.php?post=52&action=edit"
  ];

  // Validate and deduplicate URLs
  urls = URLValidator.deduplicate(urls.filter(url => {
    const valid = URLValidator.validate(url);
    if (!valid) logger.warn(`Invalid URL skipped: ${url}`);
    return valid;
  }));

  logger.info(`📋 Processing ${urls.length} URLs`);

  const browser = await chromium.launch({ headless: CONFIG.headless });

  try {
    const results = await processConcurrently(urls, browser, logger, CONFIG.concurrency);

    // Sort by failures first, then crashes
    results.sort((a, b) => {
      const statusOrder = { FAILED: 0, ERROR: 1, PASSED: 2 };
      const statusDiff = statusOrder[a.status] - statusOrder[b.status];
      return statusDiff !== 0 ? statusDiff : b.count - a.count;
    });

    // Export CSV
    const csvData = CSVExporter.convert(results, timestamp);
    const reportPath = `${CONFIG.outputDir}/block-errors-${timestamp}.csv`;
    fs.writeFileSync(reportPath, csvData);

    // Summary statistics
    const failed = results.filter(r => r.count > 0).length;
    const errors = results.filter(r => r.status === 'ERROR').length;
    const totalDuration = Date.now() - startTime;

    logger.info(`\n📊 Scan Summary:`);
    logger.info(`✅ Total URLs: ${results.length}`);
    logger.info(`❌ Pages with crashes: ${failed}`);
    logger.info(`⚠️ Errors encountered: ${errors}`);
    logger.info(`⏱️ Total time: ${(totalDuration / 1000).toFixed(2)}s`);
    logger.info(`📄 Report saved: ${reportPath}`);

  } finally {
    await browser.close();
    logger.info('🏁 Scan complete');
  }
})();