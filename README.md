# WordPress Editor Health Scanner (detects block crashes, empty rendered blocks and editor crash)

## What this version does

The production entry point is a single command:

```bash
node scan.js
```

It orchestrates the proven workflow without collapsing the individual phase implementations into one large file:

1. **Phase 1 — Authentication**
   - Normal WordPress login
   - `/wp-admin/`, `/wp-login.php`, and normal-login bypass handling
   - SSO / Microsoft / Google / 2FA through the headed browser
   - Multisite subdirectory and subdomain support
   - Persistent saved session

2. **Phase 2A — Content Discovery**
   - WordPress REST post-type discovery
   - Published, scheduled, draft, pending and private counts where available
   - REST collection URLs
   - No admin-menu crawling
   - No full content inventory download

3. **Phase 2B — Editor Classification**
   - One representative editor visit per non-empty post type
   - Gutenberg / Classic / Other / Unknown classification
   - Empty post types are skipped

4. **Phase 3 — Dynamic Scan**
   - Quick, Sample, Full and Custom scan modes
   - Only Gutenberg-enabled, non-empty post types are scan candidates
   - Existing dynamic REST retrieval and pagination behavior is preserved
   - Existing crash detection is preserved
   - Detects:
     - **Editor Crash** — `The editor has encountered an unexpected error.`
     - **Block Crash** — `Attempt recovery`
     - **Block rendered as empty** — informational; does not fail the scan by itself

## Run

```bash
npm install
node scan.js
```

The first run may open a headed browser for login. Complete the entire login in the browser. The saved session is reused on later runs when still valid.

## Reports

CSV files are the user-facing output and remain under `reports/`. During a unified run, Phase 2A, Phase 2B, and the scanner also create JSON/log artifacts for debugging. After the final editor-health CSV is successfully generated, the unified runner removes all `reports/*.json` and `reports/*.log` files. Saved authentication state under `sessions/` is never removed.

The final scan CSV is named like:

`wordpress-editor-health-report-<site>-<timestamp>.csv`

Authentication state is stored under `sessions/`. Treat these files as sensitive and never commit them.

## Internal modules

The role-based modules remain available for troubleshooting and controlled reruns:

```bash
node authentication.js
node content-discovery.js
node editor-classification.js
node gutenberg-scan.js
```

The production workflow is still `node scan.js`.

## Design principle

The unified command is an **orchestrator**, not a rewrite. The tested modules remain separate so failures can be isolated and a module can be rerun independently when troubleshooting.
