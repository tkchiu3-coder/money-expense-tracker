// App identity + Google OAuth. One Drive folder and file prefix per
// app, so sibling apps built from the same template never mix files.
// Fill in GOOGLE_CLIENT_ID after creating an OAuth 2.0 Web client in
// Google Cloud Console (see README.md). While it is empty the app runs
// in local demo mode using localStorage.
window.APP_CONFIG = {
  APP_ID: "money-expense-tracker",
  APP_NAME: "Money Expense Tracker",
  DRIVE_FOLDER_NAME: "Money Expense Tracker",
  FILE_PREFIX: "money-expense-tracker",
  GOOGLE_CLIENT_ID: "201360287769-d1b7gk8mobpu9dgstqn8fvlmigah3f59.apps.googleusercontent.com",
  DATA_FILE_NAME: "money-expense-tracker-data.json"
};
