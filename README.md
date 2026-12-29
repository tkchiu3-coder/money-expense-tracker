# Money Expense Tracker (GitHub Pages + Google Drive)

Static web app, no build step. GitHub Pages serves the HTML/CSS/JS;
all data lives in one JSON file (`money-expense-tracker-data.json`) in
the owner's Google Drive. Amounts are stored in cents; a credit
account's `balanceCents` is negative when money is owed. The JSON shape
matches the Muse Money Expense Tracker export, so Muse can insert
transactions by updating that Drive file.

## Files

- `index.html`, `app.js`, `styles.css` — the app
- `config.js` — set `GOOGLE_CLIENT_ID` here (empty = local demo mode)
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
     (the app can only touch files it created or you pick for it)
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

## How data sync works

- On sign-in the app searches Drive for `money-expense-tracker-data.json`
  (scope `drive.file`, so it only sees files it created). If missing, it
  creates an empty file. If present, it downloads it. Existing records
  are then brought in via Settings > Import JSON, or inserted into that
  Drive file afterwards.
- Every change is saved back with `files.update`. Before saving, the app
  re-checks the file's `modifiedTime`/`version`; if someone else (e.g.
  Muse inserting a transaction) changed it, you get a conflict banner
  with **Reload from Drive** / **Overwrite anyway** instead of silently
  clobbering the newer records.
- Access tokens last about an hour; the app re-requests silently and
  only shows a popup when Google requires interaction.
- Import/Export JSON buttons in Settings work in both modes.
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
Muse created through its own Drive connection. So the file must be
created by the web app on first sign-in (empty, then Import JSON), after
which Muse updates that same file by ID through its Drive connection.
