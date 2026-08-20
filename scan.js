#!/usr/bin/env node

/**
 * WordPress Gutenberg Block Crash Scanner
 * Production entry point.
 *
 * The proven Phase 1 -> Phase 2A -> Phase 2B -> Phase 3 implementations remain
 * separate modules/scripts. This file orchestrates them so the user only needs
 * one command: `npm run scan`.
 */

const { spawn } = require('child_process');
const readline = require('readline');
const path = require('path');
const fs = require('fs');

function ask(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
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

function runPhase(label, script, siteUrl) {
  return new Promise((resolve, reject) => {
    console.log(`\n================================================`);
    console.log(` ${label}`);
    console.log(`================================================\n`);

    const child = spawn(process.execPath, [path.resolve(__dirname, script)], {
      cwd: __dirname,
      env: { ...process.env, SCAN_SITE_URL: siteUrl, SCAN_MASTER_RUN: '1' },
      stdio: 'inherit',
    });

    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${label} exited with code ${code}.`));
      }
    });
  });
}

function cleanupDebugReports() {
  const reportsDir = path.join(__dirname, 'reports');
  if (!fs.existsSync(reportsDir)) return 0;

  let removed = 0;
  for (const name of fs.readdirSync(reportsDir)) {
    if (!/\.(json|log)$/i.test(name)) continue;
    const file = path.join(reportsDir, name);
    try {
      if (fs.statSync(file).isFile()) {
        fs.unlinkSync(file);
        removed += 1;
      }
    } catch (error) {
      console.warn(`⚠️ Could not remove debug artifact ${name}: ${error.message}`);
    }
  }
  return removed;
}

async function main() {
  console.log(`
================================================
 WordPress Gutenberg Block Crash Scanner
 Production Scanner — Unified Workflow
================================================
`);
  console.log('This single command runs the proven workflow:');
  console.log('  1. Authentication / session validation');
  console.log('  2. Post type + status discovery');
  console.log('  3. Editor classification');
  console.log('  4. Gutenberg editor health scan');
  console.log('\nThe individual phase scripts remain available for troubleshooting.\n');

  const input = await ask('Enter WordPress site URL:\n> ');
  if (!input) throw new Error('A site URL is required.');

  const siteUrl = normalizeSiteUrl(input);
  console.log(`\n🎯 Target site: ${siteUrl}`);

  let removedDebugArtifacts = 0;

  try {
    await runPhase('AUTHENTICATION', 'authentication.js', siteUrl);
    await runPhase('CONTENT DISCOVERY', 'content-discovery.js', siteUrl);
    await runPhase('EDITOR CLASSIFICATION', 'editor-classification.js', siteUrl);
    await runPhase('GUTENBERG EDITOR HEALTH SCAN', 'gutenberg-scanner.js', siteUrl);

    // The JSON/log files are intentionally generated during the run for debugging.
    // Once the final CSV has been successfully written by the scanner, remove all
    // debug JSON/log artifacts so normal users see only useful CSV reports.
    removedDebugArtifacts = cleanupDebugReports();
  } catch (error) {
    console.error(`\n❌ Unified scan stopped: ${error.message}`);
    console.error('   The failed phase was stopped without starting later phases.');
    process.exitCode = 1;
    return;
  }

  console.log(`
================================================
 UNIFIED SCAN COMPLETE
================================================
`);
  console.log(`Site: ${siteUrl}`);
  console.log('Authentication:        ✅');
  console.log('Content discovery:    ✅');
  console.log('Editor classification: ✅');
  console.log('Gutenberg editor health scan: ✅');
  console.log(`\n🧹 Removed ${removedDebugArtifacts} temporary JSON/log debug artifact(s).`);
  console.log('📄 CSV reports are available in the reports/ directory.');
  console.log('🔐 Saved authentication state is stored in sessions/ and should never be committed to Git.');
}

main().catch(error => {
  console.error(`\n❌ Unified scanner failed: ${error.message}`);
  process.exitCode = 1;
});
