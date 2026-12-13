# Satr Orders: notes for Claude Code sessions

Satr Orders is the Electron desktop app (macOS and Windows) for the Satr hijab store (satrhijab.store,
`0bhtzh-gk.myshopify.com`). It handles orders, Black Horse shipping, returns, COD settlement and
double-entry books on Supabase. The owner is Mostafa: write to him in Egyptian Arabic, addressed in
the masculine, and keep it short. Code, commits and comments are in English.

## Where things are

| What | Where |
|---|---|
| This app (private) | `~/Desktop/satr-orders`, GitHub `mostafamohamed8499/satr-orders`, branch `main` |
| Public generic app | `~/Projects/shopify-orders-desk`, GitHub `mostafamohamed8499/shopify-orders-desk` (MIT, Bosta). Never put Satr data in it |
| Old accounting project | `mostafamohamed8499/footed`: archived, merged into this app. Don't revive it |
| Database | Supabase project **footed-prod**, ref `jxuvjkqhlcxdzcjaufmy` (free plan). Migrations in `supabase/migrations/` |
| Shopify app | "Satr Orders" in the Dev Dashboard. It uses a client-credentials token whose scopes are listed in the README |
| Backups | `~/Documents/Satr Backups/satr-backup-YYYY-MM-DD.json`, written daily while the app is open; the newest 30 are kept |
| App data | `~/Library/Application Support/Satr Orders/` (`settings.json` holds secrets encrypted with `safeStorage`) |

## Layout

- `main.js`, `preload.js`: the Electron main process and its IPC.
- `renderer/`: the UI. Plain JS; `books.js` is the «الحسابات» screen.
- `src/main/`: Shopify client, order sync, accounting connection (`accounting.js`, `acctQueue.js`,
  `supabase.js`), `books.js` (orders → journal entries) and the xlsx reader/writer.
- `src/accounting/`: pure accounting logic: `rules.js` (`planOrder`, settlement, opening) and
  `audit.js` (the daily read-only check). Plus money, entries, reports and backup.
- `src/shared/`: shared code: orders, `lifecycle.js` (states and tags), i18n with English in `strings-en.js`.
- `test/`: `run-tests.js` runs everything, including the DB tests on PGlite with the real migrations.

## Hard rules

- **Accounting freeze until 2027-01-01.** Don't touch `src/accounting/`, `src/main/books.js`,
  `src/main/accounting.js`, `src/main/acctQueue.js`, `src/shared/lifecycle.js` or `supabase/migrations/`
  unless Mostafa names the change himself.
  - `docs/FREEZE.json` holds their sha256 hashes and `npm test` enforces them.
  - An allowed change updates FREEZE.json in the same commit.
- **Accounting rules** live in `docs/ACCOUNTING_RULES.md`. Any rule change is written there and shown
  to Mostafa *before* coding.
- **Known issues K1–K8** are in `docs/KNOWN-ISSUES.md`.
  - They stay open by decision, and each one has a manual workaround.
  - Their tests in `test/known-issues-tests.js` show as `SKIPPED (known)`.
  - If one starts passing, the run fails on purpose: move the test into the normal suite.
- **Shopify is the source of truth** for orders. Never write test data on real orders or real products.
- **Migrations:** applied migrations are never edited. A fix is a new migration.
- **Secrets:** never put a key, token or password in the repo or the chat.
  - App secrets go through Electron `safeStorage`.
  - The service-role key never goes into the app, the repo or a chat. Only `create-satr-user.command`
    fetches it, at run time.
  - The publishable (anon) key in `src/shared/supabase-project.js` is public by design.
- **Interface text** goes through `t()`, with the English in `src/shared/strings-en.js` (`npm test` checks it).
  Arabic digits are accepted in every input.

## Workflow

- Every new piece of logic gets tests, and `npm test` must pass before each commit.
- One commit per fix, then push.
- Stage files by name; never `git add -A`.
- Commits end with the `Co-Authored-By` line.
- Reviews have been done in rounds: the findings become tests (`test/review-*-findings-tests.js`) and
  then fixes. Mostafa ended the rounds on 2026-12-06 and chose the known-issues list instead.
- Ask Mostafa only for what truly needs him: a password, approving a prompt, an accounting rule
  change, or a final click.

## Commands

```bash
npm test                      # all tests: logic, i18n, freeze, accounting e2e and DB (PGlite)
npm start                     # run from source
./build-and-install.command   # test, build the mac app, install it to /Applications, try the Windows build
```

- **Prod DB tests:** run `test/db/ledger-tests.sql` through the Supabase SQL editor or MCP `execute_sql`.
  It always ends by raising an exception with the results as JSON, so nothing is committed on prod.
- **Read-only checks against the live store:** write an Electron script in a scratch folder.
  - It should `require` `src/main/settings` and `ShopifyClient`.
  - Set `userData` to `~/Library/Application Support/Satr Orders`.
  - Run it with `./node_modules/.bin/electron <dir>`.
  - Quit the app first, so the two don't both refresh the Supabase session.

## Releasing Satr

1. Bump the version: `npm version X.Y.Z --no-git-tag-version`, then commit `package.json` and `package-lock.json` as `X.Y.Z`.
2. Run `./build-and-install.command` and check that `build.log` ends with `BUILD_DONE status=ok`.
3. Tag and push: `git tag -a vX.Y.Z -m "Satr Orders X.Y.Z"` and `git push --follow-tags`.

The public app releases from CI: pushing a `v*` tag in shopify-orders-desk builds the `.dmg` and
`.exe` installers and attaches them to a GitHub release.

## Things that run on their own

- **`.github/workflows/keep-supabase-awake.yml`** calls the anon `app_ping()` once a day, so the
  free project never pauses.
  - The URL and anon key are the repo secrets `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
  - GitHub can turn scheduled workflows off after 60 days with no repo activity. The workflow's
    last step re-enables itself through the API on every run (`actions: write`), which resets that
    timer, so it keeps running with no commits. If a run ever shows that step failing, re-enable
    the workflow from the Actions tab.
- **The app, while open:**
  - pings Supabase hourly;
  - writes the daily backup;
  - sends the offline queue;
  - runs the daily read-only audit, which puts mismatches in «محتاج مراجعة».
- **Local reminders** (scheduled tasks):
  - `satr-jan1-opening` on 2027-01-01, for opening balances (see `docs/JAN-1-CHECKLIST.md`);
  - `pos-staging-90-days` on 2027-02-25.

## Docs

- `README.md`: setup (Arabic).
- `docs/USER-GUIDE.md`: Mostafa's weekly routine.
- `docs/ACCOUNTING_RULES.md`, `docs/KNOWN-ISSUES.md` and `docs/JAN-1-CHECKLIST.md`.
- `docs/MISSING-COSTS.md`: product costs.
