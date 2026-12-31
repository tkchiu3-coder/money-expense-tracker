# Money Expense Tracker (GitHub Pages + Google Drive)

Static web app, no build step. GitHub Pages serves the HTML/CSS/JS;
The header ⟳ button force-reloads past browser/CDN cache: it
navigates with a unique `?_r=` token that the shell propagates to
every local asset (CSS/JS/icons/manifest) and remembers in
localStorage, so the OAuth return (whose redirect_uri cannot carry
`_r`) and later relaunches keep the fresh asset URLs. A build
marker shared by index.html and the app JS self-heals any
index/JS version skew with one guarded reload; Settings shows the
current build. Force reload cannot beat GitHub Pages deploy lag
for a just-pushed build (usually a few minutes).
all data lives in JSON files in a **Money Expense Tracker** folder in
the owner's Google Drive (one folder per app; folder and files are
tagged `appProperties {appId: "money-expense-tracker"}`), split one
file per month to minimize data loading (schemaVersion 3, "monthly";
schemaVersion 2 data is dual-read and migrated in-app, see Categories).
App identity lives in `config.js` (`APP_ID`, `APP_NAME`,
`DRIVE_FOLDER_NAME`, `FILE_PREFIX`); a reusable starter extracted
from this app is kept locally at
`~/workspace/projects/portable-app-template/` (not in this repo).
Older installs kept the JSON files at Drive root: on first load after
upgrading, the app finds/creates its folder and moves the index and
every month file into it in batches with progress (cancel resumes
next load; inaccessible `needsRefill` files are skipped and Repair
recreates those in the folder). The index records `driveFolderId`
and `folderMigrationDone`; reads are by `fileId`, so location never
affects loading.

- `money-expense-tracker-data.json` — the **index**: `baseCurrency`,
  `accounts`, `exchangeRates`, `budgets`, `recurring`,
  `categories` (`[{id, name}]`), `nextCategoryId`,
  `categoryMigrationDone`, `nextTransactionId`, and a `months` map
  keyed `YYYY-MM`. Each month entry holds `fileId`, `fileName`,
  `count`, `incomeBaseCents`, `expenseBaseCents`,
  `categoryExpenseBaseCents` and `categoryTxCounts` (both keyed by
  category **id**, as a string),
  `accountDeltas` (balance movement per account, in that account's
  currency), `accountTxCounts`, and `accountFlowBaseCents`
  (`{accountId: {in, out}}`, income/expense in base currency). These
  aggregates are enough for balances, overview, forecast and
  the last-6-months report without downloading transaction files.
- `money-expense-tracker-YYYY-MM.json` — one per month:
  `{schemaVersion: 3, month: "YYYY-MM", transactions: [...]}`.
  Transactions store `categoryId` (never a category name string);
  budgets/recurring likewise.
  A month file is created lazily on the first transaction saved in
  that month. On load the app also pre-creates app-owned files for the
  current and next month (best-effort) so Muse can insert into those
  without any repair step.

Startup downloads only the index + the current month. The Transactions
tab has a month picker (month fields are buttons showing e.g.
"Dec 2026" in both UIs — never a native month input, so no iOS
two-line display or blanking Reset; clicking opens the custom
themed picker, "This month" resets to the current month, and a
month value is never blank) and loads that month on demand (cached
in memory); Reports loads the selected month on demand. Add/edit
dialogs never autofocus a field. Adding, editing
(including moving a transaction across months) or deleting saves only
the affected month file(s) plus the index with refreshed aggregates.
CSV import loads/saves only the months the CSV touches (category
names resolve to existing category ids or create new ones; dedupe
compares the resolved id). Export JSON loads all months and
downloads the combined shape with `categories: [{id, name}]`,
`nextCategoryId`, and each transaction carrying both `categoryId`
and the human-readable `category` name; Import JSON (replace all)
accepts that shape and the old name-only shape, splitting either
back into monthly files with category ids.

## Categories (IDs, Settings > Categories)

Categories live in the index as `{id, name}` with hierarchical
names (`Food:Lunch` rolls up to `Food`). **Settings > Categories**
lists them with usage counts: **Rename** changes the name only
(id stable, all history follows instantly; renaming a parent also
renames its subcategories' prefix), **Merge** moves a category's
transactions into another category (subcategories move under the
target, merging where they already exist; month files are rewritten
in batches with progress), **Delete** works only when unused, and
**Add category** creates one (`Parent:Child` for a subcategory).
Duplicate names are rejected case-insensitively.

The built-in starter categories (Food & drink, Card payment, …)
only seed a brand-new empty dataset/demo; they are never merged
into real data. On load, unused starter-named categories left in
the index by older builds are removed automatically (a starter
name actually used in the data, e.g. Utilities, is kept).

Upgrading schemaVersion 2 data: on first load the app assigns ids
to every category (index list and aggregate keys), then
rewrites each month file in batches with a progress overlay,
converting legacy `category` name strings to `categoryId` and
refreshing aggregates (month file first, then index, per batch).
It is idempotent and resumable: cancelling or closing mid-way
leaves a dual-read state (legacy names and ids both display
correctly) and the migration resumes on next load;
`categoryMigrationDone` is set only when every month is converted.
Keep the app open until it finishes.

Amounts are stored in cents; a credit account's `balanceCents` is
negative when money is owed (derived: opening balance + sum of
`accountDeltas` across months).

## Files

- `index.html` — shared shell; picks the UI version before first paint
- `app-v2.js`, `styles-v2.css` — **new version (v2 design, default)**:
  fintech card design, bottom navigation on mobile, spending donut,
  net-worth heroes. Same data layer as the old version.
- `app.js`, `styles.css` — **old version**, kept intact
- Switching: Settings → Interface has an **Old version** button
  (in the old UI it reads **New version**). Normal startup never
  shows a sign-in page: with a valid token the app loads Drive
  directly, without one it redirects to Google immediately (after
  the biometric gate). The sign-in card ("Sign in with Google" /
  "Use local demo instead" / Old-New version) only appears with
  `?manual=1`, after an OAuth error return, or after repeated
  sign-in/load failure; `?demo=1` enters the local demo directly.
  `?ui=old` / `?ui=new` also work. The choice persists in
  `localStorage` (`met-ui`) so it survives the OAuth redirect; both
  UIs read/write the identical Drive index + monthly files.
- `bio-lock.js` — optional biometric lock (Face ID / Touch ID /
  Windows Hello via WebAuthn), shared by both UIs; see below
- `config.js` — app identity (`APP_ID`, `APP_NAME`,
  `DRIVE_FOLDER_NAME`, `FILE_PREFIX`) and `GOOGLE_CLIENT_ID`
  (empty = local demo mode)
- `manifest.webmanifest`, `apple-touch-icon.png`, `icon-192.png`,
  `icon-512.png`, `icon-maskable-512.png`, `favicon.svg`,
  `favicon-32.png`, `favicon-16.png` — installable web-app icon
  (indigo gradient donut + $) for iOS/Android home-screen shortcuts.
  An existing home-screen shortcut must be deleted and re-added to
  pick up a new icon.
- `scripts/smoke-test.mjs` — pre-push runtime smoke test (see
  Release procedure); no dependencies, `node scripts/smoke-test.mjs`
- No seed/personal data file: this repo is public, so account names,
  balances and transactions must never be committed here. `.gitignore`
  blocks `seed.js` and data JSON as a safeguard.

## One-time Google setup

1. Go to <https://console.cloud.google.com/> and create a project
   (e.g. `money-expense-tracker`). No billing account is needed.
2. **APIs & Services → Library**: enable **Google Drive API**.
3. **APIs & Services → OAuth consent screen**:
   - User type: **External**
   - App name: `Money Expense Tracker`, support email: your email
   - Scopes: add `https://www.googleapis.com/auth/drive.file`
     (the app can only touch files it created)
   - Test users: add your own Google account
   - Leave the app in **Testing** status — fine for personal use
     (note: in Testing, refresh tokens expire after 7 days, but this
     app uses short-lived access tokens and simply re-prompts).
4. **APIs & Services → Credentials → Create credentials →
   OAuth client ID**:
   - Application type: **Web application**
   - Authorized JavaScript origins:
     - `https://tkchiu3-coder.github.io`
     - (optional, for local testing) `http://localhost:8000`
   - No redirect URI is needed for the token flow used here.
5. Copy the generated **Client ID** into `config.js`:
   `GOOGLE_CLIENT_ID: "xxxx.apps.googleusercontent.com"`.
   The client ID is not a secret; it is safe in a public repo.

## Publish on GitHub Pages

1. Create a public repo (e.g. `money-expense-tracker`) and push these
   files to the `main` branch root.
2. Repo **Settings → Pages**: source = `main` branch, `/ (root)`.
3. The app will be at
   `https://tkchiu3-coder.github.io/money-expense-tracker/`
   (origin `https://tkchiu3-coder.github.io`, matching step 4 above).

## Release procedure (every push)

Version control: this repo's `main` branch, one commit per change,
GitHub Pages deploys `main`. Every shipped build is also tagged
`build-<build>` (e.g. `build-2026-12-31.6`) so any build can be
found and restored exactly. Data lives in Google Drive, separate
from code, so a code rollback never touches data.

1. Bump the build marker (`YYYY-MM-DD.N`) in **all three** places:
   `window.__metBuild` in `index.html`, `MET_BUILD` in `app.js`
   and in `app-v2.js`. (Docs/scripts-only pushes that change no app
   file do not need a bump.)
2. Syntax check: `node --check app.js && node --check app-v2.js &&
   node --check bio-lock.js && node --check config.js`.
3. **Runtime smoke test (mandatory):**
   `node scripts/smoke-test.mjs`. It evaluates the scripts
   top-level with browser stubs and fails on load-time errors
   (e.g. the TDZ `const X = X || ...` that killed build
   2026-12-31.5, which `node --check` cannot catch), and asserts
   the build markers agree and config identity is present.
   Do not push on a failure.
4. Scan the publishable tree for private data/secrets, compare
   remote blob SHAs, then push to `main`.
5. Tag the pushed commit: `build-<build>` (annotated or
   lightweight), e.g. `build-2026-12-31.6`.
6. Verify live: fetch the Pages site after deploy lag and confirm
   the served build marker is the new build; in the app it shows
   under Settings → Interface.

Rollback: revert the bad commit (or check out the last good
`build-*` tag's files) and push to `main` with a new build marker;
Pages redeploys and Drive data is untouched.

## Biometric lock (optional, per device)

At startup, if the lock is not set up on this surface and a
platform authenticator is available, the app asks whether to set
it up (**Enable** / **Not now** — asked again next startup /
**Don't ask again** — remembered locally; Settings → Security →
**Biometric lock** can still enable it later). Enabling registers
a platform passkey (Face ID / Touch ID / Windows Hello) for this
origin via WebAuthn. Once on, every app open automatically invokes
the passkey prompt before any data renders or the Google redirect
runs — no tap needed where the browser allows WebAuthn without a
user gesture; where it does not (some Safari surfaces), the lock
screen waits for one tap on **Unlock**. Resuming after the app was
hidden for more than ~15 seconds re-locks the same way. Returning
from the Google sign-in redirect does not ask twice and does not
show the setup prompt. Turning it off in Settings requires
biometric confirmation first (and stops the startup prompt). If
biometrics fail, **Sign in with Google instead** on the lock
screen clears the session, turns the lock off on that device, and
does a full Google sign-in (re-enable in Settings afterwards).

Honest limits: this is a **client-side gate only** — there is no
server verifying the WebAuthn assertion, so it stops casual access
on an unlocked device; it is not account security and does not
replace Google sign-in. Biometric data never leaves the device; the
app stores only the credential id and an enabled flag in
`localStorage`. Storage is per device **and per browser surface**
(Safari vs the home-screen app vs desktop browser), so enable it in
each surface you use.

## How data sync works

- On sign-in the app searches Drive for `money-expense-tracker-data.json`
  (scope `drive.file`, so it only sees files it created). If missing, it
  creates an empty index. If present in the old single-file shape (a
  `transactions` array, no schemaVersion 2), it **migrates in place**:
  transactions are split into monthly files first, then the file is
  rewritten as the index, preserving accounts, rates, budgets and
  recurring items. An empty old file converts cleanly with no month
  files. Existing records are brought in via Settings > Import JSON/CSV.
- Every change is saved back with `files.update` (affected month
  file(s) first, then the index). Before saving, the app re-checks
  `modifiedTime`/`version` of the index and every month file it is
  about to write; if someone else (e.g. Muse inserting a transaction)
  changed one, you get a conflict banner with **Reload from Drive** /
  **Overwrite anyway** instead of silently clobbering newer records.
- Sign-in is a full-page redirect to Google (no popups, which some
  webviews block); the access token is kept in `sessionStorage` so a
  refresh within the tab does not sign you out. Tokens last about an
  hour, then the app redirects to Google again. There is no
  sign-in page on normal startup (see Switching above); loop
  protection counts consecutive auto-redirects/load failures that
  never produced a loaded app and only then falls back to the
  sign-in card with an error and retry.
- Import/Export JSON buttons in Settings work in both modes.
- Overview **Protected** (on by default): clicking an account opens
  its Account Register; turn Protected off to edit/delete accounts
  or reorder them.
- Swipe left/right anywhere on the main content (background,
  cards, header, rows) to move to the next/previous view in tab
  order (stops at both ends; Register counts as Accounts). On a
  row, a short swipe-left released in the delete zone (~80px up
  to the pager threshold) still deletes; continuing past
  ~140px (35% of viewport width, capped 240px) or flicking
  fast (>=120px at >=1px/ms) cancels the delete and pages
  instead. Buttons, inputs, charts and dialogs never trigger
  it. Safari's own edge back/forward gesture may still win at
  the extreme screen edge.
- Account order (v2 UI): with Overview **Protected** off, drag an
  account by its ⠿ handle to reorder within its Cash/Credit/Bank
  group, or drop it into another group to change its type (credit
  limit / statement / due day are kept if moved back). Order is the
  optional `sortOrder` field on each account in the index; until the
  first reorder groups are alphabetical. The old UI ignores
  `sortOrder` and keeps it intact on save.
  Import JSON replaces all data.
- **Import CSV** (Settings) appends old records without wiping current
  data. Headers are auto-detected case-insensitively in English or
  Chinese (date/日期， amount/金額 or 支出/收入 or debit/credit,
  category/分類， account/賬戶， note/備註， type/類型， currency/貨幣）;
  dates may be `YYYY-MM-DD`, `YYYY/MM/DD`, `DD/MM/YYYY` or `DD-MM-YYYY`;
  negative amounts import as expenses. Missing accounts are created
  (bank type), exact duplicates (same date, amount, category, note,
  account) are skipped, and a summary shows imported / skipped / failed
  rows. Unrecognized headers produce an error listing what was found.
- With `GOOGLE_CLIENT_ID` empty, the app runs in demo mode on
  `localStorage`, starting empty — handy for trying the UI.

## Note on `drive.file` and Muse inserts

Because `drive.file` is per-file, the web app cannot see a JSON that
Muse created through its own Drive connection — opening it by ID
returns **404**, even if the ID is recorded in the index. (An earlier
version of this README wrongly said recording the `fileId` was enough;
it is not.) Editing a file the **app created** is fine: access is
preserved. So:

- The index file must be created by the web app on first sign-in
  (empty, then Import JSON/CSV); Muse updates it by ID afterwards.
- Muse must only write transactions into month files that are listed
  in the index **and were created/repaired by the app** (the app
  pre-creates current + next month on load for exactly this).
- For a month not in the index (e.g. bulk-importing old years), Muse
  must not expect the app to read connector-created files. Options:
  (a) import via the app's own CSV/JSON import, which creates
  app-owned files; (b) create the files + index aggregates, then the
  user runs **Settings > Repair month file access** and then tells
  Muse "refill".
- **Repair**: the app probes every month in
  the index; for each 404 month it creates a new app-owned
  `money-expense-tracker-YYYY-MM.json` containing
  `{schemaVersion: 3, month, transactions: [], needsRefill: true}`,
  repoints `months[mk].fileId` at it, sets `needsRefill: true` on the
  index entry, and keeps all aggregates/counts unchanged. Muse then
  refills: write the month's transactions into that file (removing
  `needsRefill` from the file), clear `needsRefill` on the index
  entry, and confirm aggregates still match the refilled records.
  The old inaccessible files are left in Drive untouched (the app
  cannot see/delete them); the user may delete the duplicates by hand
  once refill is confirmed. Repaired/new month files are created
  inside the app folder with the `appId` tag.

### How Muse (or another client) inserts a transaction

1. Read the index `money-expense-tracker-data.json` (in the
   **Money Expense Tracker** Drive folder; `driveFolderId` in the
   index, files tagged `appProperties {appId:
   "money-expense-tracker"}` — use the folder/prefix from
   `config.js`, never Drive root, for anything new). Note
   `nextTransactionId`, the accounts, and the target month's entry.
2. The target month must already have an app-created/repaired file in
   the index (current/next month are pre-created on app load). If it
   does not, ask the user to open the app first (current/next month),
   import via the app, or run Repair + refill for older months —
   do **not** create a month file through the Drive connection and
   expect the app to read it.
3. Resolve the category: find it in the index `categories`
   (`[{id, name}]`, case-insensitive, hierarchical names like
   `Food:Lunch` — ensure the parent exists too) or append
   `{id: nextCategoryId, name}` and increment `nextCategoryId`.
   Write the transaction with `categoryId` only — never a
   `category` name string. If `categoryMigrationDone` is not yet
   true, still write `categoryId`; the app dual-reads legacy
   records until its migration finishes.
4. Load that month's file (`months["YYYY-MM"].fileId`), append the
   transaction with `id` = `nextTransactionId`, and increment
   `nextTransactionId` in the index. Amounts in cents; `kind` is
   `expense` / `income` / `transfer` / `adjustment` (adjustment
   amount is signed); set `baseAmountCents` / `baseCurrency` like
   existing records.
5. Refresh that month's aggregates in the index from the month's full
   transaction list (`count`, `incomeBaseCents`, `expenseBaseCents`,
   `categoryExpenseBaseCents` and `categoryTxCounts` keyed by
   category id as a string, `accountDeltas`, `accountTxCounts`,
   `accountFlowBaseCents`). Preserve `fileId`/`fileName`; clear
   `needsRefill` only when the file again holds the full records.
   When refilling a repaired month, write `categoryId` on every
   transaction (converting any legacy `category` names via the
   index category list).
6. Save the month file first, then the index. If the app is open, its
   next save will detect the changed `version`/`modifiedTime` and ask
   the user to reload instead of overwriting your insert.
