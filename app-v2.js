"use strict";
/* Build marker: must match window.__metBuild in index.html. */
const MET_BUILD = "2027-01-02.1";
window.__metAppBuild = MET_BUILD;
/* Self-heal index/JS version skew (one cached, one fresh — the
   usual reason force reload "didn't take"): reload once with a
   fresh cache-bust. Guarded per build pair per session so a
   not-yet-deployed build can never loop. The hash is preserved
   here because an OAuth return may carry the token in it. */
(function healBuildSkew() {
  if (window.__metBuild === MET_BUILD) return;
  const pair = String(window.__metBuild) + "->" + MET_BUILD;
  try {
    if (sessionStorage.getItem("met-build-heal") === pair) return;
    sessionStorage.setItem("met-build-heal", pair);
  } catch (e) { /* storage unavailable: still heal once via _r */ }
  const url = new URL(location.href);
  url.searchParams.set("_r", Date.now() + "-" +
    Math.random().toString(36).slice(2, 8));
  location.replace(url.toString());
})();

/* Money Expense Tracker — static GitHub Pages app, Google Drive JSON store.
   Storage (schemaVersion 3, "monthly"; v2 dual-read): money-expense-tracker-data.json is
   an index (accounts, rates, budgets, recurring, nextTransactionId, and
   per-month aggregates); transactions live in one file per month,
   money-expense-tracker-YYYY-MM.json, loaded on demand so startup only
   downloads the index + current month. Amounts in cents, credit balance
   negative = owed, exchangeRates rate = base currency per 1 foreign unit. */

const CURRENCIES = ["HKD","USD","CNY","JPY","EUR","GBP","AUD","CAD","SGD","TWD",
  "KRW","THB","MYR","PHP","IDR","VND","INR","CHF","NZD","AED"];
const CATEGORIES = ["Food & drink","Groceries","Transport","Housing","Utilities",
  "Shopping","Entertainment","Health","Education","Travel","Insurance",
  "Salary","Interest","Transfer","Card payment","Reconciliation","Other"];
const CONFIG = window.APP_CONFIG || {};
/* App identity (config.js): one Drive folder + file prefix per
   app, so sibling apps built from the same template never mix
   files. Defaults keep older config.js working. */
const APP_ID = CONFIG.APP_ID || "money-expense-tracker";
const APP_NAME = CONFIG.APP_NAME || "Money Expense Tracker";
const DRIVE_FOLDER_NAME = CONFIG.DRIVE_FOLDER_NAME || APP_NAME;
const FILE_PREFIX = CONFIG.FILE_PREFIX || APP_ID;
const DATA_FILE_NAME = CONFIG.DATA_FILE_NAME ||
  FILE_PREFIX + "-data.json";
const DEMO = !CONFIG.GOOGLE_CLIENT_ID;
const LS_DATA = "met-demo-data";
const LS_FILE_ID = "met-drive-file-id";
const LS_SIGNED_IN = "met-signed-in";
const SS_TOKEN = "met-access-token";
/* No personal records ship with this public app. First sign-in creates an
   empty Drive file; existing records are brought in via Settings > Import
   JSON (or inserted into the Drive file afterwards), never via the repo. */
const EMPTY_DATA = {baseCurrency: "HKD", accounts: [], transactions: [],
  exchangeRates: [], budgets: [], recurring: [], categories: []};

let state = null;          // the index object (schemaVersion 3, see below)
let monthCache = new Map(); // "YYYY-MM" -> {transactions, fileId, meta}
let monthLoading = new Map(); // "YYYY-MM" -> Promise (dedupe loads)
let txMonth = null;        // month shown in the Transactions tab
let accountMonth = null;   // month shown in the Accounts tab
let sharedMonth = null;    // selected month kept across Transactions/Accounts/Reports
function setSharedMonth(mk) {
  if (!mk) return;
  sharedMonth = mk; txMonth = mk; accountMonth = mk;
  for (const id of ["#tx-month", "#account-month", "#report-month", "#register-month"]) {
    const el = document.querySelector(id);
    if (el && el.value !== mk) el.value = mk;
  }
}
function getSharedMonth() {
  if (!sharedMonth) setSharedMonth(monthKeyOf(todayISO()));
  return sharedMonth;
}
let cfFrom = null, cfTo = null, cfAccountId = ""; // Cash Flow tab state
let cfRangeTouched = false; // user picked a range/preset manually
let dirtyMonths = new Set(); // months with unsaved changes
let indexDirty = false;
let mode = DEMO ? "demo" : "drive";
let driveFileId = localStorage.getItem(LS_FILE_ID) || null;
let driveMeta = null;
let driveFolderId = null; // app folder in Drive (see ensureDriveFolder)      // index file {modifiedTime, version} as loaded/saved
let accessToken = null;
let tokenExpiry = 0;
let pendingSave = null;
let lastSyncedIndexJson = null; // index content as loaded/last saved by us
let changeGen = 0; // bumped on every mutation, for save coalescing

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
/* Dynamic pulldown width (2026-12-30): every <select> fits its
   selected option text + padding + chevron, capped by CSS
   max-width:100% (long names truncate, never overflow).
   field-sizing:content is not in iOS Safari, so measure with
   canvas (exact font) — works everywhere. Refit on change,
   on option repopulation (MutationObserver), after renderAll
   and after a form opens (programmatic value sets). */
const _fitCanvas = document.createElement("canvas").getContext("2d");
function fitSelect(sel) {
  if (!sel || sel.tagName !== "SELECT") return;
  const opt = sel.selectedOptions && sel.selectedOptions[0];
  const text = opt ? opt.textContent.trim() : "";
  const cs = getComputedStyle(sel);
  _fitCanvas.font = cs.fontStyle + " " + cs.fontWeight + " " +
    cs.fontSize + " " + cs.fontFamily;
  const textW = _fitCanvas.measureText(text).width;
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const border = parseFloat(cs.borderLeftWidth) +
    parseFloat(cs.borderRightWidth);
  // Custom chevron (appearance:none) already lives in padding-right;
  // a native chevron needs its own room.
  const chevron = cs.appearance === "none" ||
    cs.webkitAppearance === "none" ? 2 : 28;
  sel.style.width = Math.max(72, Math.ceil(textW + pad + border + chevron)) + "px";
}
function fitAllSelects() {
  document.querySelectorAll("select").forEach(fitSelect);
}
document.addEventListener("change", (e) => {
  if (e.target && e.target.tagName === "SELECT") fitSelect(e.target);
});
let _fitQueued = false;
new MutationObserver(() => {
  if (_fitQueued) return;
  _fitQueued = true;
  requestAnimationFrame(() => { _fitQueued = false; fitAllSelects(); });
}).observe(document.documentElement, {childList: true, subtree: true});
if (document.fonts && document.fonts.ready)
  document.fonts.ready.then(fitAllSelects);
const todayISO = () => {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") +
    "-" + String(d.getDate()).padStart(2,"0");
};
/* Add-transaction default date: the selected (shared) month from the
   month picker, with today's day-of-month clamped to that month's
   last day (today 31st viewing Nov -> Nov 30; current month -> today;
   no month picked yet -> current month, i.e. today). */
const defaultTxDate = () => {
  const today = todayISO();
  const mk = getSharedMonth();
  if (!/^\d{4}-\d{2}$/.test(mk || "")) return today;
  const [y, m] = mk.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const day = Math.min(Number(today.slice(8, 10)), lastDay);
  return mk + "-" + String(day).padStart(2, "0");
};
/* Money display: HKD amounts show a plain $ (never HK$), whatever the
   base currency; every other currency keeps its Intl prefix/code. */
const fmt = (cents, currency) => {
  const cur = currency || state.baseCurrency;
  const v = (cents || 0) / 100;
  try {
    const s = new Intl.NumberFormat("en-HK",
      {style:"currency", currency: cur}).format(v);
    return cur === "HKD" ? s.replace("HK$", "$") : s;
  } catch {
    return cur === "HKD"
      ? (v < 0 ? "-$" : "$") + Math.abs(v).toFixed(2)
      : (cur || "") + " " + v.toFixed(2);
  }
};
const parseMoney = (str) => {
  const v = parseFloat(String(str).replace(/,/g, ""));
  return Number.isFinite(v) ? Math.round(v * 100) : NaN;
};
const nextId = (rows) => rows.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
const accountById = (id) => state.accounts.find((a) => a.id === id);
/* categories:start (pure helpers, unit-tested under node) */
/* Merge category lists: trim, dedupe, add hierarchical parents
   ("Food" for "Food:Lunch"), sort with parents before children. */
function mergeCategories(...lists) {
  const set = new Set();
  for (const list of lists) {
    for (const raw of list || []) {
      const cat = String(raw ?? "").trim();
      if (!cat) continue;
      const parts = cat.split(":").map((x) => x.trim()).filter(Boolean);
      for (let i = 1; i <= parts.length; i++)
        set.add(parts.slice(0, i).join(":"));
    }
  }
  return [...set].sort((a, b) => {
    if (b.startsWith(a + ":")) return -1;
    if (a.startsWith(b + ":")) return 1;
    return a.localeCompare(b);
  });
}

/* Category IDs (schemaVersion 3, 2026-12-31): categories are
   {id, name} in the index; transactions/budgets/recurring store
   categoryId only, and month aggregates key categoryExpense/
   categoryTxCounts by id. Names stay hierarchical ("Food:Lunch")
   for parent rollup. Legacy name strings are dual-read until the
   one-time in-app migration rewrites every month file. */
const cleanCategoryName = (raw) => String(raw ?? "").trim()
  .split(":").map((x) => x.trim()).filter(Boolean).join(":");
const compareCategoryNames = (a, b) => {
  if (b.startsWith(a + ":")) return -1;
  if (a.startsWith(b + ":")) return 1;
  return a.localeCompare(b);
};
const sortCategoryList = (list) =>
  [...list].sort((x, y) => compareCategoryNames(x.name, y.name));
function findCategoryByNameIn(holder, name) {
  const clean = cleanCategoryName(name).toLowerCase();
  return (holder.categories || []).find(
    (c) => c.name.toLowerCase() === clean) || null;
}
function categoryNameByIdIn(holder, id) {
  const c = (holder.categories || []).find((x) => x.id === Number(id));
  return c ? c.name : null;
}
/* Ensure a category (and its hierarchical parents) exists in
   holder {categories, nextCategoryId}; returns its stable id.
   Case-insensitive match keeps the existing name/id. */
function ensureCategoryIn(holder, rawName) {
  if (!Array.isArray(holder.categories)) holder.categories = [];
  if (!holder.nextCategoryId) holder.nextCategoryId =
    holder.categories.reduce((m, c) => Math.max(m, c.id || 0), 0) + 1;
  const clean = cleanCategoryName(rawName) || "Other";
  const parts = clean.split(":");
  let found = null;
  for (let i = 1; i <= parts.length; i++) {
    const name = parts.slice(0, i).join(":");
    found = findCategoryByNameIn(holder, name);
    if (!found) {
      found = {id: holder.nextCategoryId++, name};
      holder.categories.push(found);
    }
  }
  return found.id;
}
/* Register an externally-supplied id (import/migration) so display
   never loses it; placeholder name until renamed in Settings. */
function ensureCategoryIdIn(holder, id) {
  const num = Number(id);
  if (!Number.isFinite(num)) return ensureCategoryIn(holder, "Other");
  if (!Array.isArray(holder.categories)) holder.categories = [];
  let found = holder.categories.find((c) => c.id === num);
  if (!found) {
    found = {id: num, name: "Category " + num};
    holder.categories.push(found);
  }
  holder.nextCategoryId = Math.max(holder.nextCategoryId || 1, num + 1);
  return num;
}
/* Normalize a raw category list (legacy strings or {id,name}) into
   holder, deduping case-insensitively and adding parents. Existing
   ids are preserved; new names get fresh ids in list order. */
function normalizeCategoriesIn(holder, rawList, rawNext) {
  holder.categories = [];
  holder.nextCategoryId = 1;
  for (const raw of rawList || []) {
    if (raw && typeof raw === "object") {
      const name = cleanCategoryName(raw.name);
      if (!name) continue;
      const existing = findCategoryByNameIn(holder, name);
      if (existing) continue;
      const id = Number(raw.id);
      if (Number.isFinite(id) && id > 0 &&
          !holder.categories.some((c) => c.id === id)) {
        // Parents first so hierarchy is complete.
        const parts = name.split(":");
        for (let i = 1; i < parts.length; i++)
          ensureCategoryIn(holder, parts.slice(0, i).join(":"));
        holder.categories.push({id, name});
        holder.nextCategoryId = Math.max(holder.nextCategoryId, id + 1);
      } else ensureCategoryIn(holder, name);
    } else if (cleanCategoryName(raw)) ensureCategoryIn(holder, raw);
  }
  if (rawNext) holder.nextCategoryId =
    Math.max(holder.nextCategoryId, Number(rawNext) || 1);
  return holder;
}
/* Rename plan: new list with the category (and, for a parent, every
   descendant's prefix) renamed; ids unchanged. Returns null on a
   case-insensitive duplicate or empty name. */
function renameCategoryInList(categories, id, rawNewName) {
  const target = (categories || []).find((c) => c.id === Number(id));
  const newName = cleanCategoryName(rawNewName);
  if (!target || !newName) return null;
  const renamed = categories.map((c) => {
    if (c.id === target.id) return {...c, name: newName};
    if (c.name.startsWith(target.name + ":"))
      return {...c, name: newName + c.name.slice(target.name.length)};
    return {...c};
  });
  const seen = new Set();
  for (const c of renamed) {
    const k = c.name.toLowerCase();
    if (seen.has(k)) return null;
    seen.add(k);
  }
  return renamed;
}
/* Merge plan: mapping {fromId: toId} for the source and any
   descendant whose target-prefixed name already exists; renames
   {id: newName} for descendants that simply move under the target
   (ids unchanged); removeIds are the mapped categories. */
function mergeCategoryPlan(categories, fromId, toId) {
  const from = (categories || []).find((c) => c.id === Number(fromId));
  const to = (categories || []).find((c) => c.id === Number(toId));
  if (!from || !to || from.id === to.id) return null;
  if (to.name.startsWith(from.name + ":")) return null; // into own child
  const mapping = {[from.id]: to.id};
  const renames = {};
  for (const c of categories) {
    if (!c.name.startsWith(from.name + ":")) continue;
    const moved = to.name + c.name.slice(from.name.length);
    const existing = categories.find((x) =>
      x.id !== c.id && x.name.toLowerCase() === moved.toLowerCase());
    if (existing) mapping[c.id] = existing.id;
    else renames[c.id] = moved;
  }
  return {mapping, renames, removeIds: Object.keys(mapping).map(Number)};
}
/* Resolve a record's category id (dual-read). create=true registers
   a legacy name / unknown id in holder. */
function recordCategoryIdIn(holder, rec, create) {
  if (!rec) return create ? ensureCategoryIn(holder, "Other") : null;
  if (rec.categoryId != null && rec.categoryId !== "") {
    return create ? ensureCategoryIdIn(holder, rec.categoryId)
      : Number(rec.categoryId);
  }
  const name = cleanCategoryName(rec.category) || "Other";
  if (create) return ensureCategoryIn(holder, name);
  const found = findCategoryByNameIn(holder, name);
  return found ? found.id : null;
}
function recordCategoryNameIn(holder, rec) {
  if (!rec) return "Other";
  if (rec.categoryId != null && rec.categoryId !== "") {
    return categoryNameByIdIn(holder, rec.categoryId) ||
      cleanCategoryName(rec.category) || "Other";
  }
  return cleanCategoryName(rec.category) || "Other";
}
/* Aggregate keys are category ids (schema 3) or legacy names. */
function categoryKeyNameIn(holder, key) {
  if (/^\d+$/.test(String(key))) {
    return categoryNameByIdIn(holder, Number(key)) || String(key);
  }
  return cleanCategoryName(key) || "Other";
}
function categoryKeyIdIn(holder, key) {
  if (/^\d+$/.test(String(key)) &&
      categoryNameByIdIn(holder, Number(key))) return Number(key);
  return ensureCategoryIn(holder, categoryKeyNameIn(holder, key));
}

/* Built-in starter categories (CATEGORIES) only seed a brand-new
   empty dataset / demo. Once real categories exist they are never
   merged in — a legacy import must show exactly its own categories,
   not app-invented ones like "Card payment". */
function maybeSeedBuiltinCategories(holder, builtinNames, hasExistingData) {
  if (hasExistingData || (holder.categories || []).length) return false;
  for (const name of builtinNames || []) ensureCategoryIn(holder, name);
  return true;
}
/* One-time cleanup (idempotent): drop index categories whose name is
   a built-in starter but which nothing uses — these were seeded by
   older builds / the category-ID migration, not present in the
   source data. A built-in name that IS used (e.g. "Utilities" in a
   legacy import), has subcategories, or is referenced by a budget/
   recurring item is kept. Deferred (returns 0) until every month
   with transactions has categoryTxCounts, so income-only usage is
   never mistaken for unused; also a no-op on an empty dataset so a
   fresh account/demo keeps its starter list. Returns count removed.
   Note: a deliberately added but still-unused built-in-named
   category is indistinguishable from a seeded one and is removed;
   it can simply be re-added in Settings > Categories. */
function pruneUnusedBuiltinCategoriesIn(s, builtinNames) {
  const months = Object.values(s.months || {});
  if (!months.some((e) => (e.count || 0) > 0)) return 0;
  if (months.some((e) => (e.count || 0) > 0 && !e.categoryTxCounts))
    return 0;
  const builtins = new Set((builtinNames || [])
    .map((n) => cleanCategoryName(n).toLowerCase()));
  const usedIds = new Set(), usedNames = new Set();
  const markKey = (key) => {
    if (/^\d+$/.test(String(key))) usedIds.add(Number(key));
    else usedNames.add(cleanCategoryName(key).toLowerCase());
  };
  for (const entry of months) {
    for (const [key, v] of Object.entries(entry.categoryTxCounts || {}))
      if (v > 0) markKey(key);
    // Expense key presence counts as use even if the total nets to 0.
    for (const key of Object.keys(entry.categoryExpenseBaseCents || {}))
      markKey(key);
  }
  for (const rec of [...(s.budgets || []), ...(s.recurring || [])]) {
    if (rec.categoryId != null && rec.categoryId !== "")
      usedIds.add(Number(rec.categoryId));
    else if (rec.category)
      usedNames.add(cleanCategoryName(rec.category).toLowerCase());
  }
  const cats = s.categories || [];
  const isUsed = (c) => usedIds.has(c.id) ||
    usedNames.has(c.name.toLowerCase()) ||
    cats.some((x) => x.name.startsWith(c.name + ":")) ||
    [...usedNames].some((n) => n.startsWith(c.name.toLowerCase() + ":"));
  const before = cats.length;
  s.categories = cats.filter((c) =>
    !(builtins.has(c.name.toLowerCase()) && !isUsed(c)));
  return before - s.categories.length;
}
/* categories:end */

/* Category list for pickers/filter/settings: exactly the index
   categories (built-in starters are only seeded into an empty
   dataset, never merged into real data); derived aggregate/budget
   keys are ensured here so externally-inserted names stay
   selectable. */
function knownCategoryList() {
  for (const entry of Object.values(state.months || {})) {
    for (const key of Object.keys(entry.categoryExpenseBaseCents || {}))
      categoryKeyIdIn(state, key);
    for (const key of Object.keys(entry.categoryTxCounts || {}))
      categoryKeyIdIn(state, key);
  }
  for (const b of state.budgets || []) recordCategoryIdIn(state, b, true);
  for (const r of state.recurring || []) recordCategoryIdIn(state, r, true);
  return sortCategoryList(state.categories || []);
}
function knownCategories() {
  return knownCategoryList().map((c) => c.name);
}
const ensureCategoryId = (name) => ensureCategoryIn(state, name);
/* Default for a new transaction/recurring item: existing "Other" if
   the data has one, else the first real category — never invent a
   built-in category in someone's real list just by opening a form. */
function defaultCategoryId() {
  const other = findCategoryByNameIn(state, "Other");
  if (other) return other.id;
  const list = sortCategoryList(state.categories || []);
  return list.length ? list[0].id : ensureCategoryId("Other");
}
const categoryNameById = (id) => categoryNameByIdIn(state, id);
const txCategoryName = (t) => recordCategoryNameIn(state, t);
const txCategoryId = (t, create) => recordCategoryIdIn(state, t, create);
const categoryKeyName = (key) => categoryKeyNameIn(state, key);
/* Remember a category in the index (returns its id) so it stays in
   the filter/picker even if income-only or later unused. */
function rememberCategory(cat) {
  return ensureCategoryIn(state, cat);
}
/* Usage per category id from index aggregates (expense totals are
   always present; counts are complete once migration has run). */
function categoryUsage() {
  const usage = {};
  const bump = (id) => usage[id] || (usage[id] = {count: 0, expense: 0,
    hasCount: false});
  for (const entry of Object.values(state.months || {})) {
    for (const [key, v] of Object.entries(
        entry.categoryExpenseBaseCents || {}))
      bump(categoryKeyIdIn(state, key)).expense += v;
    for (const [key, v] of Object.entries(entry.categoryTxCounts || {})) {
      const u = bump(categoryKeyIdIn(state, key));
      u.count += v; u.hasCount = true;
    }
  }
  return usage;
}
const setStatus = (msg) => { $("#sync-status").textContent = msg; };

/* monthly-storage:start (pure helpers, unit-tested under node) */

const monthKeyOf = (dateStr) => String(dateStr).slice(0, 7);
const monthFileName = (mk) => FILE_PREFIX + "-" + mk + ".json";
const isMonthKey = (mk) => /^\d{4}-\d{2}$/.test(String(mk || ""));

/* Base-currency cents for a transaction. Prefers the stored base amount
   (historical rate); otherwise converts via rateLookup(currency), which
   returns base-per-unit or null. */
function txBaseCentsPure(t, accountsById, baseCurrency, rateLookup) {
  if (t.baseCurrency === baseCurrency && t.baseAmountCents != null) {
    return t.baseAmountCents;
  }
  const acc = accountsById[t.accountId];
  const r = rateLookup(acc ? acc.currency : baseCurrency);
  return r === null || r === undefined ? 0 : Math.round(t.amountCents * r);
}

/* Aggregates stored in the index per month, sufficient for balances,
   overview, forecast and the last-6-months report without
   downloading that month's transactions. accountDeltas are in each
   account's own currency (balance movement); the *BaseCents figures are
   in base currency. accountTxCounts counts both sides of a transfer
   (account-delete guard). accountFlowBaseCents is income/expense only
   (reports by-account table). */
function computeMonthAggregates(transactions, accounts, baseCurrency, rateLookup, categoryKeyFn) {
  const byId = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const agg = {count: transactions.length, incomeBaseCents: 0,
    expenseBaseCents: 0, netBaseDeltaCents: 0,
    categoryExpenseBaseCents: {}, categoryTxCounts: {},
    accountDeltas: {}, accountTxCounts: {}, accountFlowBaseCents: {}};
  const delta = (id, cents) => {
    if (id === null || id === undefined) return;
    agg.accountDeltas[id] = (agg.accountDeltas[id] || 0) + cents;
  };
  const countTx = (id) => {
    if (id === null || id === undefined) return;
    agg.accountTxCounts[id] = (agg.accountTxCounts[id] || 0) + 1;
  };
  const catKey = categoryKeyFn ||
    ((t) => String(t.categoryId ?? t.category ?? "Other"));
  for (const t of transactions) {
    countTx(t.accountId);
    const ck = catKey(t);
    agg.categoryTxCounts[ck] = (agg.categoryTxCounts[ck] || 0) + 1;
    if (t.kind === "expense") {
      delta(t.accountId, -t.amountCents);
      const base = txBaseCentsPure(t, byId, baseCurrency, rateLookup);
      agg.expenseBaseCents += base;
      agg.netBaseDeltaCents -= base;
      agg.categoryExpenseBaseCents[ck] =
        (agg.categoryExpenseBaseCents[ck] || 0) + base;
      const f = agg.accountFlowBaseCents[t.accountId] ||
        (agg.accountFlowBaseCents[t.accountId] = {in: 0, out: 0});
      f.out += base;
    } else if (t.kind === "income") {
      delta(t.accountId, t.amountCents);
      const base = txBaseCentsPure(t, byId, baseCurrency, rateLookup);
      agg.incomeBaseCents += base;
      agg.netBaseDeltaCents += base;
      const f = agg.accountFlowBaseCents[t.accountId] ||
        (agg.accountFlowBaseCents[t.accountId] = {in: 0, out: 0});
      f.in += base;
    } else if (t.kind === "adjustment") {
      delta(t.accountId, t.amountCents); // signed
      // Stored base amount is absolute; sign follows amountCents.
      agg.netBaseDeltaCents += Math.sign(t.amountCents) *
        Math.abs(txBaseCentsPure(t, byId, baseCurrency, rateLookup));
    } else if (t.kind === "transfer") {
      delta(t.accountId, -t.amountCents);
      countTx(t.counterAccountId);
      delta(t.counterAccountId, t.counterAmountCents ?? t.amountCents);
      // Net base effect: out of source, into destination (own-account
      // transfers net ~zero; cross-currency uses each side's rate).
      const counter = byId[t.counterAccountId];
      const rCounter = !counter ? null : counter.currency === baseCurrency
        ? 1 : rateLookup(counter.currency);
      agg.netBaseDeltaCents -=
        txBaseCentsPure(t, byId, baseCurrency, rateLookup);
      agg.netBaseDeltaCents += rCounter === null || rCounter === undefined
        ? 0 : Math.round((t.counterAmountCents ?? t.amountCents) * rCounter);
    }
  }
  return agg;
}

function groupTransactionsByMonth(transactions) {
  const months = {};
  for (const t of transactions || []) {
    const mk = monthKeyOf(t.date);
    (months[mk] || (months[mk] = [])).push(t);
  }
  return months;
}

/* Old single-file shape (or a combined export) -> {index, monthsTx}.
   Index month entries carry aggregates but no fileId yet. */
function splitCombinedData(raw, rateLookup) {
  const src = JSON.parse(JSON.stringify(raw || {}));
  const holder = normalizeCategoriesIn({}, src.categories,
    src.nextCategoryId);
  // Starters only for a brand-new empty dataset/demo; imported real
  // data keeps exactly its own categories.
  maybeSeedBuiltinCategories(holder, CATEGORIES,
    (src.transactions || []).length || (src.accounts || []).length ||
    (src.budgets || []).length || (src.recurring || []).length);
  const convertRec = (rec) => {
    if (!rec) return rec;
    rec.categoryId = recordCategoryIdIn(holder, rec, true);
    delete rec.category;
    return rec;
  };
  const transactions = (src.transactions || []).map(convertRec);
  const budgets = (src.budgets || []).map(convertRec);
  const recurring = (src.recurring || []).map(convertRec);
  const index = {
    schemaVersion: 3, storage: "monthly",
    baseCurrency: src.baseCurrency || "HKD",
    accounts: src.accounts || [],
    exchangeRates: src.exchangeRates || [],
    budgets, recurring,
    categories: holder.categories,
    nextCategoryId: holder.nextCategoryId,
    categoryMigrationDone: true,
    nextTransactionId: src.nextTransactionId ||
      transactions.reduce((m, t) => Math.max(m, t.id || 0), 0) + 1,
    months: {}
  };
  const monthsTx = groupTransactionsByMonth(transactions);
  const lookup = rateLookup || ((currency) => {
    if (currency === index.baseCurrency) return 1;
    const rows = index.exchangeRates
      .filter((r) => r.currency === currency &&
        (r.baseCurrency || index.baseCurrency) === index.baseCurrency)
      .sort((a, b) => String(b.asOfDate).localeCompare(String(a.asOfDate)));
    return rows.length ? rows[0].rate : null;
  });
  for (const [mk, txs] of Object.entries(monthsTx)) {
    index.months[mk] = {fileId: null, fileName: monthFileName(mk),
      ...computeMonthAggregates(txs, index.accounts, index.baseCurrency, lookup)};
  }
  return {index, monthsTx};
}

function isMonthlyIndex(raw) {
  return !!raw && (raw.schemaVersion === 2 || raw.schemaVersion === 3) &&
    raw.storage === "monthly" &&
    raw.months && typeof raw.months === "object" && !Array.isArray(raw.transactions);
}

/* Balances are derived: opening + sum of per-month accountDeltas. */
function balancesFromIndex(index) {
  const balances = {};
  for (const a of index.accounts) balances[a.id] = a.openingBalanceCents || 0;
  for (const entry of Object.values(index.months || {})) {
    for (const [id, cents] of Object.entries(entry.accountDeltas || {})) {
      if (balances[id] !== undefined) balances[id] += cents;
    }
  }
  return balances;
}

/* Insert or replace `record` in a {month: [tx]} map, removing any older
   copy from whichever month held it (cross-month edit). Returns the
   affected month keys. */
function moveTransaction(monthsTx, record) {
  const affected = new Set();
  for (const [mk, txs] of Object.entries(monthsTx)) {
    const i = txs.findIndex((t) => t.id === record.id);
    if (i >= 0) { txs.splice(i, 1); affected.add(mk); }
  }
  const mk = monthKeyOf(record.date);
  (monthsTx[mk] || (monthsTx[mk] = [])).push(record);
  affected.add(mk);
  return [...affected];
}
/* Repair planning: probeResults maps month -> "ok" | "missing" (404) |
   "error" (anything else). Only 404 months are repaired; other errors
   are left alone so a transient failure never replaces a good file. */
function planMonthRepair(months, probeResults) {
  const repair = [], ok = [], unknown = [];
  for (const mk of Object.keys(months || {}).sort()) {
    const r = probeResults ? probeResults[mk] : undefined;
    if (r === "missing") repair.push(mk);
    else if (r === "ok") ok.push(mk);
    else unknown.push(mk);
  }
  return {repair, ok, unknown};
}
const nextMonthKey = (mk) => {
  const [y, m] = String(mk).split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 1)); // m is 1-based, so this is next month
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
};
const emptyMonthAggregates = () => ({count: 0, incomeBaseCents: 0,
  expenseBaseCents: 0, netBaseDeltaCents: 0,
  categoryExpenseBaseCents: {}, categoryTxCounts: {},
  accountDeltas: {}, accountTxCounts: {}, accountFlowBaseCents: {}});

/* Begin/end balance for one account in month `mk`, from index
   aggregates only (no month file download): Begin is the opening
   balance plus every earlier month's delta; End adds this month's
   delta. For the current month, End is the latest balance. */
function accountBalancesForMonth(months, account, mk) {
  let beginCents = account.openingBalanceCents || 0;
  for (const [key, entry] of Object.entries(months || {})) {
    if (key < mk) beginCents += (entry.accountDeltas || {})[account.id] || 0;
  }
  const deltaCents =
    ((months || {})[mk] && months[mk].accountDeltas || {})[account.id] || 0;
  return {beginCents, deltaCents, endCents: beginCents + deltaCents};
}

/* Base-currency Begin/End totals across accounts for month `mk`.
   Accounts whose currency has no rate are excluded (and reported in
   missingCurrencies when they carry a non-zero balance). */
function monthBalanceTotals(accounts, months, mk, baseCurrency, rateLookup) {
  let beginBaseCents = 0, endBaseCents = 0;
  const missing = new Set();
  for (const a of accounts || []) {
    const {beginCents, endCents} = accountBalancesForMonth(months, a, mk);
    const r = a.currency === baseCurrency ? 1 : rateLookup(a.currency);
    if (r === null || r === undefined) {
      if (beginCents || endCents) missing.add(a.currency);
      continue;
    }
    beginBaseCents += Math.round(beginCents * r);
    endBaseCents += Math.round(endCents * r);
  }
  return {beginBaseCents, endBaseCents, missingCurrencies: [...missing]};
}

const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun",
  "Jul","Aug","Sep","Oct","Nov","Dec"];
function formatMonthLabel(mk) {
  const [y, m] = String(mk).split("-").map(Number);
  return (MONTH_NAMES[m - 1] || mk) + " " + y;
}

/* Month fields are BUTTONS, never native month inputs: iOS renders
   a readonly month input as two stacked lines ("December" / "2026")
   clipped in the 48px field, and a tap can still invoke the native
   picker (whose Reset blanks the value). The button shows one line
   ("Dec 2026"); a value adapter keeps every existing .value read/
   write and onchange handler working unchanged, and clicking opens
   only the custom month picker. */
const MONTH_FIELD_IDS = ["#tx-month", "#account-month", "#register-month",
                         "#report-month", "#cf-from", "#cf-to"];
function installMonthFields() {
  for (const id of MONTH_FIELD_IDS) {
    const el = document.querySelector(id);
    if (!el || el.dataset.monthField) continue;
    let val = monthKeyOf(todayISO());
    Object.defineProperty(el, "value", {
      configurable: true,
      get: () => val,
      set: (v) => {
        val = isMonthKey(v) ? v : monthKeyOf(todayISO());
        el.dataset.monthValue = val;
        el.textContent = formatMonthLabel(val);
        el.setAttribute("aria-label",
          "Month: " + formatMonthLabel(val) + ". Choose month");
      }
    });
    el.dataset.monthField = "1";
    el.value = val;
  }
}
installMonthFields();

/* Cash Flow series from index aggregates only. Points: the Begin
   balance of `fromMk`, then each month's End balance through `toMk`
   (gap months carry forward). All-accounts values are base currency
   (same totals as the Accounts tab: opening + converted deltas, so
   older months without netBaseDeltaCents still chart exactly for
   base-currency accounts); single-account values are that account's
   currency. Future months are the caller's responsibility to exclude
   from the default range (see cashFlowDefaultRange). */
function cashFlowDefaultRange(months, currentMk) {
  const keys = Object.keys(months || {}).filter((k) => k <= currentMk).sort();
  return {fromMk: keys.length ? keys[0] : currentMk, toMk: currentMk};
}
function monthKeysBetween(fromMk, toMk) {
  const keys = [];
  let mk = fromMk;
  while (mk <= toMk && keys.length < 1200) {
    keys.push(mk);
    mk = nextMonthKey(mk);
  }
  return keys;
}
function cashFlowSeries(accounts, months, opts) {
  const {accountId, fromMk, toMk, baseCurrency, rateLookup} = opts;
  const account = accountId
    ? (accounts || []).find((a) => a.id === Number(accountId)) : null;
  const beginEnd = (mk) => account
    ? accountBalancesForMonth(months, account, mk)
    : (() => { const t = monthBalanceTotals(accounts, months, mk,
        baseCurrency, rateLookup);
        return {beginCents: t.beginBaseCents, endCents: t.endBaseCents,
          missingCurrencies: t.missingCurrencies}; })();
  const keys = monthKeysBetween(fromMk, toMk);
  const points = [];
  let missingCurrencies = [];
  keys.forEach((mk, i) => {
    const r = beginEnd(mk);
    if (r.missingCurrencies) missingCurrencies = r.missingCurrencies;
    if (i === 0) points.push({mk, label: formatMonthLabel(mk) + " begin",
      cents: r.beginCents});
    points.push({mk, label: formatMonthLabel(mk) + " end",
      cents: r.endCents});
  });
  return {points, currency: account ? account.currency : baseCurrency,
    missingCurrencies};
}
/* monthly-storage:end */

function normalizeIndex(raw) {
  const s = JSON.parse(JSON.stringify(raw || {}));
  const wasV3 = s.schemaVersion === 3;
  s.schemaVersion = 3;
  s.storage = "monthly";
  s.baseCurrency = s.baseCurrency || "HKD";
  s.accounts = s.accounts || [];
  s.exchangeRates = s.exchangeRates || [];
  s.budgets = s.budgets || [];
  s.recurring = s.recurring || [];
  s.months = s.months || {};
  s.nextTransactionId = s.nextTransactionId || 1;
  delete s.transactions;
  // Categories: legacy name strings -> {id, name}; built-in starters
  // seeded ONLY into a brand-new empty dataset (never merged into
  // real data); aggregate keys rekeyed name -> id (in memory;
  // persisted with the migration / next save, idempotent on reload).
  normalizeCategoriesIn(s, s.categories, s.nextCategoryId);
  maybeSeedBuiltinCategories(s, CATEGORIES,
    s.accounts.length || s.budgets.length || s.recurring.length ||
    Object.values(s.months).some((e) => (e.count || 0) > 0));
  for (const rec of [...s.budgets, ...s.recurring]) {
    rec.categoryId = recordCategoryIdIn(s, rec, true);
    delete rec.category;
  }
  for (const entry of Object.values(s.months)) {
    for (const field of ["categoryExpenseBaseCents", "categoryTxCounts"]) {
      if (!entry[field]) continue;
      const rekeyed = {};
      for (const [key, v] of Object.entries(entry[field])) {
        const id = String(categoryKeyIdIn(s, key));
        rekeyed[id] = (rekeyed[id] || 0) + v;
      }
      entry[field] = rekeyed;
    }
  }
  if (!wasV3 && s.categoryMigrationDone === undefined)
    s.categoryMigrationDone = false;
  recomputeBalances(s);
  return s;
}

/* Refresh derived balanceCents on accounts from index aggregates. */
function recomputeBalances(s) {
  const balances = balancesFromIndex(s);
  for (const a of s.accounts) a.balanceCents = balances[a.id] ?? (a.openingBalanceCents || 0);
}

/* Recompute one month's aggregates in the index from its loaded cache. */
function refreshMonthAggregates(mk) {
  const cached = monthCache.get(mk);
  const prev = state.months[mk] || {};
  const txs = cached ? cached.transactions : [];
  // A repaired month awaiting refill holds an empty app-owned file while
  // the index aggregates still describe the real records. Never recompute
  // aggregates from that empty file (that would wipe balances/reports);
  // only clear the flag once the file again holds at least count records.
  const awaitingRefill = !!(prev.needsRefill || (cached && cached.needsRefill)) &&
    txs.length < (prev.count || 0);
  if (awaitingRefill) {
    state.months[mk] = {...prev,
      fileId: cached ? cached.fileId : (prev.fileId ?? null),
      fileName: monthFileName(mk), needsRefill: true};
  } else {
    state.months[mk] = {
      fileId: cached ? cached.fileId : (prev.fileId ?? null),
      fileName: monthFileName(mk),
      ...computeMonthAggregates(txs,
        state.accounts, state.baseCurrency, rateToBase,
        (t) => String(recordCategoryIdIn(state, t, true)))
    };
    if (cached) cached.needsRefill = false;
  }
  recomputeBalances(state);
}

function monthAggregate(mk) {
  return state.months[mk] || {count: 0, incomeBaseCents: 0, expenseBaseCents: 0,
    categoryExpenseBaseCents: {}, categoryTxCounts: {},
    accountDeltas: {}, accountTxCounts: {}, accountFlowBaseCents: {}};
}

/* Rate: base currency per 1 unit of `currency`. null if unknown. */
function rateToBase(currency) {
  if (currency === state.baseCurrency) return 1;
  const rows = state.exchangeRates
    .filter((r) => r.currency === currency &&
      (r.baseCurrency || state.baseCurrency) === state.baseCurrency)
    .sort((a, b) => String(b.asOfDate).localeCompare(String(a.asOfDate)));
  return rows.length ? rows[0].rate : null;
}
function toBaseCents(cents, currency) {
  const r = rateToBase(currency);
  return r === null ? null : Math.round(cents * r);
}
function missingRateCurrencies() {
  const used = new Set(state.accounts.map((a) => a.currency));
  return [...used].filter((c) => rateToBase(c) === null);
}

/* ---------------- persistence: demo / Drive ---------------- */

/* Demo keeps one localStorage blob in the old combined shape; in memory
   it uses the same index + month cache as Drive mode. */
function combinedData() {
  const transactions = [];
  for (const mk of Object.keys(state.months).sort()) {
    const cached = monthCache.get(mk);
    if (cached) transactions.push(...cached.transactions);
  }
  return {schemaVersion: 3, baseCurrency: state.baseCurrency,
    accounts: state.accounts,
    // Human-readable category name alongside the stable id.
    transactions: transactions.map((t) => ({...t,
      categoryId: recordCategoryIdIn(state, t, true),
      category: txCategoryName(t)})),
    exchangeRates: state.exchangeRates,
    budgets: state.budgets, recurring: state.recurring,
    categories: state.categories || [],
    nextCategoryId: state.nextCategoryId,
    nextTransactionId: state.nextTransactionId};
}
function saveDemo() {
  localStorage.setItem(LS_DATA, JSON.stringify(combinedData()));
  dirtyMonths.clear(); indexDirty = false;
  setStatus("Demo mode · saved in this browser " + new Date().toLocaleTimeString());
}

/* Restore a still-valid token saved before a refresh. */
function restoreToken() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(SS_TOKEN) || "null");
    if (saved && saved.token && Date.now() < saved.expiry - 60000) {
      accessToken = saved.token;
      tokenExpiry = saved.expiry;
      return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

/* Full-page redirect sign-in for webviews that block popups
   (e.g. inside the Muse app: popup_failed_to_open). */
function startRedirectAuth() {
  // Normalize to the registered redirect URI: directory form with a
  // trailing slash, never .../index.html (Google exact-matches this).
  let path = location.pathname.replace(/index\.html$/, "");
  if (!path.endsWith("/")) path += "/";
  if (window.MetBioLock) MetBioLock.markOAuthPending();
  const params = new URLSearchParams({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    redirect_uri: location.origin + path,
    response_type: "token",
    scope: "https://www.googleapis.com/auth/drive.file",
    include_granted_scopes: "true",
    state: "met-signin"
  });
  location.href = "https://accounts.google.com/o/oauth2/v2/auth?" + params;
}

/* Pick up the access token Google returns in the URL fragment. */
function handleRedirectToken() {
  if (!location.hash || location.hash.length < 2) return false;
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get("access_token");
  if (!token || params.get("state") !== "met-signin") return false;
  accessToken = token;
  tokenExpiry = Date.now() + (Number(params.get("expires_in")) || 3600) * 1000;
  try {
    sessionStorage.setItem(SS_TOKEN,
      JSON.stringify({token: accessToken, expiry: tokenExpiry}));
    localStorage.setItem(LS_SIGNED_IN, "1");
  } catch (e) { /* ignore */ }
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}

async function driveFetch(url, options = {}, retry = true) {
  if (!accessToken || Date.now() >= tokenExpiry - 60000) {
    // Token expired: full-page redirect re-auth (no popup).
    setStatus("Redirecting to Google sign-in…");
    startRedirectAuth();
    throw new Error("Sign-in expired, redirecting…");
  }
  const {timeoutMs = 45000, ...fetchOptions} = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {...(options.headers || {}),
        Authorization: "Bearer " + accessToken}
    });
  } catch (e) {
    if (e && e.name === "AbortError")
      throw new Error("Drive request timed out after " +
        Math.max(1, Math.round(timeoutMs / 1000)) + "s");
    throw e;
  } finally { clearTimeout(timer); }
  if (resp.status === 401 && retry) {
    accessToken = null; tokenExpiry = 0;
    try { sessionStorage.removeItem(SS_TOKEN); } catch (e) { /* ignore */ }
    setStatus("Redirecting to Google sign-in…");
    startRedirectAuth();
    throw new Error("Sign-in expired, redirecting…");
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error("Drive API " + resp.status + ": " + text.slice(0, 200));
  }
  return resp;
}

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";

async function findFileByName(name) {
  const q = encodeURIComponent(
    "name = '" + name.replace(/'/g, "\\'") + "' and trashed = false");
  const resp = await driveFetch(
    DRIVE_API + "/files?q=" + q +
    "&fields=files(id,name,modifiedTime,version,parents,appProperties)");
  const data = await resp.json();
  const files = data.files || [];
  // Prefer this app's file inside its folder, then any file tagged
  // with this appId, then the first match (legacy root layout).
  return files.find((f) => driveFolderId &&
      (f.parents || []).includes(driveFolderId)) ||
    files.find((f) => f.appProperties &&
      f.appProperties.appId === APP_ID) ||
    files[0] || null;
}

/* ---------------- Drive app folder ----------------
   One folder per app ("Money Expense Tracker") holds the index and
   every month file, tagged appProperties {appId} so sibling apps
   from the same template stay separate. drive.file only exposes
   files/folders this app created (or that were opened with it), so
   discovery searches by appProperties first, then by folder name,
   and creates the folder when neither is visible. The index stores
   driveFolderId; reads are by fileId, so location never affects
   loading — the folder is organisation + isolation only. */
const FOLDER_MIME = "application/vnd.google-apps.folder";
async function searchDriveFiles(query) {
  const resp = await driveFetch(DRIVE_API + "/files?q=" +
    encodeURIComponent(query) +
    "&fields=files(id,name,modifiedTime,version,parents,appProperties)",
    {timeoutMs: 12000});
  const data = await resp.json();
  return data.files || [];
}
async function ensureDriveFolder() {
  if (driveFolderId) return driveFolderId;
  if (state && state.driveFolderId) {
    try {
      const meta = await fetchMeta(state.driveFolderId, 12000);
      if (meta && meta.id) { driveFolderId = meta.id; return driveFolderId; }
    } catch (e) { /* stale id: fall through to search/create */ }
  }
  let folder = null;
  try {
    const tagged = await searchDriveFiles(
      "mimeType = '" + FOLDER_MIME + "' and trashed = false and " +
      "appProperties has { key='appId' and value='" + APP_ID + "' }");
    folder = tagged[0] || null;
    if (!folder) {
      const named = await searchDriveFiles(
        "mimeType = '" + FOLDER_MIME + "' and trashed = false and " +
        "name = '" + DRIVE_FOLDER_NAME.replace(/'/g, "\\'") + "'");
      folder = named[0] || null;
    }
  } catch (e) { /* search failed: try create below */ }
  if (!folder) {
    const resp = await driveFetch(DRIVE_API + "/files?fields=id,name", {
      method: "POST", timeoutMs: 12000,
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({name: DRIVE_FOLDER_NAME, mimeType: FOLDER_MIME,
        appProperties: {appId: APP_ID}})});
    folder = await resp.json();
  } else if (!folder.appProperties ||
      folder.appProperties.appId !== APP_ID) {
    // Adopt a same-named folder: tag it so future loads find it by id.
    try {
      await driveFetch(DRIVE_API + "/files/" + folder.id, {
        method: "PATCH", timeoutMs: 12000,
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({appProperties: {appId: APP_ID}})});
    } catch (e) { /* tagging is best-effort */ }
  }
  driveFolderId = folder.id;
  return driveFolderId;
}
/* Move one file into the app folder (idempotent: already there =
   skipped). Returns "moved" | "skipped" | "failed". */
async function moveFileToFolder(fileId) {
  const meta = await fetchMeta(fileId, 15000);
  const parents = meta.parents || [];
  if (parents.includes(driveFolderId)) return "skipped";
  const params = new URLSearchParams({
    addParents: driveFolderId,
    fields: "id,modifiedTime,version,parents"});
  if (parents.length) params.set("removeParents", parents.join(","));
  const resp = await driveFetch(
    DRIVE_API + "/files/" + fileId + "?" + params, {
      method: "PATCH", timeoutMs: 15000,
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({appProperties: {appId: APP_ID}})});
  const moved = await resp.json();
  // Moving bumps version; refresh cached baselines so our own move
  // is not later reported as an external change.
  if (fileId === driveFileId) driveMeta = moved;
  for (const cached of monthCache.values())
    if (cached.fileId === fileId) cached.meta = moved;
  return "moved";
}
/* One-time move of index + month files from Drive root into the app
   folder, in batches with progress. Resumable: files already in the
   folder are skipped, cancel/interruption resumes next load, and
   inaccessible (needsRefill) files are skipped gracefully — repair
   recreates those inside the folder. Reads by fileId work at every
   intermediate state. */
async function runFolderMigration() {
  if (mode !== "drive" || !state || state.folderMigrationDone) return;
  try { await ensureDriveFolder(); }
  catch (e) {
    setStatus("Drive folder unavailable (" + e.message +
      ") — files stay where they are; will retry next open.");
    return;
  }
  state.driveFolderId = driveFolderId;
  const targets = [];
  if (driveFileId) targets.push(driveFileId);
  for (const mk of Object.keys(state.months || {}).sort()) {
    const entry = state.months[mk];
    if (entry && entry.fileId && entry.fileId !== driveFileId)
      targets.push(entry.fileId);
  }
  const overlay = catProgressOverlay(
    "Moving files into Drive folder \u201c" + DRIVE_FOLDER_NAME + "\u201d\u2026",
    "file(s)");
  let done = 0, failed = 0, indexFailed = false;
  try {
    for (let i = 0; i < targets.length; i += 8) {
      if (catRewriteCancel) {
        indexDirty = true;
        try { await saveToDrive(); } catch (e) { /* resume next load */ }
        setStatus("Folder move paused at " + done + "/" + targets.length +
          " files \u2014 it resumes next time you open the app.");
        return;
      }
      for (const fileId of targets.slice(i, i + 8)) {
        try { await moveFileToFolder(fileId); }
        catch (e) {
          failed++;
          if (fileId === driveFileId) indexFailed = true;
        }
        done++;
      }
      overlay.update(done, targets.length, "Moved");
    }
  } finally { overlay.close(); }
  if (indexFailed) {
    indexDirty = true;
    try { await saveToDrive(); } catch (e) { /* resume next load */ }
    setStatus("Folder move could not move the index \u2014 " +
      "it will retry next time you open the app.");
    return;
  }
  state.folderMigrationDone = true;
  if (failed) state.folderMigrationSkipped = failed;
  indexDirty = true;
  try { await saveToDrive(); } catch (e) { /* retried on next save */ }
  setStatus("Drive files are in folder \u201c" + DRIVE_FOLDER_NAME + "\u201d" +
    (failed ? " (" + failed + " inaccessible file(s) skipped; " +
      "Repair recreates those in the folder)" : "") + ".");
  renderAll();
}
const findDataFile = () => findFileByName(DATA_FILE_NAME);

async function downloadJsonFile(fileId) {
  const resp = await driveFetch(DRIVE_API + "/files/" + fileId + "?alt=media");
  return resp.json();
}

async function createDriveFile(name, content) {
  if (!driveFolderId) {
    try { await ensureDriveFolder(); } catch (e) { /* root fallback */ }
  }
  const boundary = "met-" + Math.random().toString(36).slice(2);
  const body =
    "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
    JSON.stringify({name, mimeType: "application/json",
      ...(driveFolderId ? {parents: [driveFolderId]} : {}),
      appProperties: {appId: APP_ID}}) +
    "\r\n--" + boundary + "\r\nContent-Type: application/json\r\n\r\n" +
    JSON.stringify(content, null, 2) +
    "\r\n--" + boundary + "--";
  const resp = await driveFetch(
    DRIVE_UPLOAD + "/files?uploadType=multipart&fields=id,modifiedTime,version",
    {method: "POST",
     headers: {"Content-Type": "multipart/related; boundary=" + boundary},
     body});
  return completeMeta(await resp.json());
}

async function updateDriveFile(fileId, content) {
  const resp = await driveFetch(
    DRIVE_UPLOAD + "/files/" + fileId +
      "?uploadType=media&fields=id,modifiedTime,version",
    {method: "PATCH",
     headers: {"Content-Type": "application/json"},
     body: JSON.stringify(content, null, 2)});
  return completeMeta(await resp.json());
}
/* Upload responses do not always carry version/modifiedTime; without
   them the next save's conflict check compares against undefined and
   reports our own save as an external change. Fetch the real meta. */
async function completeMeta(meta) {
  if (meta && meta.id && (meta.version == null || !meta.modifiedTime)) {
    try { return await fetchMeta(meta.id); } catch (e) { /* keep partial */ }
  }
  return meta;
}

async function fetchMeta(fileId, timeoutMs) {
  const resp = await driveFetch(
    DRIVE_API + "/files/" + fileId +
      "?fields=id,modifiedTime,version,parents,appProperties",
    timeoutMs ? {timeoutMs} : {});
  return resp.json();
}

/* save-merge:start (pure helpers, unit-tested under node) */
/* Version is authoritative when both sides have it; modifiedTime
   precision/format can differ between upload and metadata responses,
   so never OR the two (that flagged our own saves as conflicts). */
const metaChanged = (meta, known) => {
  if (!known || !meta) return false;
  if (meta.version != null && known.version != null)
    return String(meta.version) !== String(known.version);
  if (meta.modifiedTime && known.modifiedTime)
    return meta.modifiedTime !== known.modifiedTime;
  return false;
};
const stripOrderType = (index) => {
  const c = JSON.parse(JSON.stringify(index || {}));
  for (const a of c.accounts || []) {
    delete a.sortOrder; delete a.type; delete a.balanceCents;
  }
  return c;
};
/* Can local changes be reapplied on top of a newer remote index?
   Yes when local index edits are only account order/type plus the
   aggregates of locally-dirty months (tx edits), and the remote did
   not touch those same months. Anything else is a real conflict. */
function canMergeIndex(base, local, remote, dirtyMonthKeys) {
  if (!base || !local || !remote) return false;
  const clean = (idx) => {
    const c = stripOrderType(idx);
    for (const mk of dirtyMonthKeys) delete (c.months || {})[mk];
    delete c.nextTransactionId; delete c.categories;
    delete c.nextCategoryId; delete c.categoryMigrationDone;
    delete c.driveFolderId; delete c.folderMigrationDone;
    return JSON.stringify(c);
  };
  if (clean(local) !== clean(base)) return false;
  for (const mk of dirtyMonthKeys) {
    if (JSON.stringify((remote.months || {})[mk] || null) !==
        JSON.stringify((base.months || {})[mk] || null)) return false;
  }
  return true;
}
function applyLocalOrderType(remote, local) {
  const byId = new Map((local.accounts || []).map((a) => [a.id, a]));
  for (const a of remote.accounts || []) {
    const l = byId.get(a.id);
    if (l) { a.sortOrder = l.sortOrder; a.type = l.type; }
  }
  return remote;
}
/* save-merge:end */

/* Load one month's transactions on demand (cached). A month with no
   index entry / no file yet loads as empty and its file is only created
   lazily on first save. Demo mode: every month is already in cache. */
function loadMonth(mk) {
  if (monthCache.has(mk)) return Promise.resolve(monthCache.get(mk));
  if (monthLoading.has(mk)) return monthLoading.get(mk);
  const promise = (async () => {
    const entry = state.months[mk];
    if (mode === "demo" || !entry || !entry.fileId) {
      const empty = {transactions: [], fileId: entry ? entry.fileId : null, meta: null};
      monthCache.set(mk, empty);
      return empty;
    }
    setStatus("Loading " + mk + "…");
    const [raw, meta] = await Promise.all([
      downloadJsonFile(entry.fileId), fetchMeta(entry.fileId)]);
    const cached = {transactions: (raw && raw.transactions) || [],
      syncedJson: JSON.stringify((raw && raw.transactions) || []),
      fileId: entry.fileId, meta,
      needsRefill: !!(raw && raw.needsRefill) || !!entry.needsRefill};
    monthCache.set(mk, cached);
    setStatus("Loaded " + mk + " " + new Date().toLocaleTimeString());
    return cached;
  })();
  monthLoading.set(mk, promise);
  promise.catch(() => {}).finally(() => monthLoading.delete(mk));
  return promise;
}
const ensureMonths = (mks) => Promise.all([...new Set(mks)].map(loadMonth));

/* Repair month file access: month files
   created outside this app return 404 under drive.file. For each such
   month, create a NEW app-owned file (same name, empty, needsRefill
   marker), point the index at it, and keep every aggregate/count
   unchanged. Muse then refills the transactions into the new files
   (editing app-created files preserves app access). Accessible months
   are untouched. Serialized with saves via saveChain (declared below;
   repair only runs from user clicks, after declarations are evaluated). */
async function repairMonthFilesAccess() {
  if (mode === "demo") { alert("Demo mode has no Drive files to repair."); return; }
  if (!state || !driveFileId) { alert("Sign in first."); return; }
  const monthKeys = Object.keys(state.months || {}).sort();
  if (!monthKeys.length) { alert("No month files in the index yet."); return; }
  if (!confirm(
      "Repair month file access?\n\n" +
      "The app will check every month file in the index. For any it " +
      "cannot access (created outside the app), it creates a new empty " +
      "app-owned file and points the index at it. Your balances, " +
      "totals and counts in the index are kept unchanged; afterwards " +
      "tell Muse \"refill\" and Muse will write the transactions " +
      "into the new files. Accessible months are not touched.")) return;
  const run = saveChain.then(() => doRepairMonthFilesAccess(monthKeys));
  saveChain = run.catch(() => {});
  return run;
}
async function doRepairMonthFilesAccess(monthKeys) {
  // Flush pending edits first so the index we rewrite is current.
  if (dirtyMonths.size || indexDirty) {
    clearTimeout(pendingSave);
    if (!(await doSaveToDrive())) {
      alert("Repair stopped: unsaved changes conflict with Drive. " +
        "Reload first, then repair.");
      return;
    }
  }
  setStatus("Checking month file access…");
  const probe = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let probed = 0;
  for (const mk of monthKeys) {
    const entry = state.months[mk];
    if (!entry || !entry.fileId) { probe[mk] = "missing"; continue; }
    if (monthCache.has(mk) && monthCache.get(mk).fileId === entry.fileId) {
      probe[mk] = "ok"; continue;
    }
    // Retry transient errors (e.g. Drive rate limits after probing
    // hundreds of files) with backoff; only a real 404 means repair.
    probe[mk] = "error";
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await fetchMeta(entry.fileId); probe[mk] = "ok"; break; }
      catch (e) {
        if (/Drive API 404/.test(e.message)) { probe[mk] = "missing"; break; }
        if (attempt < 4) await sleep(1000 * 2 ** attempt);
      }
    }
    if (++probed % 50 === 0) {
      setStatus("Checking month file access… " + probed + "/" +
        monthKeys.length);
      await sleep(500);
    }
  }
  const plan = planMonthRepair(state.months, probe);
  if (!plan.repair.length) {
    const msg = plan.unknown.length
      ? "No inaccessible (404) month files found, but " +
        plan.unknown.join(", ") + " could not be checked (other error). " +
        "Nothing was changed."
      : "All " + plan.ok.length + " month file(s) are already accessible. " +
        "Nothing to repair.";
    setStatus(msg); alert(msg); return;
  }
  // Conflict check on the index before creating anything.
  const meta = await fetchMeta(driveFileId);
  if (metaChanged(meta, driveMeta)) {
    showConflict(meta);
    alert("Repair stopped: the index changed elsewhere. Reload, then repair.");
    return;
  }
  const repaired = [];
  for (const mk of plan.repair) {
    const created = await createDriveFile(monthFileName(mk),
      {schemaVersion: 3, month: mk, transactions: [], needsRefill: true});
    const entry = state.months[mk] || {fileName: monthFileName(mk),
      ...emptyMonthAggregates()};
    // Keep aggregates/counts exactly as they are; only repoint the file.
    state.months[mk] = {...entry, fileId: created.id,
      fileName: monthFileName(mk), needsRefill: true};
    monthCache.set(mk, {transactions: [], fileId: created.id,
      meta: created, needsRefill: true});
    monthLoading.delete(mk);
    repaired.push(mk);
  }
  recomputeBalances(state);
  { const snap = JSON.stringify(state);
    driveMeta = await updateDriveFile(driveFileId, state);
    lastSyncedIndexJson = snap; }
  indexDirty = false;
  hideConflict();
  renderAll();
  const msg = "Repaired " + repaired.length + " month file(s): " +
    repaired.join(", ") + ". Balances/totals are unchanged. " +
    "Now tell Muse \"refill\" so Muse writes the transactions " +
    "into these new app-owned files." +
    (plan.unknown.length
      ? " Could not check: " + plan.unknown.join(", ") + "." : "");
  setStatus("Repaired month files: " + repaired.join(", "));
  alert(msg);
}

/* Best-effort on load: make sure app-owned month files exist for the
   current and next month (zero aggregates if new), so Muse can insert
   into them later without repair. Never blocks or breaks load. */
function ensureCurrentAndNextMonthFiles() {
  if (mode !== "drive" || !state || !driveFileId) return;
  const run = saveChain.then(async () => {
    const wanted = [monthKeyOf(todayISO())];
    wanted.push(nextMonthKey(wanted[0]));
    const missing = wanted.filter((mk) => {
      const entry = state.months[mk];
      return !entry || !entry.fileId;
    });
    if (!missing.length) return;
    const meta = await fetchMeta(driveFileId);
    if (metaChanged(meta, driveMeta)) return; // someone else is writing; skip
    let changed = false;
    for (const mk of missing) {
      const entry = state.months[mk];
      if (entry && (entry.count || 0) > 0) continue; // repair territory, not ours
      const created = await createDriveFile(monthFileName(mk),
        {schemaVersion: 3, month: mk, transactions: []});
      state.months[mk] = {...(entry || emptyMonthAggregates()),
        fileId: created.id, fileName: monthFileName(mk)};
      if (!monthCache.has(mk) || !monthCache.get(mk).transactions.length) {
        monthCache.set(mk, {transactions: [], fileId: created.id, meta: created});
      }
      changed = true;
    }
    if (changed) {
      recomputeBalances(state);
      { const snap = JSON.stringify(state);
    driveMeta = await updateDriveFile(driveFileId, state);
    lastSyncedIndexJson = snap; }
      renderAll();
    }
  });
  saveChain = run.catch(() => {});
  run.catch((e) => setStatus("Loaded (month pre-create skipped: " +
    e.message + ")"));
}

/* Save dirty month files, then the index. Before writing anything,
   re-check modifiedTime/version of the index and every dirty month
   file; if someone else (e.g. Muse inserting a transaction) changed
   one, show the conflict banner and write nothing. */
let saveChain = Promise.resolve();
function saveToDrive(force = false) {
  const run = saveChain.then(() => doSaveToDrive(force));
  saveChain = run.catch(() => {});
  return run;
}
/* Check for genuine external changes. A meta bump whose content is
   exactly what we loaded/last saved is our own save (or a no-op Drive
   version bump): adopt the new baseline and proceed. A real external
   index change is merged when local edits are reorder/type or tx
   edits in months the remote did not touch. Only overlapping edits
   show the conflict banner. Returns false on real conflict. */
async function checkSaveConflicts(monthsToSave) {
  for (const mk of monthsToSave) {
    const cached = monthCache.get(mk);
    if (!cached || !cached.fileId || !cached.meta) continue;
    const meta = await fetchMeta(cached.fileId);
    if (!metaChanged(meta, cached.meta)) continue;
    const raw = await downloadJsonFile(cached.fileId);
    const remoteJson = JSON.stringify((raw && raw.transactions) || []);
    if (remoteJson === (cached.syncedJson ?? JSON.stringify(cached.transactions))) {
      cached.meta = meta; continue;
    }
    showConflict(meta);
    setStatus("\u26a0 Drive file changed elsewhere \u2014 not saved yet");
    return false;
  }
  if (indexDirty || monthsToSave.length) {
    const meta = await fetchMeta(driveFileId);
    if (metaChanged(meta, driveMeta)) {
      const remote = normalizeIndex(await downloadJsonFile(driveFileId));
      const remoteJson = JSON.stringify(remote);
      if (remoteJson === lastSyncedIndexJson) {
        driveMeta = meta; // our own save / no-op bump
      } else {
        const base = lastSyncedIndexJson
          ? JSON.parse(lastSyncedIndexJson) : null;
        if (!canMergeIndex(base, state, remote, monthsToSave)) {
          showConflict(meta);
          setStatus("\u26a0 Drive file changed elsewhere \u2014 not saved yet");
          return false;
        }
        // Merge: adopt remote, reapply local order/type, keep local
        // dirty-month transactions (aggregates refreshed by caller).
        const localCategories = state.categories;
        const localNextId = state.nextTransactionId;
        const localNextCatId = state.nextCategoryId;
        state = applyLocalOrderType(remote, state);
        for (const c of localCategories || []) {
          if (!state.categories.some((x) => x.id === c.id ||
              x.name.toLowerCase() === c.name.toLowerCase()))
            state.categories.push(c);
        }
        state.nextCategoryId = Math.max(state.nextCategoryId || 1,
          localNextCatId || 1);
        state.nextTransactionId = Math.max(state.nextTransactionId || 1,
          localNextId || 1);
        if (state.categoryMigrationDone)
          pruneUnusedBuiltinCategoriesIn(state, CATEGORIES);
        driveMeta = meta;
        lastSyncedIndexJson = remoteJson;
        renderAll();
      }
    }
  }
  return true;
}

async function doSaveToDrive(force = false) {
  if (!driveFileId) throw new Error("No Drive file yet \u2014 sign in first.");
  if (!force && !indexDirty && !dirtyMonths.size) return true;
  setStatus("Saving\u2026");
  // Serialized by saveChain; loop so changes made during a save are
  // coalesced into a follow-up pass saving the latest state.
  for (let pass = 0; pass < 10; pass++) {
    const genAtStart = changeGen;
    const monthsToSave = [...dirtyMonths];
    if (!force && !(await checkSaveConflicts(monthsToSave))) return false;
    for (const mk of monthsToSave) {
      const cached = monthCache.get(mk);
      if (!cached) continue;
      refreshMonthAggregates(mk);
      const txSnap = JSON.stringify(cached.transactions);
      const content = {schemaVersion: 3, month: mk,
        transactions: cached.transactions,
        ...(cached.needsRefill ? {needsRefill: true} : {})};
      if (cached.fileId) {
        cached.meta = await updateDriveFile(cached.fileId, content);
      } else if (cached.transactions.length) {
        const created = await createDriveFile(monthFileName(mk), content);
        cached.fileId = created.id;
        cached.meta = created;
      }
      cached.syncedJson = txSnap;
      refreshMonthAggregates(mk);
    }
    recomputeBalances(state);
    const snap = JSON.stringify(state);
    driveMeta = await updateDriveFile(driveFileId, state);
    lastSyncedIndexJson = snap;
    if (changeGen === genAtStart) {
      for (const mk of monthsToSave) dirtyMonths.delete(mk);
      indexDirty = false;
      break;
    }
  }
  hideConflict();
  setStatus("Saved to Drive " + new Date().toLocaleTimeString());
  return true;
}

function showConflict(meta) {
  $("#conflict-text").textContent =
    "A Drive data file changed since you loaded it (modified " +
    new Date(meta.modifiedTime).toLocaleString() +
    "). Reload to see the newer records, or overwrite with your copy.";
  $("#conflict-banner").hidden = false;
}
function hideConflict() { $("#conflict-banner").hidden = true; }

/* Persist after every mutation. `months` = month keys whose transaction
   files changed; the index (accounts/settings/aggregates) is saved too.
   Debounced for Drive; dirty flags accumulate across rapid edits. */
function persist(months = []) {
  changeGen++;
  for (const mk of months) {
    dirtyMonths.add(mk);
    refreshMonthAggregates(mk);
  }
  indexDirty = true;
  recomputeBalances(state);
  renderAll();
  if (mode === "demo") { saveDemo(); return; }
  setStatus("Saving…");
  clearTimeout(pendingSave);
  pendingSave = setTimeout(() => {
    saveToDrive().catch((e) => setStatus("Save failed: " + e.message));
  }, 600);
}

async function loadFromDrive() {
  window.__metBooted = true;
  setStatus("Loading from Drive…");
  monthCache = new Map();
  monthLoading = new Map();
  dirtyMonths = new Set();
  indexDirty = false;
  setStatus("Loading from Drive: finding index…");
  const file = await findDataFile();
  if (!file) {
    setStatus("First sign-in: creating " + DATA_FILE_NAME + " in Drive…");
    state = normalizeIndex(splitCombinedData(EMPTY_DATA).index);
    try { await ensureDriveFolder(); } catch (e) { /* root fallback */ }
    state.driveFolderId = driveFolderId;
    state.folderMigrationDone = true;
    const created = await createDriveFile(DATA_FILE_NAME, state);
    driveFileId = created.id;
    driveMeta = created;
  } else {
    driveFileId = file.id;
    driveMeta = file;
    setStatus("Loading from Drive: downloading index…");
    const raw = await downloadJsonFile(file.id);
    if (isMonthlyIndex(raw)) {
      state = normalizeIndex(raw);
    } else {
      // Migration: old single-file shape -> monthly files + index.
      // Month files are written first, then the index replaces the old
      // file, so a failure midway leaves the original data intact and
      // migration simply retries on next sign-in.
      setStatus("Migrating data to one file per month…");
      const {index, monthsTx} = splitCombinedData(raw);
      state = normalizeIndex(index);
      for (const [mk, txs] of Object.entries(monthsTx)) {
        if (!txs.length) continue;
        const content = {schemaVersion: 3, month: mk, transactions: txs};
        const existing = await findFileByName(monthFileName(mk));
        let meta;
        if (existing) {
          meta = await updateDriveFile(existing.id, content);
          state.months[mk].fileId = existing.id;
        } else {
          meta = await createDriveFile(monthFileName(mk), content);
          state.months[mk].fileId = meta.id;
        }
        monthCache.set(mk, {transactions: txs,
          fileId: state.months[mk].fileId, meta});
      }
      recomputeBalances(state);
      { const snap = JSON.stringify(state);
    driveMeta = await updateDriveFile(driveFileId, state);
    lastSyncedIndexJson = snap; }
      setStatus("Migration done: " + Object.keys(monthsTx).length +
        " month file(s)");
    }
  }
  localStorage.setItem(LS_FILE_ID, driveFileId);
  lastSyncedIndexJson = JSON.stringify(state);
  hideConflict();
  // Startup loads only the index + current month.
  txMonth = monthKeyOf(todayISO());
  setStatus("Loading from Drive: current month…");
  try { await loadMonth(txMonth); } catch (e) { /* error shown in tab */ }
  setStatus("Loaded from Drive " + new Date().toLocaleTimeString());
  showApp();
  if (!state.categoryMigrationDone) {
    setStatus("Updating categories to IDs…");
    try { await runCategoryMigration(); }
    catch (e) {
      setStatus("Category update paused (" + e.message +
        ") — it resumes next time you open the app.");
    }
  }
  // Remove built-in starter categories seeded by older builds that
  // the source data never used (e.g. "Card payment"); used ones stay.
  if (state.categoryMigrationDone &&
      pruneUnusedBuiltinCategoriesIn(state, CATEGORIES)) {
    indexDirty = true;
    renderAll();
    try { await saveToDrive(); } catch (e) { /* retried on next save */ }
  }
  try { await runFolderMigration(); }
  catch (e) {
    // Folder organisation must never block the app: data is already
    // loaded and usable from root; retry the move next open.
    setStatus("Drive folder move paused (" + e.message +
      ") — data loaded normally; it retries next open.");
    renderAll();
  }
  ensureCurrentAndNextMonthFiles();
}

/* ---------------- rendering ---------------- */

const monthKey = monthKeyOf;
function txBaseCents(t) {
  return txBaseCentsPure(t,
    Object.fromEntries(state.accounts.map((a) => [a.id, a])),
    state.baseCurrency, rateToBase);
}
const loadedTx = (mk) => {
  const cached = monthCache.get(mk);
  return cached ? cached.transactions : null;
};

/* ---------------- v2 UI (rendering only) ----------------
   Fork of app.js with a redesigned presentation layer. Data, auth,
   import and Drive logic are unchanged; everything below only builds
   markup / wires navigation on top of the existing renderers. */

/* Pastel icon chips: glyph by keyword in the category/account label,
   falling back to kind/type, then to the label's first letter. The
   palette pair is chosen deterministically from a hash of the label
   so a category always keeps its colour. */
const V2_CHIP_PALETTE = [
  ["#e0e7ff", "#4f46e5"], // indigo
  ["#ccfbf1", "#0f766e"], // teal
  ["#ffedd5", "#c2410c"], // orange
  ["#ffe4e6", "#e11d48"], // coral
  ["#f3e8ff", "#9333ea"], // purple
  ["#dcfce7", "#15803d"], // green
  ["#fce7f3", "#db2777"]  // pink
];
const V2_GLYPH_RULES = [
  [/coffee|cafe|café|espresso/, "☕"],
  [/invest|stock|securities|dividend|mutual fund|etf/, "📈"],
  [/grocer|supermarket/, "🛒"],
  [/food|lunch|dinner|breakfast|restaurant|dining|meal|drink|bakery|snack/, "🍽"],
  [/transport|bus|mtr|taxi|train|fuel|petrol|parking|octopus|ferry/, "🚌"],
  [/housing|rent|mortgage|home/, "🏠"],
  [/utilit|electric|water|gas bill|phone|internet|broadband|bill/, "💡"],
  [/shopping|cloth|retail|store|mall/, "🛍"],
  [/entertainment|movie|cinema|music|game|netflix|subscription|concert/, "🎬"],
  [/salary|income|payroll|bonus|interest/, "💰"],
  [/transfer|card payment/, "⇄"],
  [/medical|health|doctor|dental|hospital|pharmacy|clinic/, "🏥"],
  [/insurance/, "🛡"],
  [/travel|flight|hotel|trip|holiday|vacation|airline/, "✈"],
  [/education|school|tuition|course|book/, "🎓"],
  [/family|kids|child|children/, "👨‍👩‍👧"],
  [/cash|wallet/, "💵"],
  [/bank|savings|checking|deposit/, "🏦"],
  [/credit|card|visa|mastercard|amex/, "💳"]
];
const V2_KIND_GLYPHS = {income: "💰", transfer: "⇄", adjustment: "⚖",
  cash: "💵", bank: "🏦", credit: "💳"};
function v2IconChip(label, kindOrType) {
  const text = String(label ?? "");
  const lower = text.toLowerCase();
  let glyph = null;
  /* Account type is authoritative: a bank account named "Credit Union"
     is still a bank (🏦), a credit account named "Citibank.M" is
     still a card (💳). Name keywords only apply to categories. */
  if (kindOrType === "cash" || kindOrType === "bank" ||
      kindOrType === "credit")
    glyph = V2_KIND_GLYPHS[kindOrType];
  if (!glyph) {
    for (const [re, g] of V2_GLYPH_RULES) {
      if (re.test(lower)) { glyph = g; break; }
    }
  }
  if (!glyph) glyph = V2_KIND_GLYPHS[kindOrType] || null;
  if (!glyph) {
    const first = text.split(":")[0].trim().charAt(0);
    glyph = first ? first.toUpperCase() : "•";
  }
  let hash = 0;
  for (let i = 0; i < lower.length; i++)
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  const [bg, fg] = V2_CHIP_PALETTE[hash % V2_CHIP_PALETTE.length];
  return `<span class="v2-icon-chip" aria-hidden="true"
    style="--chip-bg:${bg};--chip-fg:${fg}">${esc(glyph)}</span>`;
}

const v2SignedFmt = (cents) =>
  (cents >= 0 ? "+" : "−") + fmt(Math.abs(cents));
/* " (+1.2%)" suffix for a change measured against a begin balance;
   omitted when the begin balance is zero (not computable). */
const v2PctSuffix = (changeCents, beginCents) => {
  if (!beginCents) return "";
  const pct = changeCents / Math.abs(beginCents) * 100;
  return " (" + (pct >= 0 ? "+" : "−") + Math.abs(pct).toFixed(1) + "%)";
};

function v2HeroHtml(label, valueCents, pillText, pillPos, subpills, sub) {
  return `<div class="v2-hero">
    <div class="v2-hero-label">${esc(label)}</div>
    <div class="v2-hero-value${valueCents < 0 ? " neg" : ""}">${fmt(valueCents)}</div>
    <div><span class="v2-hero-pill${pillPos ? " pos" : " neg"}">${esc(pillText)}</span></div>
    <div class="v2-hero-subpills">${subpills.map(([k, v]) =>
      `<span class="v2-hero-subpill">${esc(k)} ${esc(v)}</span>`).join("")}</div>
    ${sub ? `<div class="sub" style="opacity:.85;margin-top:.6rem;
      font-size:.85rem">${esc(sub)}</div>` : ""}
  </div>`;
}

/* Monthly-spending donut from the month aggregate's
   categoryExpenseBaseCents, rolled up to parent categories
   ("Food:Lunch" -> "Food"), top 5 plus Other. */
const V2_DONUT_COLORS = ["#4f46e5", "#14b8a6", "#f59e0b", "#f43f5e",
  "#a855f7", "#94a3b8"];
function v2DonutCardHtml(agg, mk) {
  const parents = {};
  for (const [key, v] of Object.entries(agg.categoryExpenseBaseCents || {})) {
    if (!(v > 0)) continue;
    const parent = categoryKeyName(key).split(":")[0];
    parents[parent] = (parents[parent] || 0) + v;
  }
  const sorted = Object.entries(parents).sort((a, b) => b[1] - a[1]);
  const total = sorted.reduce((sum, [, v]) => sum + v, 0);
  const head = `<div class="v2-card-head"><span>Monthly Spending</span>
    <span class="meta">${esc(formatMonthLabel(mk))}</span></div>`;
  if (!total) {
    return `<div class="v2-card">${head}
      <p class="empty">No spending recorded in ${esc(formatMonthLabel(mk))} yet.</p>
    </div>`;
  }
  const slices = sorted.slice(0, 5);
  const other = sorted.slice(5).reduce((sum, [, v]) => sum + v, 0);
  if (other > 0) slices.push(["Other", other]);
  const R = 48, C = 2 * Math.PI * R;
  let offset = 0;
  const segments = slices.map(([, v], i) => {
    const frac = v / total;
    const len = Math.max(0, frac * C - (slices.length > 1 ? 2 : 0));
    const seg = `<circle cx="60" cy="60" r="${R}" fill="none"
      stroke="${V2_DONUT_COLORS[i]}" stroke-width="18"
      stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}"
      stroke-dashoffset="${(-offset).toFixed(2)}"
      transform="rotate(-90 60 60)"/>`;
    offset += frac * C;
    return seg;
  }).join("");
  const legend = slices.map(([name, v], i) => {
    const pct = v / total * 100;
    return `<span class="v2-legend-pill"><span class="v2-dot"
      style="background:${V2_DONUT_COLORS[i]}"></span>${esc(name)}
      <span class="v2-legend-amount">${fmt(v)} ·
      ${pct < 1 ? "&lt;1" : Math.round(pct)}%</span></span>`;
  }).join("");
  return `<div class="v2-card">${head}
    <div class="v2-donut-wrap">
      <svg class="v2-donut" viewBox="0 0 120 120" role="img"
        aria-label="Spending by category, total ${esc(fmt(total))}">
        <circle cx="60" cy="60" r="${R}" fill="none"
          stroke="rgba(148,163,184,.25)" stroke-width="18"/>
        ${segments}
        <text x="60" y="59" class="v2-donut-center-value"
          style="font-size:${fmt(total).length > 13 ? 10.5
            : fmt(total).length > 10 ? 12 : 14}px">${esc(fmt(total))}</text>
        <text x="60" y="76" class="v2-donut-center-label"
          style="font-size:10px">spent</text>
      </svg>
      <div class="v2-legend">${legend}</div>
    </div>
  </div>`;
}

/* Transactions-tab kind chips: All / Income / Expenses. Transfers and
   adjustments appear only under All. */
let v2KindFilter = "all";
/* Guard so the Overview recent list triggers at most one loadMonth
   (and one re-render) per month, even if that load fails. */
let v2RecentLoadAttemptedFor = null;

/* Bottom-nav navigation reuses the existing tab switching by
   simulating a click on the matching #tabs button, so protected
   reset, category-bar visibility and per-tab renders all fire. */
function v2NavTo(tab) {
  const btn = document.querySelector('#tabs [data-tab="' + tab + '"]');
  if (btn) btn.click();
}
function v2SyncBottomNav(tab) {
  document.querySelectorAll(".v2-bottom-nav [data-v2-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.v2Tab === tab));
  const moreBtn = document.querySelector(".v2-bottom-nav [data-v2-more]");
  if (moreBtn) moreBtn.classList.toggle("active",
    ["reports", "cashflow", "forecast", "settings"].includes(tab));
}
function v2CloseMore() {
  document.querySelectorAll(".v2-more-backdrop, .v2-more-sheet")
    .forEach((el) => { el.hidden = true; });
}
function v2ToggleMore() {
  const sheet = document.querySelector(".v2-more-sheet");
  const open = sheet && sheet.hidden;
  document.querySelectorAll(".v2-more-backdrop, .v2-more-sheet")
    .forEach((el) => { el.hidden = !open; });
}
/* Stroke SVG icons (currentColor) matching the header icons —
   used by the bottom nav and Overview quick actions instead of
   emoji/glyphs. Category icon chips keep their pastel emoji. */
const v2SvgIcon = (inner) => `<svg viewBox="0 0 24 24" fill="none"
  stroke="currentColor" stroke-width="1.9" stroke-linecap="round"
  stroke-linejoin="round" aria-hidden="true" focusable="false">${inner}</svg>`;
const V2_ICONS = {
  home: v2SvgIcon('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>'),
  swap: v2SvgIcon('<polyline points="17 3 21 7 17 11"/><line x1="21" y1="7" x2="9" y2="7"/><polyline points="7 21 3 17 7 13"/><line x1="3" y1="17" x2="15" y2="17"/>'),
  bank: v2SvgIcon('<line x1="3" y1="21" x2="21" y2="21"/><path d="M4 21v-8M9.3 21v-8M14.7 21v-8M20 21v-8"/><path d="M2.5 10 12 3.5 21.5 10z"/>'),
  dots: v2SvgIcon('<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>'),
  plus: v2SvgIcon('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'),
  chart: v2SvgIcon('<polyline points="3 17 9 11 13 15 21 7"/><polyline points="15 7 21 7 21 13"/>'),
};
/* Injected once, from showApp, so it never appears on the sign-in
   screen. Clicks are handled by the document click delegation. */
function v2InjectBottomNav() {
  if (document.querySelector(".v2-bottom-nav")) return;
  const nav = document.createElement("nav");
  nav.className = "v2-bottom-nav";
  nav.setAttribute("aria-label", "Primary");
  nav.innerHTML = `
    <button class="v2-nav-btn" type="button" data-v2-tab="overview">
      <span class="v2-nav-icon">${V2_ICONS.home}</span><span>Overview</span></button>
    <button class="v2-nav-btn" type="button" data-v2-tab="transactions">
      <span class="v2-nav-icon">${V2_ICONS.swap}</span><span>Transactions</span></button>
    <button class="v2-nav-add" type="button" data-v2-add
      aria-label="Add transaction">+</button>
    <button class="v2-nav-btn" type="button" data-v2-tab="accounts">
      <span class="v2-nav-icon">${V2_ICONS.bank}</span><span>Accounts</span></button>
    <button class="v2-nav-btn" type="button" data-v2-more
      aria-label="More sections">
      <span class="v2-nav-icon">${V2_ICONS.dots}</span><span>More</span></button>`;
  document.body.appendChild(nav);
  const backdrop = document.createElement("div");
  backdrop.className = "v2-more-backdrop";
  backdrop.hidden = true;
  document.body.appendChild(backdrop);
  const sheet = document.createElement("div");
  sheet.className = "v2-more-sheet";
  sheet.hidden = true;
  sheet.innerHTML = [["reports", "Reports"], ["cashflow", "Cash Flow"],
    ["forecast", "Forecast"], ["settings", "Settings"]]
    .map(([tab, label]) => `<button class="v2-more-item" type="button"
      data-v2-tab="${tab}">${label}</button>`).join("");
  document.body.appendChild(sheet);
}

/* UI version switch: in v2 the buttons (index.html) read
   "Old version" and switch back via localStorage + ?ui=old. */
function v2WireUiSwitch() {
  for (const id of ["#ui-switch-btn", "#ui-switch-settings-btn"]) {
    const btn = $(id);
    if (!btn || btn.dataset.v2Wired) continue;
    btn.dataset.v2Wired = "1";
    btn.textContent = "Old version";
    btn.onclick = () => {
      try { localStorage.setItem("met-ui", "old"); } catch (e) { /* ignore */ }
      const url = new URL(location.href);
      url.searchParams.set("ui", "old");
      url.hash = ""; // never carry an OAuth token fragment into a reload
      location.href = url.toString();
    };
  }
}

/* Overview account groups: Bank, Credit, Cash; alphabetical within a
   group. Names starting with Z are archived: shown under a collapsed
   "Archived" toggle per group until expanded. */
const overviewArchivedExpanded = new Set();

/* ---- Account order (v2 drag-and-drop) ----
   Accounts carry an optional sortOrder in the index. Until the first
   reorder none is set and groups display alphabetically; the first
   reorder (or adding an account) assigns orders preserving the
   current display, then custom order applies within each group
   everywhere (Overview, Accounts, Register selector, dropdowns).
   The old UI ignores sortOrder (unknown fields survive its
   load/save), so switching back is harmless. */
const accountNameCompare = (x, y) => x.name.localeCompare(y.name,
  undefined, {sensitivity: "base", numeric: true});
function accountOrderCompare(x, y) {
  const xo = Number.isFinite(x.sortOrder) ? x.sortOrder : null;
  const yo = Number.isFinite(y.sortOrder) ? y.sortOrder : null;
  if (xo !== null && yo !== null && xo !== yo) return xo - yo;
  if (xo !== null && yo === null) return -1; // unordered append after
  if (xo === null && yo !== null) return 1;
  return accountNameCompare(x, y);
}
const sortedAccounts = (list) => [...list].sort(accountOrderCompare);
const ACCOUNT_TYPE_RANK = {cash: 0, credit: 1, bank: 2};
function orderedAccounts() {
  return [...state.accounts].sort((x, y) =>
    ((ACCOUNT_TYPE_RANK[x.type] ?? 3) - (ACCOUNT_TYPE_RANK[y.type] ?? 3)) ||
    accountOrderCompare(x, y));
}
function ensureAccountOrders(accounts) {
  for (const type of [...new Set(accounts.map((a) => a.type))]) {
    sortedAccounts(accounts.filter((a) => a.type === type))
      .forEach((a, i) => { a.sortOrder = (i + 1) * 10; });
  }
}
function nextAccountSortOrder(type) {
  ensureAccountOrders(state.accounts);
  const inGroup = state.accounts.filter((a) => a.type === type);
  return inGroup.length
    ? Math.max(...inGroup.map((a) => a.sortOrder)) + 10 : 10;
}
/* Move account `id` into group `targetType`, before account
   `beforeId` (null = end of group). Cross-group moves change the
   account type; other fields (credit limit, statement/due day,
   currency, balances) are untouched, so moving back restores them.
   Returns false for a no-op (same place) or invalid target. */
function applyAccountMove(accounts, id, targetType, beforeId) {
  const acct = accounts.find((a) => a.id === id);
  if (!acct || !(targetType in ACCOUNT_TYPE_RANK)) return false;
  if (beforeId === id) return false;
  const before = beforeId == null ? null
    : accounts.find((a) => a.id === beforeId);
  if (beforeId != null && (!before || before.type !== targetType)) {
    return false;
  }
  if (acct.type === targetType) {
    const list = sortedAccounts(accounts.filter((a) => a.type === targetType));
    const next = list[list.indexOf(acct) + 1];
    if ((next ? next.id : null) === (beforeId ?? null)) return false;
  }
  const sourceType = acct.type;
  ensureAccountOrders(accounts);
  const targetList = sortedAccounts(accounts.filter(
    (a) => a.type === targetType && a.id !== id));
  acct.type = targetType;
  const at = before ? targetList.indexOf(before) : targetList.length;
  targetList.splice(at, 0, acct);
  targetList.forEach((a, i) => { a.sortOrder = (i + 1) * 10; });
  if (sourceType !== targetType) {
    sortedAccounts(accounts.filter((a) => a.type === sourceType))
      .forEach((a, i) => { a.sortOrder = (i + 1) * 10; });
  }
  return true;
}

function overviewAccountsHtml() {
  if (!state.accounts.length) return '<p class="empty">No accounts yet.</p>';
  const isArchived = (a) => /^z/i.test(a.name.trim());
  const groups = [["cash", "Cash"], ["credit", "Credit"], ["bank", "Bank"]];
  const anyArchived = state.accounts.some(isArchived);
  const allExpanded = groups.every(([type]) =>
    !state.accounts.some((a) => a.type === type && isArchived(a)) ||
    overviewArchivedExpanded.has(type));
  let html = `<div class="row overview-accounts-head"><div class="grow">
    <div class="title">Accounts</div></div>
    <label class="switch-label"
      title="Protected mode: click an account to open its register; turn off to edit, delete or reorder">
      <span>Protected</span>
      <span class="switch"><input id="overview-protected" type="checkbox"
        ${overviewProtected ? "checked" : ""}>
      <span class="slider" aria-hidden="true"></span></span>
    </label>
    ${anyArchived ? `<button class="small" type="button"
      data-action="toggle-all-archived">${allExpanded
        ? "Collapse all" : "Expand all"}</button>` : ""}</div>
    ${overviewProtected ? "" : `<p class="meta drag-hint">Drag ⠿ to
      reorder — drop into another group to change its type.</p>`}`;
  for (const [type, label] of groups) {
    const inGroup = state.accounts.filter((a) => a.type === type);
    // Empty groups stay visible while unprotected so an account can
    // be dropped into them (changing its type).
    if (!inGroup.length && overviewProtected) continue;
    const active = sortedAccounts(inGroup.filter((a) => !isArchived(a)));
    const archived = sortedAccounts(inGroup.filter(isArchived));
    const subtotal = inGroup.reduce((sum, a) => {
      const base = toBaseCents(a.balanceCents, a.currency);
      return base === null ? sum : sum + base;
    }, 0);
    /* Each group is its own tinted section (v2-group-<type> sets the
       accent/band colours in CSS) so Cash / Credit / Bank read as
       clearly separated blocks, not one continuous card list. */
    html += `<section class="v2-acct-group v2-group-${type}"
      data-account-group="${type}">
      <div class="v2-group-band">
      <div class="grow"><span class="day-title">${label}</span>
      <span class="meta">(${inGroup.length})</span></div>
      <div class="amount ${subtotal < 0 ? "neg" : ""}">${fmt(subtotal)}</div>
      </div>`;
    html += active.map(accountRow).join("");
    if (!inGroup.length) {
      html += '<p class="empty v2-drop-empty">Drop account here</p>';
    }
    if (archived.length) {
      const expanded = overviewArchivedExpanded.has(type);
      html += `<button class="archived-toggle" type="button"
        data-action="toggle-archived" data-type="${type}"
        aria-expanded="${expanded}">${expanded ? "▾" : "▸"}
        Archived (${archived.length})</button>`;
      if (expanded) html += archived.map(accountRow).join("");
    }
    html += "</section>";
  }
  return html;
}

function renderOverview() {
  let assets = 0, owed = 0, net = 0;
  for (const a of state.accounts) {
    const base = toBaseCents(a.balanceCents, a.currency);
    if (base === null) continue;
    net += base;
    if (a.type === "credit") owed += -Math.min(base, 0);
    else assets += base;
  }
  const currentMk = monthKey(todayISO());
  const agg = monthAggregate(currentMk);
  const income = agg.incomeBaseCents, expense = agg.expenseBaseCents;
  const monthChange = income - expense;
  const totals = monthBalanceTotals(state.accounts, state.months,
    currentMk, state.baseCurrency, rateToBase);
  const missing = missingRateCurrencies();
  /* Recent transactions: latest 5 of the current month, reusing
     txRow so click-edit / swipe-delete work. Edit/delete resolve
     their month from the row's tab in handleItemAction (Overview
     rows are always the current month), so txMonth / the shared
     month are left untouched here. */
  const recentTxs = loadedTx(currentMk);
  if (recentTxs === null && v2RecentLoadAttemptedFor !== currentMk) {
    v2RecentLoadAttemptedFor = currentMk;
    loadMonth(currentMk).then(() => {
      if ($("#tab-overview").classList.contains("active")) renderOverview();
    }).catch(() => { /* recent list keeps its loading note */ });
  }
  const recentRows = recentTxs === null
    ? '<p class="empty">Loading recent transactions…</p>'
    : ([...recentTxs]
        .sort((a, b) => String(b.date).localeCompare(String(a.date)) ||
          b.id - a.id)
        .slice(0, 5).map(txRow).join("") ||
      '<p class="empty">No transactions this month yet.</p>');
  $("#tab-overview").innerHTML = `
    ${missing.length ? `<p class="error">Missing exchange rate for
      ${missing.map(esc).join(", ")} — totals exclude those accounts.
      Add rates in Settings.</p>` : ""}
    <div class="v2-home-grid">
      <div class="v2-hero-wrap">
        ${v2HeroHtml("Total Balance", net,
          v2SignedFmt(monthChange) + " · " + formatMonthLabel(currentMk) +
            v2PctSuffix(monthChange, totals.beginBaseCents),
          monthChange >= 0,
          [["Assets", fmt(assets)], ["Owed", fmt(owed)]],
          "base " + state.baseCurrency + " · in " + fmt(income) +
            " · out " + fmt(expense) + " this month")}
        <div class="v2-quick">
          <button class="v2-quick-btn" type="button" data-v2-nav="add">
            <span class="v2-quick-icon">${V2_ICONS.plus}</span>
            Add transaction</button>
          <button class="v2-quick-btn" type="button" data-v2-nav="transactions">
            <span class="v2-quick-icon">${V2_ICONS.swap}</span>
            Transactions</button>
          <button class="v2-quick-btn" type="button" data-v2-nav="accounts">
            <span class="v2-quick-icon">${V2_ICONS.bank}</span>
            Accounts</button>
          <button class="v2-quick-btn" type="button" data-v2-nav="cashflow">
            <span class="v2-quick-icon">${V2_ICONS.chart}</span>
            Cash Flow</button>
        </div>
      </div>
      ${v2DonutCardHtml(agg, currentMk)}
      <div class="v2-card v2-recent-card">
        <div class="v2-card-head"><span>Recent transactions</span>
          <button class="v2-card-link" type="button"
            data-v2-nav="transactions">See all</button></div>
        ${recentRows}
      </div>
    </div>
    ${overviewAccountsHtml()}`;
}

/* Item rows: click/tap = edit (or open-register in Accounts),
   swipe/drag left = delete. No Edit/Delete buttons. */
/* Overview protected mode: ON by default on load and whenever the
   Overview tab is entered; while on, clicking an Overview account
   row opens its Account Register (same as Accounts) instead of
   editing, and swipe/keyboard delete is blocked. Turn it off to
   edit (click), delete (swipe) or drag-reorder. Archived
   expand/collapse still works in both states. */
let overviewProtected = true;
/* Accounts view: Z-prefixed (archived) accounts hidden until toggled on. */
let accountsShowArchived = false;
function swipeWrap(inner, clickAction, deleteAction, id, label, grid,
    noDelete, extraAttrs) {
  return `<div class="swipe-wrap${grid ? " grid" : ""}" tabindex="0"
    role="button" data-action="${clickAction}" data-delete-action="${deleteAction}"
    data-id="${id}"${extraAttrs || ""} aria-label="${esc(label)} — activate to ${
      clickAction === "open-register" ? "open register" : "edit"
    }${noDelete ? " (protected: delete disabled)" : ", swipe left to delete"}">
    <div class="swipe-bg" aria-hidden="true">Delete</div>${inner}</div>`;
}

function accountRow(a) {
  const base = toBaseCents(a.balanceCents, a.currency);
  const extra = [
    a.type,
    a.creditLimitCents != null ? "limit " + fmt(a.creditLimitCents, a.currency) : "",
    a.statementDay ? "statement day " + a.statementDay : "",
    a.dueDay ? "due day " + a.dueDay : "",
    a.lastReconciledDate ? "reconciled " + a.lastReconciledDate : ""
  ].filter(Boolean).join(" · ");
  return swipeWrap(`<div class="row swipe-inner${overviewProtected ? " register-link" : ""}"${overviewProtected ? ' title="Open account register"' : ""}>
    ${overviewProtected ? "" : `<span class="drag-handle"
      data-drag-handle="${a.id}" title="Drag to reorder"
      aria-hidden="true">⠿</span>`}
    ${v2IconChip(a.name, a.type)}
    <div class="grow"><div class="title">${esc(a.name)}</div>
      <div class="meta">${esc(extra)}</div></div>
    <div class="amount ${a.balanceCents < 0 ? "neg" : ""}">
      ${fmt(a.balanceCents, a.currency)}
      ${base !== null && a.currency !== state.baseCurrency
        ? `<div class="meta">≈ ${fmt(base)}</div>` : ""}
    </div>
  </div>`, overviewProtected ? "open-register" : "edit-account",
    "delete-account", a.id, a.name, false, overviewProtected,
    ` data-account-row="1" data-account-type="${esc(a.type)}"`);
}

/* Accounts tab row for a selected month: Begin (opening + earlier
   months' deltas) and End (Begin + this month's delta), computed from
   index aggregates only. Current month End = latest balance. */
function accountMonthRow(a, mk, isCurrent) {
  const {beginCents, endCents} =
    accountBalancesForMonth(state.months, a, mk);
  const extra = [
    a.creditLimitCents != null ? "limit " + fmt(a.creditLimitCents, a.currency) : "",
    a.statementDay ? "statement day " + a.statementDay : "",
    a.dueDay ? "due day " + a.dueDay : "",
    a.lastReconciledDate ? "reconciled " + a.lastReconciledDate : ""
  ].filter(Boolean).join(" · ");
  const baseBegin = toBaseCents(beginCents, a.currency);
  const baseEnd = toBaseCents(endCents, a.currency);
  const showBase = a.currency !== state.baseCurrency &&
    baseBegin !== null && baseEnd !== null && (beginCents || endCents);
  const meta = [extra, showBase ? (baseBegin === baseEnd ? `≈ ${fmt(baseEnd)}` : `≈ ${fmt(baseBegin)} → ${fmt(baseEnd)}`) : ""]
    .filter(Boolean).join(" · ");
  return swipeWrap(`<div class="account-grid-row register-link swipe-inner"
      title="Open account register">
    <div class="grow v2-acct-name"
      style="display:flex;align-items:center;gap:.6rem;min-width:0">
      ${v2IconChip(a.name, a.type)}
      <div style="min-width:0"><div class="title">${esc(a.name)}</div>
      ${meta ? `<div class="meta">${esc(meta)}</div>` : ""}</div></div>
    <div class="amount ${beginCents < 0 ? "neg" : ""}">
      ${fmt(beginCents, a.currency)}</div>
    <div class="amount ${endCents < 0 ? "neg" : ""}">
      ${fmt(endCents, a.currency)}</div>
  </div>`, "open-register", "delete-account", a.id, a.name, true);
}

function renderAccounts() {
  accountMonth = getSharedMonth();
  const picker = $("#account-month");
  if (picker && picker.value !== accountMonth) picker.value = accountMonth;
  const mk = accountMonth;
  const isCurrent = mk === monthKey(todayISO());
  const totals = monthBalanceTotals(state.accounts, state.months, mk,
    state.baseCurrency, rateToBase);
  const totalsHtml = totals.missingCurrencies.length
    ? `<p class="error">Missing exchange rate for
      ${totals.missingCurrencies.map(esc).join(", ")} — totals exclude those accounts.
      Add rates in Settings.</p>` : "";
  /* v2 hero: net worth for the selected month. monthBalanceTotals
     gives begin/end only, so the Assets/Liabilities split is summed
     from each account's End balance converted to base (accounts with
     no rate excluded, as in the totals). */
  let v2Assets = 0, v2Liabilities = 0;
  for (const a of state.accounts) {
    const {endCents} = accountBalancesForMonth(state.months, a, mk);
    const base = toBaseCents(endCents, a.currency);
    if (base === null) continue;
    if (base >= 0) v2Assets += base; else v2Liabilities += -base;
  }
  const v2Change = totals.endBaseCents - totals.beginBaseCents;
  const heroHtml = v2HeroHtml(
    "Total Net Worth · " + formatMonthLabel(mk), totals.endBaseCents,
    v2SignedFmt(v2Change) + " · " + formatMonthLabel(mk) +
      v2PctSuffix(v2Change, totals.beginBaseCents),
    v2Change >= 0,
    [["Assets", fmt(v2Assets)], ["Liabilities", fmt(v2Liabilities)]],
    "base " + state.baseCurrency);
  // Grouped Cash / Bank / Credit headings only (no group subtotals);
  // Begin and End are two aligned columns throughout. Z-prefixed
  // (archived) accounts are hidden unless the toggle is on.
  const isArchived = (a) => /^z/i.test(a.name.trim());
  const archivedCount = state.accounts.filter(isArchived).length;
  const toggleHost = $("#accounts-archived-toggle");
  if (toggleHost) toggleHost.innerHTML = archivedCount ? `
    <label class="switch-label"
      title="Show archived accounts (names starting with Z)">
      <span>Archived (Z) (${archivedCount})</span>
      <span class="switch"><input type="checkbox" id="accounts-archived"
        ${accountsShowArchived ? "checked" : ""}>
      <span class="slider"></span></span>
    </label>` : "";
  const groups = [["cash", "Cash"], ["credit", "Credit"], ["bank", "Bank"]];
  const knownTypes = new Set(groups.map(([t]) => t));
  const otherAccounts = state.accounts.filter((a) => !knownTypes.has(a.type));
  if (otherAccounts.length) groups.push(["other", "Other"]);
  const groupCards = groups.map(([type, label]) => {
    const all = type === "other" ? otherAccounts
      : state.accounts.filter((a) => a.type === type);
    const accounts = sortedAccounts(accountsShowArchived ? all
      : all.filter((a) => !isArchived(a)));
    if (!accounts.length) return "";
    return `<div class="v2-group-card v2-group-${type}"><div class="account-group-head account-grid-row">
        <div class="day-title">${label} <span class="meta">(${accounts.length})</span></div>
        <div class="amount"></div>
        <div class="amount"></div>
      </div>` +
      accounts.map((a) => accountMonthRow(a, mk, isCurrent)).join("") +
      "</div>";
  }).filter(Boolean);
  const headerHtml = state.accounts.length ? `<div class="account-grid-head account-grid-row">
      <div>Account</div><div class="amount">Begin</div>
      <div class="amount">End</div>
    </div>` : "";
  /* Header goes inside the first group card so its Begin/End columns
     share the card padding and stay aligned with the rows. */
  if (headerHtml && groupCards.length) {
    groupCards[0] = groupCards[0].replace(
      /^<div class="v2-group-card[^"]*">/, (m) => m + headerHtml);
  }
  /* Summary hero sits right under the month row (static
     #accounts-summary in index.html), above Archived/Add + groups. */
  $("#accounts-summary").innerHTML = totalsHtml + heroHtml;
  $("#account-list").innerHTML =
    groupCards.join("") ||
      headerHtml + '<p class="empty">No accounts yet.</p>';
}

/* perspectiveId (Account Register): show the row from that account's
   point of view — a transfer INTO it is +counterAmount in its own
   currency, a transfer out is −amount. Without it, Transactions view
   keeps the source-account perspective. */
function txRow(t, perspectiveId) {
  const acc = accountById(t.accountId);
  const counter = accountById(t.counterAccountId);
  const incoming = perspectiveId != null && t.kind === "transfer" &&
    t.counterAccountId === perspectiveId && t.accountId !== perspectiveId;
  const outgoing = perspectiveId != null && t.kind === "transfer" && !incoming;
  const sign = incoming || t.kind === "income" ? "+" :
    t.kind === "adjustment" ? (t.amountCents >= 0 ? "+" : "−") : "−";
  const cls = incoming || t.kind === "income" ||
      (t.kind === "adjustment" && t.amountCents >= 0)
    ? "pos" : t.kind === "transfer" && !outgoing ? "" : "neg";
  const orig = t.currency && acc && t.currency !== acc.currency
    ? ` · orig ${fmt(t.originalAmountCents, t.currency)} @ ${t.rateToAccount}` : "";
  const dest = incoming
    ? ` ← ${esc(acc ? acc.name : "?")}`
    : t.kind === "transfer" && counter
    ? ` → ${esc(counter.name)} ${fmt(t.counterAmountCents ?? t.amountCents, counter.currency)}` : "";
  const shownAccount = incoming ? counter : acc;
  const shownCents = incoming
    ? Math.abs(t.counterAmountCents ?? t.amountCents)
    : Math.abs(t.amountCents);
  const shownBase = incoming && counter
    ? toBaseCents(t.counterAmountCents ?? t.amountCents, counter.currency)
    : txBaseCents(t);
  return swipeWrap(`<div class="row swipe-inner">
    ${v2IconChip(txCategoryName(t), t.kind)}
    <div class="grow">
      <div class="title">${esc(txCategoryName(t))}${t.note ? " — " + esc(t.note) : ""}</div>
      <div class="meta">${esc(t.date)} · ${esc(shownAccount ? shownAccount.name : "?")} · ${esc(t.kind)}${dest}${esc(orig)}${t.scheduled ? " · scheduled: " + esc(t.scheduled) : ""}</div>
    </div>
    <div class="amount ${cls}">${sign}${fmt(shownCents, shownAccount ? shownAccount.currency : state.baseCurrency)}
      ${shownAccount && shownAccount.currency !== state.baseCurrency && shownBase !== null
        ? `<div class="meta">≈ ${fmt(Math.abs(shownBase))}</div>` : ""}
    </div>
  </div>`, "edit-tx", "delete-tx", t.id, txCategoryName(t));
}

/* Top category bar: parents plus indented subcategories; selecting a
   parent matches all its subcategories. */
function renderCategoryBar() {
  const sel = $("#category-filter");
  const current = sel.value;
  const cats = knownCategoryList();
  const parents = cats.filter((c) => !c.name.includes(":"));
  let html = '<option value="">All categories</option>';
  for (const p of parents) {
    html += `<option value="${p.id}">${esc(p.name)}</option>`;
    for (const c of cats.filter((x) => x.name.startsWith(p.name + ":")))
      html += `<option value="${c.id}">&nbsp;&nbsp;${esc(c.name)}</option>`;
  }
  sel.innerHTML = html;
  sel.value = current;
}
/* Filter value is a category id; a parent matches its subcategories
   (by name hierarchy, dual-read for legacy records). */
const categoryMatches = (t, filter) => {
  if (!filter) return true;
  const filterName = categoryNameById(Number(filter));
  if (!filterName) return txCategoryId(t, false) === Number(filter);
  const name = txCategoryName(t);
  return name === filterName || name.startsWith(filterName + ":");
};

function monthLoadErrorHtml(mk, e) {
  const is404 = /404/.test(e.message);
  return '<p class="error">Could not load ' + esc(mk) + ": " + esc(e.message) +
    (is404
      ? " — this month file was created outside the app, so Google " +
        "hides it from the app.</p>" +
        '<div class="toolbar">' +
        '<button type="button" class="primary" data-action="repair-months">' +
        "Repair month files</button></div>" +
        '<p class="hint">Repair creates app-owned ' +
        "month files, keeps all totals, then Muse refills the " +
        "transactions. (Settings &gt; Repair month file access does " +
        "the same.)</p>"
      : "</p>");
}

/* day-grouping:start (pure helpers, unit-tested under node) */
/* Group already-sorted (newest first) visible rows by calendar day,
   preserving row order within each day. Totals are base-currency cents
   for the visible rows only; transfers are excluded from income/expense
   (money moving between own accounts), adjustments count signed. */
function groupTransactionsByDay(rows, baseCentsFn) {
  const groups = [];
  const byDate = new Map();
  for (const t of rows) {
    let g = byDate.get(t.date);
    if (!g) {
      g = {date: t.date, rows: [], count: 0, incomeBaseCents: 0,
        expenseBaseCents: 0, adjustmentBaseCents: 0, netBaseCents: 0};
      byDate.set(t.date, g);
      groups.push(g);
    }
    g.rows.push(t);
    g.count++;
    const base = Math.abs(baseCentsFn(t));
    if (t.kind === "income") g.incomeBaseCents += base;
    else if (t.kind === "expense") g.expenseBaseCents += base;
    else if (t.kind === "adjustment") {
      g.adjustmentBaseCents += (t.amountCents >= 0 ? base : -base);
    }
    // transfer: excluded from income/expense/net
  }
  for (const g of groups) {
    g.netBaseCents = g.incomeBaseCents - g.expenseBaseCents +
      g.adjustmentBaseCents;
  }
  return groups;
}

/* "2026-12-29" -> "Tue 29 Dec 2026" (UTC so timezone never shifts day). */
function formatDayLabel(dateStr) {
  const d = new Date(String(dateStr) + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return String(dateStr);
  return new Intl.DateTimeFormat("en-GB", {weekday: "short", day: "numeric",
    month: "short", year: "numeric", timeZone: "UTC"}).format(d)
    .replace(",", "");
}
/* day-grouping:end */

function dayGroupHeader(g) {
  const parts = [];
  if (g.incomeBaseCents) parts.push(
    '<span class="pos">in +' + fmt(g.incomeBaseCents) + "</span>");
  if (g.expenseBaseCents) parts.push(
    '<span class="neg">out −' + fmt(g.expenseBaseCents) + "</span>");
  if (g.adjustmentBaseCents) parts.push(
    "adj " + (g.adjustmentBaseCents >= 0 ? "+" : "−") +
    fmt(Math.abs(g.adjustmentBaseCents)));
  if (!parts.length) parts.push("transfers only");
  else parts.push("net " + (g.netBaseCents >= 0 ? "+" : "−") +
    fmt(Math.abs(g.netBaseCents)));
  return '<div class="day-group-header">' +
    '<div><span class="day-title">' + esc(formatDayLabel(g.date)) +
    '</span> <span class="meta">' + g.count +
    (g.count === 1 ? " transaction" : " transactions") + "</span></div>" +
    '<div class="day-totals">' + parts.join(" · ") + "</div></div>";
}

function renderTransactions() {
  txMonth = getSharedMonth();
  const picker = $("#tx-month");
  if (picker && picker.value !== txMonth) picker.value = txMonth;
  renderCategoryBar();
  const q = ($("#tx-search").value || "").toLowerCase();
  const accFilter = $("#tx-filter-account").value;
  const catFilter = $("#category-filter").value;
  const txs = loadedTx(txMonth);
  if (txs === null) {
    $("#tx-summary").innerHTML = "";
    $("#tx-list").innerHTML = '<p class="empty">Loading ' + esc(txMonth) + '…</p>';
    loadMonth(txMonth).then(renderTransactions)
      .catch((e) => { $("#tx-list").innerHTML =
        monthLoadErrorHtml(txMonth, e); });
  } else {
    const rows = [...txs]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id)
      .filter((t) => !accFilter || t.accountId === Number(accFilter))
      .filter((t) => categoryMatches(t, catFilter))
      .filter((t) => !q || (txCategoryName(t) + " " + (t.note || "")).toLowerCase().includes(q));
    const cachedMonth = monthCache.get(txMonth);
    const awaiting = cachedMonth && cachedMonth.needsRefill &&
      (monthAggregate(txMonth).count || 0) > txs.length;
    /* v2 summary + kind chips. Inflow/outflow are computed from the
       rows after the search/account/category filters but before the
       kind chip, so the summary stays stable while chips toggle;
       the chip then filters the list itself. */
    const inflow = rows.filter((t) => t.kind === "income")
      .reduce((sum, t) => sum + Math.abs(txBaseCents(t)), 0);
    const outflow = rows.filter((t) => t.kind === "expense")
      .reduce((sum, t) => sum + Math.abs(txBaseCents(t)), 0);
    const visibleRows = v2KindFilter === "all" ? rows
      : rows.filter((t) => t.kind === v2KindFilter);
    const net = inflow - outflow;
    const arrowSvg = (points) => `<svg viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
      stroke-linejoin="round" aria-hidden="true" focusable="false">${points}</svg>`;
    const summaryHtml = `<div class="v2-summary">
      <div class="v2-summary-head"><span>${esc(formatMonthLabel(txMonth))}</span>
        <span class="v2-summary-net ${net >= 0 ? "pos" : "neg"}">Net ${net >= 0 ? "+" : "−"}${fmt(Math.abs(net))}</span></div>
      <div class="v2-summary-meta">${rows.length} transaction(s)</div>
      <div class="v2-summary-cols">
        <div class="v2-summary-col">
          <div class="v2-summary-label"><span class="v2-summary-chip in">${
            arrowSvg('<line x1="17" y1="7" x2="7" y2="17"/><polyline points="16 17 7 17 7 8"/>')
            }</span>Total Inflow</div>
          <div class="v2-summary-value">+${fmt(inflow)}</div></div>
        <div class="v2-summary-col">
          <div class="v2-summary-label"><span class="v2-summary-chip out">${
            arrowSvg('<line x1="7" y1="17" x2="17" y2="7"/><polyline points="8 7 17 7 17 16"/>')
            }</span>Total Outflow</div>
          <div class="v2-summary-value">−${fmt(outflow)}</div></div>
      </div>
    </div>`;
    const chipsHtml = `<div class="v2-chips" role="group" aria-label="Filter by type">
      ${[["all", "All"], ["income", "Income"], ["expense", "Expenses"]]
        .map(([value, label]) => `<button type="button" class="v2-chip${
          v2KindFilter === value ? " active" : ""}" type="button"
          data-v2-chip="${value}"
          aria-pressed="${v2KindFilter === value}">${label}</button>`)
        .join("")}
    </div>`;
    /* Summary right under the month row (#tx-summary), then the
       category/Add and filter/search rows, then chips + list. */
    $("#tx-summary").innerHTML = summaryHtml;
    $("#tx-list").innerHTML = (awaiting
      ? '<p class="error">' + esc(txMonth) + " was repaired and is " +
        "awaiting refill: totals/balances are preserved (" +
        monthAggregate(txMonth).count + " transaction(s) in the index), " +
        'but the records are not in this file yet. Tell Muse "refill".</p>'
      : "") + chipsHtml + (groupTransactionsByDay(visibleRows, txBaseCents)
        .map((g) => '<div class="v2-day-card">' + dayGroupHeader(g) +
          g.rows.map(txRow).join("") + "</div>")
        .join("") ||
      '<p class="empty">No ' +
      (v2KindFilter === "income" ? "income " :
        v2KindFilter === "expense" ? "expense " : "") +
      "transactions in " + esc(txMonth) +
      (catFilter ? " for category " + esc(categoryNameById(Number(catFilter)) || catFilter) : "") + '.</p>');
    const spent = rows.filter((t) => t.kind === "expense")
      .reduce((s, t) => s + txBaseCents(t), 0);
    const earned = rows.filter((t) => t.kind === "income")
      .reduce((s, t) => s + txBaseCents(t), 0);
    $("#category-summary").textContent = catFilter
      ? txMonth + " · " + rows.length + " transaction(s) · spent " +
        fmt(spent) + (earned ? " · income " + fmt(earned) : "")
      : "";
  }
  const sel = $("#tx-filter-account");
  const current = sel.value;
  sel.innerHTML = '<option value="">All accounts</option>' + orderedAccounts()
    .map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join("");
  sel.value = current;
}

/* ---------------- Account Register ----------------
   Opened by clicking an account in Accounts view. Like Transactions,
   but only the selected account's records (transfers in AND out),
   shown from that account's perspective, with an account selector
   on top to switch without going back. */
let registerAccountId = null;

function openRegister(accountId) {
  registerAccountId = accountId;
  document.querySelectorAll("#tabs button").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === "accounts"));
  document.querySelectorAll(".tab").forEach((sec) =>
    sec.classList.toggle("active", sec.id === "tab-register"));
  $("#category-bar").hidden = true;
  v2SyncBottomNav("accounts");
  renderRegister();
}

/* Signed base-currency effect of a transaction on one account:
   income/transfer-in positive, expense/transfer-out negative. */
function registerSignedBaseCents(t, accountId) {
  if (t.kind === "transfer" && t.counterAccountId === accountId &&
      t.accountId !== accountId) {
    const counter = accountById(t.counterAccountId);
    const base = counter
      ? toBaseCents(t.counterAmountCents ?? t.amountCents, counter.currency)
      : null;
    return base === null ? txBaseCents(t) : base;
  }
  const base = Math.abs(txBaseCents(t));
  if (t.kind === "income") return base;
  if (t.kind === "adjustment") return t.amountCents >= 0 ? base : -base;
  return -base; // expense or transfer out
}

function registerDayHeader(g, accountId) {
  let inCents = 0, outCents = 0;
  for (const t of g.rows) {
    const signed = registerSignedBaseCents(t, accountId);
    if (signed >= 0) inCents += signed; else outCents += -signed;
  }
  const net = inCents - outCents;
  const parts = [];
  if (inCents) parts.push('<span class="pos">in +' + fmt(inCents) + "</span>");
  if (outCents) parts.push('<span class="neg">out −' + fmt(outCents) + "</span>");
  parts.push("net " + (net >= 0 ? "+" : "−") + fmt(Math.abs(net)));
  return '<div class="day-group-header">' +
    '<div><span class="day-title">' + esc(formatDayLabel(g.date)) +
    '</span> <span class="meta">' + g.count +
    (g.count === 1 ? " transaction" : " transactions") + "</span></div>" +
    '<div class="day-totals">' + parts.join(" · ") + "</div></div>";
}

function renderRegister() {
  const section = $("#tab-register");
  if (!section || !section.classList.contains("active") || !state) return;
  if (!accountById(registerAccountId)) {
    registerAccountId = state.accounts.length ? state.accounts[0].id : null;
  }
  const account = accountById(registerAccountId);
  // Account selector: grouped Cash / Credit / Bank, alphabetical,
  // archived (Z…) accounts included.
  const sel = $("#register-account");
  sel.innerHTML = [["cash", "Cash"], ["credit", "Credit"], ["bank", "Bank"]]
    .map(([type, label]) => {
      const accounts = sortedAccounts(
        state.accounts.filter((a) => a.type === type));
      return accounts.length
        ? `<optgroup label="${label}">` + accounts.map((a) =>
            `<option value="${a.id}">${esc(a.name)}</option>`).join("") +
          "</optgroup>"
        : "";
    }).join("");
  if (account) sel.value = String(account.id);
  const mk = getSharedMonth();
  txMonth = mk; // edit/delete act on the displayed month
  const picker = $("#register-month");
  if (picker && picker.value !== mk) picker.value = mk;
  if (!account) {
    $("#register-summary").innerHTML = "";
    $("#register-list").innerHTML = '<p class="empty">No accounts yet.</p>';
    return;
  }
  const {beginCents, endCents} =
    accountBalancesForMonth(state.months, account, mk);
  const txs = loadedTx(mk);
  const rows = txs === null ? null : [...txs]
    .filter((t) => t.accountId === account.id ||
      t.counterAccountId === account.id)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id);
  $("#register-summary").innerHTML =
    `<div class="account-totals"><div><span class="day-title">${esc(account.name)}</span>
     <span class="meta">${esc(account.type)} · ${esc(account.currency)} · ${esc(mk)}</span></div>
     <div class="day-totals">Begin <span class="${beginCents < 0 ? "neg" : ""}">${fmt(beginCents, account.currency)}</span>
     · End <span class="${endCents < 0 ? "neg" : ""}">${fmt(endCents, account.currency)}</span>
     ${rows ? "· " + rows.length + (rows.length === 1 ? " transaction" : " transactions") : ""}</div></div>`;
  if (txs === null) {
    $("#register-list").innerHTML = '<p class="empty">Loading ' + esc(mk) + '…</p>';
    loadMonth(mk).then(renderRegister)
      .catch((e) => { $("#register-list").innerHTML =
        monthLoadErrorHtml(mk, e); });
    return;
  }
  const cachedMonth = monthCache.get(mk);
  const awaiting = cachedMonth && cachedMonth.needsRefill &&
    (monthAggregate(mk).count || 0) > txs.length;
  $("#register-list").innerHTML = (awaiting
    ? '<p class="error">' + esc(mk) + " was repaired and is awaiting " +
      "refill: totals/balances are preserved, but the records are not " +
      'in this file yet. Tell Muse "refill".</p>'
    : "") + (groupTransactionsByDay(rows, txBaseCents)
      .map((g) => '<div class="v2-day-card">' +
        registerDayHeader(g, account.id) +
        g.rows.map((t) => txRow(t, account.id)).join("") + "</div>")
      .join("") ||
    '<p class="empty">No transactions for ' + esc(account.name) +
    " in " + esc(mk) + '.</p>');
}

function renderReports() {
  const input = $("#report-month");
  const mk = getSharedMonth();
  if (input.value !== mk) input.value = mk;
  if (loadedTx(mk) === null && mode !== "demo") {
    $("#report-body").innerHTML = '<p class="empty">Loading ' + esc(mk) + '…</p>';
    loadMonth(mk).then(renderReports)
      .catch((e) => { $("#report-body").innerHTML =
        monthLoadErrorHtml(mk, e); });
    return;
  }
  const agg = monthAggregate(mk);
  const income = agg.incomeBaseCents, expense = agg.expenseBaseCents;
  const byCategory = agg.categoryExpenseBaseCents || {};
  const byAccount = agg.accountFlowBaseCents || {};
  // Hierarchical categories ("Food:Lunch") roll up to the parent, with
  // subcategory detail listed under it.
  const parents = {};
  for (const [key, v] of Object.entries(byCategory)) {
    const cat = categoryKeyName(key);
    const parent = cat.split(":")[0];
    const p = parents[parent] || (parents[parent] = {total: 0, subs: []});
    p.total += v;
    if (cat !== parent) p.subs.push([cat, v]);
  }
  const catRows = Object.entries(parents).sort((a, b) => b[1].total - a[1].total);
  const maxCat = Math.max(1, ...catRows.map(([, p]) => p.total));
  // Last 6 months summary from index aggregates only (no downloads).
  const months = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
    const a = monthAggregate(key);
    months.push({key, mi: a.incomeBaseCents, me: a.expenseBaseCents});
  }
  $("#report-body").innerHTML = `
    <div class="cards">
      <div class="card"><div class="label">Spent</div><div class="value">${fmt(expense)}</div></div>
      <div class="card"><div class="label">Income</div><div class="value">${fmt(income)}</div></div>
      <div class="card"><div class="label">Saved</div>
        <div class="value ${income - expense < 0 ? "neg" : "pos"}">${fmt(income - expense)}</div></div>
    </div>
    <div class="v2-card"><h2>Spending by category (${esc(mk)})</h2>
    ${catRows.map(([cat, p]) => `<div class="cat-row">
        <div class="cat-head"><span class="cat-name">${esc(cat)}</span>
          <span class="cat-amount">${fmt(p.total)}</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${(p.total / maxCat * 100).toFixed(1)}%"></div></div>
        ${p.subs.length ? `<div class="cat-subs">${p.subs
          .sort((a, b) => b[1] - a[1])
          .map(([s, v]) => `<span class="cat-sub">${esc(s.slice(cat.length + 1))} ${fmt(v)}</span>`)
          .join("")}</div>` : ""}
      </div>`).join("")
      || '<p class="empty">No expenses this month.</p>'}</div>
    <div class="v2-card"><h2>By account (${esc(mk)}, base currency)</h2>
    <table><tr><th>Account</th><th>In</th><th>Out</th><th>Net</th></tr>
    ${Object.entries(byAccount).map(([id, v]) => {
      const a = accountById(Number(id));
      return `<tr><td>${esc(a ? a.name : id)}</td><td>${fmt(v.in)}</td>
        <td>${fmt(v.out)}</td><td>${fmt(v.in - v.out)}</td></tr>`;
    }).join("") || '<tr><td colspan="4">No activity</td></tr>'}
    </table></div>
    ${mk === monthKey(todayISO()) ? `<div class="v2-card">
    <h2>Last 6 months</h2>
    <table><tr><th>Month</th><th>Income</th><th>Spent</th><th>Saved</th></tr>
    ${months.map((m) => `<tr><td>${m.key}</td><td>${fmt(m.mi)}</td>
      <td>${fmt(m.me)}</td><td>${fmt(m.mi - m.me)}</td></tr>`).join("")}
    </table></div>` : ""}`;
}


/* Cash Flow tab: cumulative balance area chart (Palm-style), inline
   SVG, data from index aggregates only. */
function renderCashFlow() {
  const currentMk = monthKey(todayISO());
  // Until the user picks a range, always follow the default
  // (oldest month to now) so a range computed before data loaded
  // cannot stick and leave a one-month flat chart.
  if (!cfRangeTouched || !cfFrom || !cfTo) {
    const d = cashFlowDefaultRange(state.months, currentMk);
    cfFrom = d.fromMk; cfTo = d.toMk;
  }
  if (cfFrom > cfTo) [cfFrom, cfTo] = [cfTo, cfFrom];
  const sel = $("#cf-account");
  const selCurrent = sel.value;
  sel.innerHTML = '<option value="">All Accounts</option>' + orderedAccounts()
    .map((a) => `<option value="${a.id}">${esc(a.name)} (${esc(a.currency)})</option>`).join("");
  sel.value = cfAccountId || selCurrent || "";
  cfAccountId = sel.value;
  $("#cf-from").value = cfFrom;
  $("#cf-to").value = cfTo;
  const {points, currency, missingCurrencies} = cashFlowSeries(
    state.accounts, state.months,
    {accountId: cfAccountId, fromMk: cfFrom, toMk: cfTo,
     baseCurrency: state.baseCurrency, rateLookup: rateToBase});
  const account = cfAccountId ? accountById(Number(cfAccountId)) : null;
  const start = points[0], end = points[points.length - 1];
  const minP = points.reduce((m, p) => p.cents < m.cents ? p : m, points[0]);
  const maxP = points.reduce((m, p) => p.cents > m.cents ? p : m, points[0]);
  const change = end.cents - start.cents;
  $("#cf-summary").innerHTML = `
    <div class="cards">
      <div class="card"><div class="label">Start · ${esc(start.label)}</div>
        <div class="value ${start.cents < 0 ? "neg" : ""}">${fmt(start.cents, currency)}</div></div>
      <div class="card"><div class="label">End · ${esc(end.label)}${cfTo === currentMk ? " (latest)" : ""}</div>
        <div class="value ${end.cents < 0 ? "neg" : ""}">${fmt(end.cents, currency)}</div></div>
      <div class="card"><div class="label">Change</div>
        <div class="value ${change < 0 ? "neg" : "pos"}">${change >= 0 ? "+" : "−"}${fmt(Math.abs(change), currency)}</div>
        <div class="sub">${account ? esc(account.name) + " · " + esc(currency)
          : "All Accounts · net position in " + esc(currency)}</div></div>
      <div class="card"><div class="label">Range</div>
        <div class="value value-range"><span>${fmt(minP.cents, currency)}</span> …
          <span>${fmt(maxP.cents, currency)}</span></div>
        <div class="sub">low ${esc(minP.label)} · high ${esc(maxP.label)}</div></div>
    </div>
    ${missingCurrencies.length ? `<p class="error">Missing exchange rate for
      ${missingCurrencies.map(esc).join(", ")} — those accounts are excluded.
      Add rates in Settings.</p>` : ""}`;
  $("#cf-chart").innerHTML = cashFlowSvg(points, currency);
  wireCashFlowChart(points, currency);
}

/* Selected-point state: survives re-renders of the same
   account/range (renderAll re-runs renderCashFlow), cleared when
   account or range changes. */
let cfSelectedIdx = null, cfChartKey = "";
/* Pure helpers (unit-tested): nearest point index for an x in
   viewBox units, and tooltip top-left clamped inside the chart
   wrap, flipping below the point when there is no room above. */
function cfNearestIndex(xs, x) {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const d = Math.abs(xs[i] - x);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}
function cfTooltipPos(px, py, wrapW, wrapH, tipW, tipH) {
  const left = Math.max(4, Math.min(px - tipW / 2, wrapW - tipW - 4));
  let top = py - tipH - 14;
  if (top < 4) top = Math.min(py + 16, Math.max(4, wrapH - tipH - 4));
  return {left, top};
}

function cashFlowSvg(points, currency) {
  const W = 820, H = 380, L = 78, R = 14, T = 16, B = 42;
  const iw = W - L - R, ih = H - T - B;
  let lo = Math.min(0, ...points.map((p) => p.cents));
  let hi = Math.max(0, ...points.map((p) => p.cents));
  if (hi === lo) { hi += 10000; lo -= 10000; }
  const pad = (hi - lo) * 0.06; hi += pad; lo -= pad;
  const x = (i) => L + (points.length === 1 ? iw / 2
    : i / (points.length - 1) * iw);
  const y = (cents) => T + (hi - cents) / (hi - lo) * ih;
  const y0 = y(0);
  // Stash viewBox coordinates for the pointer/keyboard handlers.
  cfChartGeom = {W, H, T, ih,
    xs: points.map((p, i) => x(i)), ys: points.map((p) => y(p.cents))};
  // Axis unit: thousand when amounts are large (Palm-style).
  const maxAbsDollars = Math.max(Math.abs(lo), Math.abs(hi)) / 100;
  const inThousands = maxAbsDollars >= 10000;
  const axisVal = (cents) => {
    const d = cents / 100;
    const v = inThousands ? d / 1000 : d;
    return (Math.round(v * 10) / 10).toLocaleString("en-HK",
      {maximumFractionDigits: 1});
  };
  const ticks = [];
  for (let i = 0; i <= 4; i++) {
    const cents = lo + (hi - lo) * i / 4;
    ticks.push(`<line x1="${L}" x2="${W - R}" y1="${y(cents)}" y2="${y(cents)}"
        class="cf-grid"/>
      <text x="${L - 8}" y="${y(cents) + 4}" text-anchor="end"
        class="cf-axis">${axisVal(cents)}</text>`);
  }
  const line = points.map((p, i) =>
    (i ? "L" : "M") + x(i).toFixed(1) + "," + y(p.cents).toFixed(1)).join(" ");
  const area = line + ` L${x(points.length - 1).toFixed(1)},${y0.toFixed(1)}` +
    ` L${x(0).toFixed(1)},${y0.toFixed(1)} Z`;
  const labelIdx = new Set();
  const nLabels = Math.min(6, points.length);
  for (let i = 0; i < nLabels; i++)
    labelIdx.add(Math.round(i * (points.length - 1) / Math.max(1, nLabels - 1)));
  // First label start-anchored, last end-anchored so neither is
  // clipped at the chart edge (rightmost read "Dec 20…" on iPad).
  const sortedLabels = [...labelIdx].sort((a, b) => a - b);
  const xLabels = sortedLabels.map((i, k) => {
    const anchor = k === 0 ? "start"
      : k === sortedLabels.length - 1 ? "end" : "middle";
    const lx = k === 0 ? Math.max(x(i), L)
      : k === sortedLabels.length - 1 ? Math.min(x(i), W - R) : x(i);
    return `<text x="${lx}" y="${H - 14}" text-anchor="${anchor}" class="cf-axis">${
      esc(formatMonthLabel(points[i].mk))}</text>`;
  }).join("");
  return `<p class="hint">Cumulative balance · Unit: ${
      inThousands ? "thousand (" + (currency === "HKD" ? "$" : esc(currency)) + ")"
        : currency === "HKD" ? "$" : esc(currency)}
      · tap or drag on the chart for a month and its balance</p>
    <div class="cf-chart-wrap">
    <svg viewBox="0 0 ${W} ${H}" class="cf-svg" tabindex="0" role="img"
      aria-label="Cash flow cumulative balance chart. Tap, drag, or use arrow keys to inspect a month.">
      <defs><clipPath id="cf-below-zero">
        <rect x="${L}" y="${y0}" width="${iw}" height="${Math.max(0, T + ih - y0)}"/>
      </clipPath></defs>
      ${ticks.join("")}
      <path d="${area}" class="cf-area"/>
      <path d="${area}" class="cf-area-neg" clip-path="url(#cf-below-zero)"/>
      <path d="${line}" class="cf-line"/>
      <line x1="${L}" x2="${W - R}" y1="${y0}" y2="${y0}" class="cf-zero"/>
      <line class="cf-guide" y1="${T}" y2="${T + ih}" hidden/>
      <circle class="cf-selected" r="6" hidden/>
      ${xLabels}
    </svg>
    <div class="cf-tooltip" role="status" aria-live="polite" hidden></div>
    </div>`;
}
let cfChartGeom = null;

/* Tap/drag/hover/keyboard point inspection. The old chart only
   had an SVG <title> on transparent dots plus a :hover fill:
   iOS Safari shows the hover dot on tap but never the title, so
   no value appeared. Now Pointer Events (touch/mouse/pen) select
   the nearest month and a persistent HTML label shows month +
   exact balance, clamped inside the chart. touch-action:pan-y
   (CSS) keeps vertical page scroll; horizontal drags scrub.
   View-swipe already excludes #cf-chart/svg starts. */
function wireCashFlowChart(points, currency) {
  const wrap = document.querySelector("#cf-chart .cf-chart-wrap");
  if (!wrap || !cfChartGeom || !points.length) return;
  const svg = wrap.querySelector(".cf-svg");
  const tip = wrap.querySelector(".cf-tooltip");
  const guide = svg.querySelector(".cf-guide");
  const dot = svg.querySelector(".cf-selected");
  const geom = cfChartGeom;
  const key = cfAccountId + "|" + cfFrom + "|" + cfTo;
  if (key !== cfChartKey) { cfChartKey = key; cfSelectedIdx = null; }
  function show(i) {
    i = Math.max(0, Math.min(points.length - 1, i));
    cfSelectedIdx = i;
    const p = points[i];
    guide.removeAttribute("hidden");
    guide.setAttribute("x1", geom.xs[i]);
    guide.setAttribute("x2", geom.xs[i]);
    dot.removeAttribute("hidden");
    dot.setAttribute("cx", geom.xs[i]);
    dot.setAttribute("cy", geom.ys[i]);
    tip.textContent = p.label + " · " + fmt(p.cents, currency);
    tip.hidden = false;
    const rect = svg.getBoundingClientRect();
    const px = geom.xs[i] / geom.W * rect.width;
    const py = geom.ys[i] / geom.H * rect.height;
    const pos = cfTooltipPos(px, py, rect.width, rect.height,
      tip.offsetWidth, tip.offsetHeight);
    tip.style.left = pos.left + "px";
    tip.style.top = pos.top + "px";
  }
  function selectAt(clientX) {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const vx = (clientX - rect.left) / rect.width * geom.W;
    show(cfNearestIndex(geom.xs, vx));
  }
  let dragging = false;
  svg.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    dragging = true;
    try { svg.setPointerCapture(e.pointerId); } catch (_) {}
    selectAt(e.clientX);
  });
  svg.addEventListener("pointermove", (e) => {
    if (dragging || e.pointerType === "mouse") selectAt(e.clientX);
  });
  const endDrag = () => { dragging = false; };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
  svg.addEventListener("keydown", (e) => {
    const cur = cfSelectedIdx === null ? points.length - 1 : cfSelectedIdx;
    let next = null;
    if (e.key === "ArrowLeft") next = cur - 1;
    else if (e.key === "ArrowRight") next = cur + 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = points.length - 1;
    if (next !== null) { e.preventDefault(); show(next); }
  });
  // Restore the selection across same-range re-renders.
  if (cfSelectedIdx !== null && cfSelectedIdx < points.length)
    show(cfSelectedIdx);
}

function recurringOccurrences(item, fromISO, toISO) {
  const dates = [];
  let d = new Date(item.nextDate + "T00:00:00");
  const end = new Date(toISO + "T00:00:00");
  let guard = 0;
  while (d <= end && guard++ < 500) {
    const iso = d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") +
      "-" + String(d.getDate()).padStart(2,"0");
    if (iso >= fromISO) dates.push(iso);
    if (item.frequency === "weekly") d.setDate(d.getDate() + 7);
    else if (item.frequency === "yearly") d.setFullYear(d.getFullYear() + 1);
    else d.setMonth(d.getMonth() + 1);
  }
  return dates;
}

function renderForecast() {
  const today = todayISO();
  const now = new Date();
  const agg = monthAggregate(monthKey(today));
  const spentMTD = agg.expenseBaseCents, incomeMTD = agg.incomeBaseCents;
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const pace = Math.round(spentMTD / now.getDate() * daysInMonth);
  let net = 0;
  for (const a of state.accounts) net += toBaseCents(a.balanceCents, a.currency) || 0;
  const horizons = [30, 60, 90].map((days) => {
    const end = new Date(now); end.setDate(end.getDate() + days);
    const endISO = end.getFullYear() + "-" + String(end.getMonth()+1).padStart(2,"0") +
      "-" + String(end.getDate()).padStart(2,"0");
    let delta = 0;
    for (const item of state.recurring) {
      if (item.active === false) continue;
      const base = toBaseCents(item.amountCents, item.currency) || 0;
      const count = recurringOccurrences(item, today, endISO).length;
      delta += (item.kind === "income" ? base : -base) * count;
    }
    return {days, delta, projected: net + delta};
  });
  $("#forecast-body").innerHTML = `
    <div class="cards">
      <div class="card"><div class="label">Month-end spend at current pace</div>
        <div class="value">${fmt(pace)}</div>
        <div class="sub">${fmt(spentMTD)} spent in ${now.getDate()} of ${daysInMonth} days</div></div>
      ${horizons.map((h) => `<div class="card">
        <div class="label">Net position in ${h.days} days (recurring only)</div>
        <div class="value ${h.projected < 0 ? "neg" : ""}">${fmt(h.projected)}</div>
        <div class="sub">${h.delta >= 0 ? "+" : "−"}${fmt(Math.abs(h.delta))} from recurring items</div></div>`).join("")}
    </div>
    <h2>Recurring items</h2>`;
  const recurringRowsHtml = state.recurring.map((r) => {
    const acc = accountById(r.accountId);
    return swipeWrap(`<div class="row swipe-inner"><div class="grow">
        <div class="title">${esc(r.name)}</div>
        <div class="meta">${esc(r.kind)} · ${esc(r.frequency)} · next ${esc(r.nextDate)}
          · ${esc(acc ? acc.name : "")} · ${esc(recordCategoryNameIn(state, r))}
          ${r.active === false ? " · paused" : ""}</div></div>
      <div class="amount ${r.kind === "income" ? "pos" : "neg"}">
        ${r.kind === "income" ? "+" : "−"}${fmt(r.amountCents, r.currency)}</div>
    </div>`, "edit-recurring", "delete-recurring", r.id, r.name);
  }).join("");
  $("#recurring-list").innerHTML = recurringRowsHtml
    ? '<div class="v2-card">' + recurringRowsHtml + "</div>"
    : '<p class="empty">No recurring items. Add salary, rent, subscriptions…</p>';
}

function renderSettings() {
  const sel = $("#base-currency");
  sel.innerHTML = CURRENCIES.map((c) =>
    `<option ${c === state.baseCurrency ? "selected" : ""}>${c}</option>`).join("");
  const rateRowsHtml = state.exchangeRates
    .slice().sort((a, b) => a.currency.localeCompare(b.currency))
    .map((r) => swipeWrap(`<div class="row swipe-inner"><div class="grow">
        <div class="title">1 ${esc(r.currency)} = ${r.rate} ${esc(r.baseCurrency)}</div>
        <div class="meta">as of ${esc(r.asOfDate)}</div></div>
    </div>`, "edit-rate", "delete-rate", r.id, r.currency + " rate")).join("");
  $("#rate-list").innerHTML = rateRowsHtml
    ? '<div class="v2-card">' + rateRowsHtml + "</div>"
    : '<p class="empty">No rates yet.</p>';
  const monthCount = Object.keys(state.months).length;
  $("#storage-info").textContent = mode === "demo"
    ? "Demo mode: data in this browser's localStorage only."
    : "Drive folder \u201c" + DRIVE_FOLDER_NAME + "\u201d: index " +
      DATA_FILE_NAME + " + " + monthCount +
      " month file(s) (" + FILE_PREFIX + "-YYYY-MM.json), loaded on demand" +
      (driveMeta ? " · index version " + driveMeta.version : "");
  $("#reload-btn").disabled = mode === "demo";
  renderCategorySettings();
}

/* ---------------- category management + migration ----------------
   Settings > Categories: rename (id stable, history follows with
   no month rewrite), merge (month files rewritten in batches),
   delete (unused only), add. The one-time schema-3 migration
   rewrites legacy category name strings to categoryId in every
   month file, in batches with progress; dual-read keeps the app
   correct if it is cancelled/interrupted and it resumes next load. */
let catRewriteCancel = false;
function catProgressOverlay(title, unit) {
  let el = $("#cat-progress-overlay");
  if (!el) {
    el = document.createElement("div");
    el.id = "cat-progress-overlay";
    el.className = "cat-progress-overlay";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.innerHTML = '<div class="cat-progress-card">' +
      '<h2 class="cat-progress-title"></h2>' +
      '<p class="cat-progress-text"></p>' +
      '<div class="cat-progress-track"><div class="cat-progress-fill"></div></div>' +
      '<p class="hint">Keep the app open. You can cancel and finish ' +
      'later — records stay readable either way.</p>' +
      '<button type="button" class="cat-progress-cancel">Cancel</button></div>';
    document.body.appendChild(el);
    el.querySelector(".cat-progress-cancel").onclick = () => {
      catRewriteCancel = true;
      el.querySelector(".cat-progress-text").textContent =
        "Cancelling after the current batch…";
    };
  }
  catRewriteCancel = false;
  el.querySelector(".cat-progress-title").textContent = title;
  el.querySelector(".cat-progress-cancel").disabled = false;
  el.hidden = false;
  return {
    update(done, total, label) {
      el.querySelector(".cat-progress-text").textContent =
        label + " " + done + " / " + total + " " + (unit || "month(s)");
      el.querySelector(".cat-progress-fill").style.width =
        (total ? Math.round(done / total * 100) : 100) + "%";
    },
    close() { el.hidden = true; }
  };
}

/* Convert one transaction to categoryId-only in place. */
function convertTxCategory(t) {
  t.categoryId = recordCategoryIdIn(state, t, true);
  delete t.category;
  return t;
}

/* Rewrite month files in batches. transform(txs) mutates records;
   each batch saves month file(s) first, then the index (existing
   save machinery, conflict-checked). Returns {done, cancelled}. */
async function rewriteMonthsBatched(monthKeys, title, transform) {
  const overlay = catProgressOverlay(title);
  let done = 0;
  try {
    for (let i = 0; i < monthKeys.length; i += 8) {
      if (catRewriteCancel) return {done, cancelled: true};
      const batch = monthKeys.slice(i, i + 8);
      for (const mk of batch) {
        const cached = await loadMonth(mk);
        transform(cached.transactions);
        dirtyMonths.add(mk);
        refreshMonthAggregates(mk);
      }
      indexDirty = true;
      if (mode === "demo") saveDemo();
      else if (!(await saveToDrive())) {
        throw new Error("Drive changed elsewhere — reload, then retry.");
      }
      done += batch.length;
      overlay.update(done, monthKeys.length, "Updated");
    }
    return {done, cancelled: false};
  } finally { overlay.close(); }
}

async function runCategoryMigration() {
  if (!state || state.categoryMigrationDone) return;
  const monthKeys = Object.keys(state.months || {}).sort()
    .filter((mk) => {
      const e = state.months[mk];
      return e && e.fileId && !e.needsRefill && (e.count || 0) > 0;
    });
  try {
    const res = await rewriteMonthsBatched(monthKeys,
      "Updating categories to IDs…",
      (txs) => txs.forEach(convertTxCategory));
    if (res.cancelled) {
      setStatus("Category update paused at " + res.done + "/" +
        monthKeys.length + " months — it resumes next time you open the app.");
      return;
    }
    state.categoryMigrationDone = true;
    indexDirty = true;
    if (mode === "demo") saveDemo();
    else await saveToDrive();
    setStatus("Categories updated to IDs (" + monthKeys.length +
      " month(s)). Rename them in Settings > Categories.");
    renderAll();
  } catch (err) {
    setStatus("Category update stopped: " + err.message +
      " It will resume next time you open the app.");
  }
}

function renderCategorySettings() {
  const host = $("#category-list");
  if (!host || !state) return;
  const usage = categoryUsage();
  const cats = knownCategoryList();
  host.innerHTML = cats.map((c) => {
    const u = usage[c.id];
    const depth = c.name.split(":").length - 1;
    const meta = u
      ? (u.hasCount ? u.count + " transaction(s)" : "in use") +
        (u.expense ? " · spent " + fmt(u.expense) : "")
      : "unused";
    return `<div class="cat-mgmt-row" style="padding-left:calc(.8rem + ${depth * 1.1}rem)">
      <div class="grow"><div class="title">${esc(c.name)}</div>
      <div class="meta">#${c.id} · ${esc(meta)}</div></div>
      <button type="button" class="small" data-action="rename-category" data-id="${c.id}">Rename</button>
      <button type="button" class="small" data-action="merge-category" data-id="${c.id}">Merge</button>
      <button type="button" class="small" data-action="delete-category" data-id="${c.id}">Delete</button>
    </div>`;
  }).join("") || '<p class="empty">No categories yet.</p>';
}

function categoryAddForm() {
  openForm("Add category", [
    {name: "name", label: "Name (use Parent:Child for a subcategory)",
     required: true, value: ""}
  ], (d) => {
    const name = cleanCategoryName(d.name);
    if (!name) throw new Error("Name is required.");
    if (findCategoryByNameIn(state, name))
      throw new Error("That category already exists.");
    ensureCategoryId(name);
    persist();
  });
}
function categoryRenameForm(cat) {
  if (!cat) return;
  openForm("Rename category", [
    {name: "name", label: "Name (subcategories follow a parent rename)",
     required: true, value: cat.name}
  ], (d) => {
    const renamed = renameCategoryInList(state.categories, cat.id, d.name);
    if (!renamed) throw new Error(
      "That name is empty or already used by another category.");
    state.categories = renamed;
    persist();
  });
}
function categoryMergeForm(cat) {
  if (!cat) return;
  const targets = knownCategoryList()
    .filter((c) => c.id !== cat.id &&
      !c.name.startsWith(cat.name + ":"))
    .map((c) => ({value: c.id, label: c.name}));
  if (!targets.length) { alert("No other category to merge into."); return; }
  openForm("Merge category", [
    {name: "targetId", label: "Merge “" + cat.name + "” into",
     type: "select", value: targets[0].value, options: targets}
  ], async (d) => {
    const target = categoryNameById(Number(d.targetId));
    if (!confirm("Merge “" + cat.name + "” into “" + target +
        "”? All its transactions move; subcategories move under “" +
        target + "” (merging where they already exist).")) return;
    await mergeCategory(cat.id, Number(d.targetId));
  });
}
async function mergeCategory(fromId, toId) {
  const plan = mergeCategoryPlan(state.categories, fromId, toId);
  if (!plan) { alert("That merge is not possible."); return; }
  const mapped = new Set(Object.keys(plan.mapping).map(Number));
  // Months to rewrite: those whose aggregates mention a mapped id;
  // if counts are incomplete (pre-migration), rewrite every month.
  const allMonths = Object.keys(state.months || {}).sort()
    .filter((mk) => state.months[mk] && state.months[mk].fileId &&
      !state.months[mk].needsRefill);
  const countsComplete = allMonths.every((mk) =>
    state.months[mk].categoryTxCounts);
  const monthKeys = countsComplete ? allMonths.filter((mk) => {
    const e = state.months[mk];
    return [...mapped].some((id) =>
      (e.categoryTxCounts || {})[id] ||
      (e.categoryExpenseBaseCents || {})[id]);
  }) : allMonths;
  // Source categories stay until the rewrite completes, so an
  // interrupted merge still displays every record correctly.
  const res = await rewriteMonthsBatched(monthKeys,
    "Merging categories…", (txs) => {
      for (const t of txs) {
        const id = recordCategoryIdIn(state, t, true);
        t.categoryId = plan.mapping[id] ?? id;
        delete t.category;
      }
    });
  if (res.cancelled) {
    setStatus("Merge paused — run Merge again to finish it.");
    renderAll();
    return;
  }
  for (const [id, name] of Object.entries(plan.renames)) {
    const c = state.categories.find((x) => x.id === Number(id));
    if (c) c.name = name;
  }
  state.categories = state.categories
    .filter((c) => !plan.removeIds.includes(c.id));
  for (const r of [...(state.budgets || []), ...(state.recurring || [])]) {
    const id = recordCategoryIdIn(state, r, true);
    r.categoryId = plan.mapping[id] ?? id;
    delete r.category;
  }
  persist();
  if (mode !== "demo") await saveToDrive();
}
function categoryDelete(cat) {
  if (!cat) return;
  const usage = categoryUsage()[cat.id];
  const children = state.categories.some(
    (c) => c.name.startsWith(cat.name + ":"));
  const referenced = [...(state.budgets || []), ...(state.recurring || [])]
    .some((r) => recordCategoryIdIn(state, r, false) === cat.id);
  if (children) {
    alert("“" + cat.name + "” has subcategories — merge or delete those first.");
    return;
  }
  if ((usage && (usage.count > 0 || usage.expense !== 0)) || referenced) {
    alert("“" + cat.name + "” is in use — merge it into another " +
      "category instead of deleting.");
    return;
  }
  if (!state.categoryMigrationDone && mode !== "demo") {
    alert("Wait for the category update to finish before deleting.");
    return;
  }
  if (!confirm("Delete unused category “" + cat.name + "”?")) return;
  state.categories = state.categories.filter((c) => c.id !== cat.id);
  persist();
}

function renderAll() {
  if (!state) return;
  // Isolate each tab: one tab throwing must not leave later tabs blank.
  for (const render of [renderOverview, renderTransactions, renderAccounts,
      renderRegister, renderReports, renderCashFlow,
      renderForecast, renderSettings]) {
    try { render(); }
    catch (e) { console.error(render.name, e); }
  }
  fitAllSelects();
}

/* ---------------- forms ---------------- */

/* Category combobox (2026-12-31): replaces the native datalist,
   whose tiny corner triangle was easy to miss and which only ever
   showed matches for the current text. Clicking the field or its
   chevron opens the FULL category list (hierarchical order,
   subcategories indented) in a scrollable panel; typing filters by
   substring; a brand-new category can still be typed and saved
   as-is. Used by the transaction and recurring forms. */
/* cat-combo:start (pure helpers, unit-tested under node) */
function filterCategories(cats, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return cats.slice();
  return cats.filter((c) => c.toLowerCase().includes(q));
}
/* cat-combo:end */
function wireCategoryCombos(form, dialog) {
  form.querySelectorAll(".cat-combo").forEach((combo) => {
    const input = combo.querySelector(".cat-combo-input");
    const btn = combo.querySelector(".cat-combo-btn");
    const panel = combo.querySelector(".cat-combo-panel");
    const all = knownCategoryList();
    let items = [];
    let active = -1;
    let suppressOpen = false; // choose() refocus/dispatch must not reopen
    let panelPointer = false; // mouse down in panel (incl. its
    // scrollbar, Windows) must not blur-close the list
    let lastChooseAt = 0;
    const isOpen = () => !panel.hidden;
    const renderItems = () => {
      const current = input.value.trim();
      panel.innerHTML = items.length ? items.map((c, i) => {
        const depth = c.name.split(":").length - 1;
        const cls = "cat-combo-item" + (depth ? " is-sub" : " is-parent") +
          (c.name === current ? " is-current" : "") +
          (i === active ? " is-active" : "");
        return `<div class="${cls}" role="option" id="cat-opt-${i}"` +
          ` aria-selected="${c.name === current}" data-index="${i}" data-id="${c.id}"` +
          ` style="padding-left:calc(.8rem + ${depth * 1.1}rem)">` +
          `<span class="cat-combo-name">${esc(c.name)}</span>` +
          (c.name === current ? `<span class="cat-combo-check">✓</span>` : "") +
          `</div>`;
      }).join("") :
        `<div class="cat-combo-empty">No match — saving keeps ` +
        `“${esc(input.value.trim())}” as a new category.</div>`;
      input.setAttribute("aria-activedescendant",
        active >= 0 ? "cat-opt-" + active : "");
    };
    const scrollActiveIntoView = () => {
      const el = panel.querySelector(".is-active") ||
        panel.querySelector(".is-current");
      if (!el) { panel.scrollTop = 0; return; }
      panel.scrollTop = Math.max(0,
        el.offsetTop - panel.clientHeight / 2 + el.offsetHeight / 2);
    };
    const place = () => {
      // Below the field, flipping above when the dialog bottom
      // (Note + buttons, bottom-sheet on phones) leaves too little
      // room; height clamps to the space actually available.
      const r = input.getBoundingClientRect();
      const d = dialog.getBoundingClientRect();
      const desired = Math.min(280, window.innerHeight * 0.4);
      const below = Math.min(d.bottom, window.innerHeight) - r.bottom - 10;
      const above = r.top - Math.max(d.top, 0) - 10;
      const flip = below < desired && above > below;
      combo.classList.toggle("flip", flip);
      panel.style.maxHeight =
        Math.max(120, Math.min(desired, flip ? above : below)) + "px";
    };
    const open = (filterByText) => {
      items = filterByText
        ? all.filter((c) => !input.value.trim() ||
            c.name.toLowerCase().includes(input.value.trim().toLowerCase()))
        : all.slice();
      active = items.findIndex((c) => c.name === input.value.trim());
      panel.hidden = false;
      combo.classList.add("open");
      input.setAttribute("aria-expanded", "true");
      renderItems();
      place();
      scrollActiveIntoView();
    };
    const close = () => {
      panel.hidden = true;
      combo.classList.remove("open");
      input.setAttribute("aria-expanded", "false");
      active = -1;
    };
    const choose = (i) => {
      if (i < 0 || i >= items.length) return;
      input.value = items[i].name;
      input.dataset.categoryId = items[i].id;
      suppressOpen = true;
      input.dispatchEvent(new Event("input", {bubbles: true}));
      input.dispatchEvent(new Event("change", {bubbles: true}));
      input.focus({preventScroll: true});
      suppressOpen = false;
      lastChooseAt = Date.now();
      close();
    };
    const setActive = (i) => {
      if (!items.length) return;
      active = (i + items.length) % items.length;
      renderItems();
      const el = panel.querySelector(".is-active");
      if (el) {
        if (el.offsetTop < panel.scrollTop)
          panel.scrollTop = el.offsetTop;
        else if (el.offsetTop + el.offsetHeight >
                 panel.scrollTop + panel.clientHeight)
          panel.scrollTop = el.offsetTop + el.offsetHeight -
            panel.clientHeight;
      }
    };
    input.addEventListener("focus", () => { if (!suppressOpen) open(false); });
    input.addEventListener("click", () => {
      // The combo sits inside a <label>: a click on a panel item
      // can forward a synthetic click to this input, which must
      // not reopen the list choose() just closed.
      if (Date.now() - lastChooseAt < 400) return;
      if (!isOpen()) open(false);
    });
    input.addEventListener("input", () => {
      if (input.dataset.categoryId &&
          categoryNameById(Number(input.dataset.categoryId)) !==
            input.value.trim())
        delete input.dataset.categoryId;
      if (!suppressOpen) open(true);
    });
    btn.addEventListener("pointerdown", (e) => e.preventDefault());
    btn.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (isOpen()) close();
      else { input.focus({preventScroll: true}); open(false); }
    });
    panel.addEventListener("pointerdown", (e) => {
      // Keep focus in the input (no blur/scroll jump); selection
      // happens on click so touch scrolling the list still works.
      // Any panel pointerdown (item, empty area, or the Windows
      // scrollbar) flags panelPointer so the resulting blur does
      // not focusout-close the list mid-click/drag.
      panelPointer = true;
      if (e.target.closest(".cat-combo-item")) e.preventDefault();
    });
    const endPanelPointer = () => {
      if (!panelPointer) return;
      panelPointer = false;
      // Scrollbar/empty-area clicks blurred the input; restore
      // focus (without reopening/re-rendering) so typing and
      // keyboard selection keep working.
      if (isOpen() && document.activeElement !== input) {
        suppressOpen = true;
        input.focus({preventScroll: true});
        suppressOpen = false;
      }
    };
    document.addEventListener("pointerup", endPanelPointer);
    document.addEventListener("pointercancel", endPanelPointer);
    panel.addEventListener("click", (e) => {
      // preventDefault stops the wrapping <label> forwarding a
      // synthetic click to the input; stopPropagation keeps the
      // click from ever reaching dialog/global handlers. Selecting
      // must only close the panel, never submit/close the dialog.
      e.preventDefault();
      e.stopPropagation();
      const el = e.target.closest(".cat-combo-item");
      if (el) choose(Number(el.dataset.index));
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!isOpen()) open(false);
        else setActive(active + (e.key === "ArrowDown" ? 1 : -1));
      } else if (e.key === "Enter" && isOpen() && active >= 0) {
        e.preventDefault(); e.stopPropagation();
        choose(active);
      } else if (e.key === "Escape" && isOpen()) {
        e.preventDefault(); e.stopPropagation();
        close();
      }
    });
    combo.addEventListener("focusout", (e) => {
      if (panelPointer) return;
      if (!combo.contains(e.relatedTarget)) close();
    });
    const onDocPointer = (e) => {
      if (isOpen() && !combo.contains(e.target)) close();
    };
    document.addEventListener("pointerdown", onDocPointer, true);
    const onCancel = (e) => {
      // Esc with the list open closes only the list, not the dialog.
      if (isOpen()) { e.preventDefault(); close(); }
    };
    dialog.addEventListener("cancel", onCancel);
    dialog.addEventListener("close", () => {
      close();
      document.removeEventListener("pointerup", endPanelPointer);
      document.removeEventListener("pointercancel", endPanelPointer);
      document.removeEventListener("pointerdown", onDocPointer, true);
      dialog.removeEventListener("cancel", onCancel);
    }, {once: true});
  });
}

/* fields: [{name,label,type,value,options,step,required,hint}] type:
   text|number|date|month|select|textarea|checkbox|category
   (category = combobox with the full scrollable category list) */
function openForm(title, fields, onSubmit, onOpen) {
  $("#form-title").textContent = title;
  $("#form-error").textContent = "";
  const fieldHtml = (f) => {
    const attrs = ` data-field="${f.name}"${f.hidden ? " hidden" : ""}`;
    if (f.type === "select") {
      return `<label${attrs}>${esc(f.label)}<select name="${f.name}">
        ${f.options.map((o) => {
          const v = typeof o === "object" ? o.value : o;
          const label = typeof o === "object" ? o.label : o;
          return `<option value="${esc(v)}" ${String(v) === String(f.value) ? "selected" : ""}>${esc(label)}</option>`;
        }).join("")}</select></label>`;
    }
    if (f.type === "checkbox") {
      return `<label${attrs}><input type="checkbox" name="${f.name}" ${f.value ? "checked" : ""}>
        ${esc(f.label)}</label>`;
    }
    if (f.type === "textarea") {
      return `<label${attrs}>${esc(f.label)}<textarea name="${f.name}" rows="2">${esc(f.value || "")}</textarea></label>`;
    }
    const inputHtml = `<input name="${f.name}" type="${f.type || "text"}"
        value="${esc(f.value ?? "")}" ${f.step ? `step="${f.step}"` : ""}
        ${f.refillValue ? `data-refill="${esc(f.refillValue)}"` : ""}
        ${f.required ? "required" : ""}>`;
    if (f.type === "category") {
      // Custom combobox (wireCategoryCombos): text input + clear
      // chevron button + full scrollable list panel. Free text is
      // kept, so a new category can still be typed and saved.
      return `<label${attrs}>${esc(f.label)}${f.hint ? ` <span class="hint">${esc(f.hint)}</span>` : ""}
      <span class="cat-combo">
        <input name="${f.name}" type="text" class="cat-combo-input"
          value="${esc(f.value ?? "")}" autocomplete="off"
          ${f.categoryId != null ? `data-category-id="${f.categoryId}"` : ""}
          role="combobox" aria-expanded="false" aria-haspopup="listbox"
          aria-controls="cat-combo-list" aria-autocomplete="list">
        <button type="button" class="cat-combo-btn" tabindex="-1"
          aria-label="Show all categories"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></button>
        <span class="cat-combo-panel" id="cat-combo-list" role="listbox"
          aria-label="Categories" hidden></span>
      </span></label>`;
    }
    if (f.type === "date") {
      // Native date pickers offer Reset/Clear, which blanks the field;
      // a required date must never be blank, so offer Today instead
      // and refill its default if it is cleared (wired below).
      return `<label${attrs}>${esc(f.label)}${f.hint ? ` <span class="hint">${esc(f.hint)}</span>` : ""}
      <span class="date-input-row">${inputHtml}<button type="button" class="small today-btn" data-today-btn title="Set to today">Today</button></span></label>`;
    }
    return `<label${attrs}>${esc(f.label)}${f.hint ? ` <span class="hint">${esc(f.hint)}</span>` : ""}
      ${inputHtml}</label>`;
  };
  // Consecutive fields sharing rowGroup render on one row.
  let fieldsHtml = "";
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.rowGroup) {
      const group = [f];
      while (i + 1 < fields.length && fields[i + 1].rowGroup === f.rowGroup) {
        group.push(fields[++i]);
      }
      fieldsHtml += `<div class="form-row">${group.map(fieldHtml).join("")}</div>`;
    } else fieldsHtml += fieldHtml(f);
  }
  $("#form-fields").innerHTML = fieldsHtml;
  const dialog = $("#form-dialog");
  const form = $("#form");
  wireCategoryCombos(form, dialog);
  // Date fields: cleared/reset -> field default (Add transaction:
  // picker-derived date; others: today), never blank; Today button
  // always jumps to the actual today.
  form.querySelectorAll('input[type="date"]').forEach((inp) => {
    const refillToday = () => {
      if (!inp.value) {
        inp.value = inp.dataset.refill || todayISO();
        inp.dispatchEvent(new Event("change", {bubbles: true}));
      }
    };
    inp.addEventListener("change", refillToday);
    inp.addEventListener("blur", refillToday);
  });
  form.querySelectorAll("[data-today-btn]").forEach((btn) => {
    btn.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      const inp = btn.parentElement.querySelector('input[type="date"]');
      if (inp) {
        inp.value = todayISO();
        inp.dispatchEvent(new Event("change", {bubbles: true}));
      }
    };
  });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    const catInput = form.querySelector(".cat-combo-input");
    if (catInput && catInput.dataset.categoryId)
      data.categoryId = catInput.dataset.categoryId;
    try {
      await onSubmit(data);
      dialog.close();
    } catch (err) {
      $("#form-error").textContent = err.message;
    }
  };
  $("#form-cancel").onclick = () => dialog.close();
  dialog.showModal();
  fitAllSelects();
  // No default focus in any add/edit dialog: showModal() natively
  // focuses the first field (highlight + keyboard popup). Park focus
  // on the dialog itself; the user taps the field they want.
  dialog.tabIndex = -1;
  dialog.focus({preventScroll: true});
  if (onOpen) onOpen(form);
}

const accountOptions = (selected) => orderedAccounts().map((a) =>
  ({value: a.id, label: a.name + " (" + a.currency + ")"}));
const currencyOptions = () => CURRENCIES.slice();

function txForm(existing, prefillAccountId) {
  // Register's Add passes its account so the form starts on it
  // (currency follows the account). Every Add entry point defaults
  // the date from the selected month picker (defaultTxDate); Edit
  // keeps the transaction's own date. Saving sets the shared month
  // to the transaction's month and re-renders, staying in Register.
  const addDefaultDate = existing ? null : defaultTxDate();
  const t = existing || {kind: "expense", date: addDefaultDate, categoryId: defaultCategoryId(),
    accountId: (accountById(prefillAccountId) && prefillAccountId) ||
      (state.accounts[0] && state.accounts[0].id)};
  const acc = accountById(t.accountId) || state.accounts[0];
  const enteredCurrency = t.currency || (acc && acc.currency) ||
    state.baseCurrency;
  openForm(existing ? "Edit transaction" : "Add transaction", [
    {name: "kind", label: "Type", type: "select", value: t.kind,
     options: ["expense", "income", "transfer"], rowGroup: "type-date"},
    {name: "date", label: "Date", type: "date", value: t.date, required: true,
     refillValue: addDefaultDate, rowGroup: "type-date"},
    {name: "currency", label: "Currency", type: "select",
     value: enteredCurrency, options: currencyOptions(),
     rowGroup: "currency-amount"},
    {name: "amount", label: "Amount", type: "number",
     step: "0.01", required: true, rowGroup: "currency-amount",
     value: t.originalAmountCents != null ? (t.originalAmountCents / 100) : ""},
    {name: "rateToAccount", label: "Rate: 1 entered = ? account currency (blank = auto from rates)",
     type: "number", step: "any",
     hidden: enteredCurrency === state.baseCurrency,
     value: t.rateToAccount && t.currency !== (acc && acc.currency) ? t.rateToAccount : ""},
    {name: "accountId", label: "Account", type: "select",
     value: t.accountId, options: accountOptions()},
    {name: "counterAccountId", label: "To account",
     type: "select", value: t.counterAccountId ?? "",
     hidden: t.kind !== "transfer",
     options: [{value: "", label: "—"}, ...accountOptions()]},
    {name: "counterAmount", label: "Amount arriving in destination currency (blank = same)",
     type: "number", step: "0.01", hidden: t.kind !== "transfer",
     value: t.counterAmountCents != null ? t.counterAmountCents / 100 : ""},
    {name: "category", label: "Category", type: "category",
     value: txCategoryName(t), categoryId: txCategoryId(t, true)},
    {name: "note", label: "Note", value: t.note || ""}
  ], async (d) => {
    const account = accountById(Number(d.accountId));
    if (!account) throw new Error("Choose an account first (add one in Accounts).");
    const originalAmountCents = parseMoney(d.amount);
    if (!(originalAmountCents > 0)) throw new Error("Amount must be positive.");
    const entered = d.currency;
    let rateToAccount = parseFloat(d.rateToAccount);
    if (!Number.isFinite(rateToAccount) || rateToAccount <= 0) {
      if (entered === account.currency) rateToAccount = 1;
      else {
        const rIn = rateToBase(entered), rAcc = rateToBase(account.currency);
        if (rIn === null || rAcc === null) {
          throw new Error("No exchange rate for " + entered + " or " +
            account.currency + " — enter a rate manually or add one in Settings.");
        }
        rateToAccount = rIn / rAcc;
      }
    }
    const amountCents = Math.round(originalAmountCents * rateToAccount);
    const rBase = rateToBase(entered);
    const baseAmountCents = rBase === null
      ? Math.round(amountCents * (rateToBase(account.currency) || 1))
      : Math.round(originalAmountCents * rBase);
    let counterAccountId = null, counterAmountCents = null;
    if (d.kind === "transfer") {
      counterAccountId = Number(d.counterAccountId) || null;
      if (!counterAccountId || counterAccountId === account.id) {
        throw new Error("Transfer needs a different destination account.");
      }
      counterAmountCents = d.counterAmount
        ? parseMoney(d.counterAmount) : amountCents;
      if (!(counterAmountCents > 0)) throw new Error("Destination amount must be positive.");
    }
    const record = {
      id: existing ? existing.id : state.nextTransactionId,
      accountId: account.id, kind: d.kind, amountCents,
      originalAmountCents, currency: entered, rateToAccount,
      rateToBase: rBase ?? 1, rateDate: d.date,
      baseAmountCents, baseCurrency: state.baseCurrency,
      counterAccountId, counterAmountCents,
      categoryId: d.categoryId &&
        categoryNameById(Number(d.categoryId)) === (d.category || "").trim()
        ? Number(d.categoryId) : ensureCategoryId(d.category || "Other"),
      date: d.date, note: d.note || ""
    };
    // Load the destination month (and the source month on a cross-month
    // edit) before mutating, so saving never clobbers unloaded records.
    const targetMonth = monthKeyOf(record.date);
    const sourceMonth = existing ? monthKeyOf(existing.date) : targetMonth;
    await ensureMonths([sourceMonth, targetMonth]);
    const monthsTx = {};
    for (const mk of [sourceMonth, targetMonth]) {
      monthsTx[mk] = monthCache.get(mk).transactions;
    }
    const affected = moveTransaction(monthsTx, record);
    // categoryId already resolved/created above.
    if (!existing) state.nextTransactionId++;
    setSharedMonth(targetMonth);
    persist(affected);
  }, (form) => {
    // No-autofocus is handled centrally in openForm (dialog focused).
    const show = (name, visible) => {
      const el = form.querySelector(`[data-field="${name}"]`);
      if (el) el.hidden = !visible;
    };
    const kindEl = form.elements.namedItem("kind");
    const currencyEl = form.elements.namedItem("currency");
    const sync = () => {
      // Rate only for non-base (non-HKD) entered currency; destination
      // fields only for transfers.
      show("rateToAccount", currencyEl.value !== state.baseCurrency);
      const isTransfer = kindEl.value === "transfer";
      show("counterAccountId", isTransfer);
      show("counterAmount", isTransfer);
    };
    kindEl.addEventListener("change", sync);
    currencyEl.addEventListener("change", sync);
    sync();
  });
}

function accountForm(existing) {
  const a = existing || {type: "bank", currency: state.baseCurrency,
    openingBalanceCents: 0};
  openForm(existing ? "Edit account" : "Add account", [
    {name: "name", label: "Name", value: a.name || "", required: true},
    {name: "type", label: "Type", type: "select", value: a.type,
     options: ["cash", "credit", "bank"]},
    {name: "currency", label: "Currency", type: "select", value: a.currency,
     options: currencyOptions()},
    {name: "opening", label: "Opening balance (credit: negative = amount owed)",
     type: "number", step: "0.01", value: (a.openingBalanceCents || 0) / 100},
    {name: "creditLimit", label: "Credit limit (optional)", type: "number",
     step: "0.01", value: a.creditLimitCents != null ? a.creditLimitCents / 100 : ""},
    {name: "statementDay", label: "Statement day 1–31 (optional)", type: "number",
     value: a.statementDay ?? ""},
    {name: "dueDay", label: "Payment due day 1–31 (optional)", type: "number",
     value: a.dueDay ?? ""}
  ], (d) => {
    if (!d.name.trim()) throw new Error("Name is required.");
    const day = (v) => {
      const n = parseInt(v, 10);
      return Number.isInteger(n) && n >= 1 && n <= 31 ? n : null;
    };
    const record = {
      id: existing ? existing.id : nextId(state.accounts),
      name: d.name.trim(), type: d.type, currency: d.currency,
      sortOrder: existing && existing.type === d.type
        ? existing.sortOrder : nextAccountSortOrder(d.type),
      openingBalanceCents: parseMoney(d.opening) || 0,
      balanceCents: 0,
      creditLimitCents: d.creditLimit ? parseMoney(d.creditLimit) : null,
      statementDay: day(d.statementDay), dueDay: day(d.dueDay),
      lastReconciledDate: existing ? existing.lastReconciledDate : null
    };
    if (existing) Object.assign(existing, record);
    else state.accounts.push(record);
    persist();
  });
}

function reconcileForm(account) {
  openForm("Balance " + account.name, [
    {name: "statement", label: "Statement balance in " + account.currency +
       " (credit: negative = owed; app shows " +
       fmt(account.balanceCents, account.currency) + ")",
     type: "number", step: "0.01", required: true,
     value: account.balanceCents / 100},
    {name: "date", label: "Date", type: "date", value: todayISO(), required: true}
  ], async (d) => {
    const statementCents = parseMoney(d.statement);
    if (!Number.isFinite(statementCents)) throw new Error("Enter the statement balance.");
    const diff = statementCents - account.balanceCents;
    account.lastReconciledDate = d.date;
    if (diff !== 0) {
      const mk = monthKeyOf(d.date);
      await loadMonth(mk);
      monthCache.get(mk).transactions.push({
        id: state.nextTransactionId++, accountId: account.id,
        kind: "adjustment", amountCents: diff, // signed
        originalAmountCents: Math.abs(diff), currency: account.currency,
        rateToAccount: 1, rateToBase: rateToBase(account.currency) ?? 1,
        rateDate: d.date,
        baseAmountCents: Math.abs(toBaseCents(diff, account.currency) ?? diff),
        baseCurrency: state.baseCurrency,
        counterAccountId: null, counterAmountCents: null,
        categoryId: ensureCategoryId("Reconciliation"), date: d.date,
        note: "Balancing adjustment to statement " + fmt(statementCents, account.currency)
      });
      persist([mk]);
    } else {
      persist();
    }
  });
}

function recurringForm(existing) {
  const r = existing || {kind: "expense", frequency: "monthly",
    currency: state.baseCurrency, nextDate: todayISO(),
    categoryId: defaultCategoryId(),
    accountId: state.accounts[0] && state.accounts[0].id, active: true};
  openForm(existing ? "Edit recurring item" : "Add recurring item", [
    {name: "name", label: "Name", value: r.name || "", required: true},
    {name: "kind", label: "Type", type: "select", value: r.kind,
     options: ["expense", "income"]},
    {name: "amount", label: "Amount", type: "number", step: "0.01",
     required: true, value: r.amountCents ? r.amountCents / 100 : ""},
    {name: "currency", label: "Currency", type: "select", value: r.currency,
     options: currencyOptions()},
    {name: "accountId", label: "Account", type: "select", value: r.accountId,
     options: accountOptions()},
    {name: "category", label: "Category", type: "category",
     value: recordCategoryNameIn(state, r),
     categoryId: recordCategoryIdIn(state, r, true)},
    {name: "frequency", label: "Frequency", type: "select", value: r.frequency,
     options: ["weekly", "monthly", "yearly"]},
    {name: "nextDate", label: "Next date", type: "date", value: r.nextDate, required: true},
    {name: "active", label: "Active", type: "checkbox", value: r.active !== false}
  ], (d) => {
    const amountCents = parseMoney(d.amount);
    if (!(amountCents > 0)) throw new Error("Amount must be positive.");
    const record = {
      id: existing ? existing.id : nextId(state.recurring),
      name: d.name.trim(), kind: d.kind, amountCents, currency: d.currency,
      accountId: Number(d.accountId),
      categoryId: d.categoryId &&
        categoryNameById(Number(d.categoryId)) === (d.category || "").trim()
        ? Number(d.categoryId) : ensureCategoryId(d.category || "Other"),
      frequency: d.frequency, nextDate: d.nextDate, active: !!d.active
    };
    if (existing) Object.assign(existing, record);
    else state.recurring.push(record);
    persist();
  });
}

/* Latest rate from XE (xe.com currency converter). The converter
   page shows e.g. "1.00 GBP = 10.02292410 HKD" (mid-market rate).
   Browsers usually cannot read xe.com cross-origin (CORS / bot
   protection), so the button tries a direct fetch+parse first and,
   on any failure, opens the XE converter for the pair in a new tab
   for the rate to be copied in manually. No other rate source is
   substituted. The form is never auto-saved. */
function xeConverterUrl(from, to) {
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return null;
  return "https://www.xe.com/currencyconverter/convert/?Amount=1" +
    "&From=" + from + "&To=" + to;
}
function parseXeRate(text, from, to) {
  if (!text) return null;
  const plain = String(text).replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const m = plain.match(new RegExp(
    "1(?:\\.0+)?\\s*" + from + "\\s*=\\s*([0-9][0-9,]*\\.?[0-9]*)\\s*" + to));
  if (!m) return null;
  const rate = parseFloat(m[1].replace(/,/g, ""));
  return rate > 0 ? rate : null;
}
async function fetchXeRate(from, to) {
  const url = xeConverterUrl(from, to);
  if (!url) throw new Error("Invalid currency code.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(url, {signal: ctrl.signal});
    if (!resp.ok) throw new Error("XE returned " + resp.status);
    const rate = parseXeRate(await resp.text(), from, to);
    if (!rate) throw new Error("Rate not found on XE page.");
    return rate;
  } finally { clearTimeout(timer); }
}

function rateForm(existingRate) {
  openForm("Add / update exchange rate", [
    {name: "currency", label: "Foreign currency", type: "select",
     value: existingRate ? existingRate.currency : "USD",
     options: currencyOptions()},
    {name: "rate", label: "1 unit = ? " + state.baseCurrency, type: "number",
     step: "any", required: true,
     value: existingRate ? existingRate.rate : ""},
    {name: "asOfDate", label: "As of date", type: "date",
     value: existingRate ? existingRate.asOfDate : todayISO(),
     required: true}
  ], (d) => {
    const rate = parseFloat(d.rate);
    if (!(rate > 0)) throw new Error("Rate must be positive.");
    if (d.currency === state.baseCurrency) {
      throw new Error("Base currency rate is always 1.");
    }
    const existing = state.exchangeRates.find((r) =>
      r.currency === d.currency && r.baseCurrency === state.baseCurrency &&
      r.asOfDate === d.asOfDate);
    if (existing) existing.rate = rate;
    else state.exchangeRates.push({
      id: nextId(state.exchangeRates), currency: d.currency,
      baseCurrency: state.baseCurrency, rate, asOfDate: d.asOfDate});
    persist();
  }, (form) => {
    // "Get latest from XE" beside the rate field.
    const currencyEl = form.querySelector('[name="currency"]');
    const rateEl = form.querySelector('[name="rate"]');
    const dateEl = form.querySelector('[name="asOfDate"]');
    const row = document.createElement("div");
    row.className = "xe-row";
    row.innerHTML = '<button type="button" id="xe-rate-btn">' +
      "Get latest from XE</button>" +
      '<span class="hint" id="xe-rate-msg" role="status"></span>';
    rateEl.closest("label").after(row);
    const btn = row.querySelector("#xe-rate-btn");
    const msg = row.querySelector("#xe-rate-msg");
    const refreshDisabled = () => {
      const isBase = currencyEl.value === state.baseCurrency;
      btn.disabled = isBase;
      if (isBase) {
        msg.textContent = state.baseCurrency +
          " is the base currency; its rate is always 1.";
      } else if (msg.dataset.state !== "done") msg.textContent = "";
    };
    currencyEl.addEventListener("change", () => {
      delete msg.dataset.state; refreshDisabled();
    });
    refreshDisabled();
    btn.onclick = async () => {
      const from = currencyEl.value, to = state.baseCurrency;
      const url = xeConverterUrl(from, to);
      if (!url) { msg.textContent = "Invalid currency code."; return; }
      // Pre-open a tab synchronously (popup blockers reject
      // window.open after an async fetch); close it if the direct
      // fetch works, otherwise point it at the XE converter.
      let tab = null;
      try { tab = window.open("about:blank", "_blank"); } catch (e) { /* ignore */ }
      btn.disabled = true;
      const label = btn.textContent;
      btn.textContent = "Getting latest…";
      msg.textContent = "";
      try {
        const rate = await fetchXeRate(from, to);
        if (tab) tab.close();
        rateEl.value = String(rate);
        dateEl.value = todayISO();
        msg.dataset.state = "done";
        msg.textContent = "Latest XE mid-market rate filled " +
          "(1 " + from + " = " + rate + " " + to +
          "). Review, then Save.";
      } catch (err) {
        // XE blocks direct reading from this origin: open its
        // converter for this pair and let the rate be copied in.
        if (tab) { try { tab.location.href = url; } catch (e) { tab = null; } }
        msg.innerHTML = "XE blocks direct reading here, so its " +
          "converter was " + (tab ? "opened in a new tab" :
            'blocked as a popup — <a href="' + url +
            '" target="_blank" rel="noopener">open it here</a>') +
          ": copy the \"1 " + from + " = … " + to +
          "\" mid-market rate into the rate field.";
      } finally {
        btn.textContent = label;
        refreshDisabled();
      }
    };
  });
}

/* ---------------- CSV import ----------------
   Old records may arrive as CSV from another app/bank. Import appends to
   current data (never wipes), creates missing accounts, and skips exact
   duplicates. Headers are auto-detected in English or Chinese. */
/* csv-import:start (pure helpers, unit-tested under node) */

function parseCSV(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  // Detect delimiter from the first line (outside quotes): , ; or tab.
  let delim = ",", best = -1;
  const firstLine = src.split(/\r\n|\r|\n/, 1)[0] || "";
  for (const cand of [",", ";", "\t"]) {
    let count = 0, inQ = false;
    for (const ch of firstLine) {
      if (ch === '"') inQ = !inQ;
      else if (ch === cand && !inQ) count++;
    }
    if (count > best) { best = count; delim = cand; }
  }
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field); field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

const CSV_HEADER_ALIASES = {
  date: ["date", "transactiondate", "txndate", "日期", "交易日期", "記賬日期", "记账日期"],
  amount: ["amount", "value", "total", "金額", "金额", "交易金額", "交易金额", "總額", "总额"],
  expenseAmount: ["expense", "expenseamount", "支出", "支出金額", "支出金额", "花費", "花费"],
  incomeAmount: ["income", "incomeamount", "收入", "收入金額", "收入金额"],
  debit: ["debit", "withdrawal", "moneyout", "借方", "支出款項", "提款", "扣賬", "扣账"],
  credit: ["credit", "deposit", "moneyin", "貸方", "贷方", "存入", "入賬", "入账", "存款"],
  category: ["category", "分類", "分类", "類別", "类别"],
  account: ["account", "accountname", "賬戶", "帐户", "帳戶", "账户", "戶口", "户头", "戶頭"],
  counterAccount: ["toaccount", "destinationaccount", "counteraccount",
    "對方賬戶", "对方账户", "轉入賬戶", "转入账户", "目標賬戶", "目标账户"],
  note: ["note", "notes", "description", "memo", "remark", "remarks",
    "備註", "备注", "描述", "說明", "说明", "摘要", "詳情", "详情"],
  payee: ["payee", "merchant", "商戶", "商户", "收款人", "付款人"],
  type: ["type", "kind", "transactiontype", "類型", "类型", "種類", "种类",
    "收支類型", "收支类型", "交易類型", "交易类型"],
  currency: ["currency", "貨幣", "货币", "幣種", "币种"],
  scheduled: ["scheduled", "schedule", "定期", "排程"]
};

function normalizeCsvHeader(h) {
  return String(h ?? "").replace(/^\uFEFF/, "").trim().toLowerCase()
    .replace(/[\s_\-./()（）:：]+/g, "");
}

/* Returns {field: columnIndex} or throws listing the headers found. */
function detectCsvColumns(headerRow) {
  const cols = {};
  headerRow.forEach((h, i) => {
    const norm = normalizeCsvHeader(h);
    if (!norm) return;
    for (const [field, aliases] of Object.entries(CSV_HEADER_ALIASES)) {
      if (cols[field] === undefined && aliases.includes(norm)) {
        cols[field] = i;
        break;
      }
    }
  });
  const hasAmount = ["amount", "expenseAmount", "incomeAmount", "debit", "credit"]
    .some((f) => cols[f] !== undefined);
  if (cols.date === undefined || !hasAmount) {
    throw new Error("Unrecognized CSV headers: " +
      headerRow.map((h) => String(h).trim()).filter(Boolean).join(" | ") +
      ". Need at least a date column (date/日期) and an amount column " +
      "(amount/金額, or 支出/收入, or debit/credit).");
  }
  return cols;
}

/* Signed cents or null. Handles $/HK$/codes, commas, (1,234.50), 1234- . */
function parseCsvAmount(cell) {
  let s = String(cell ?? "").trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/．/g, ".").replace(/，/g, ",");
  if (!s || s === "-" || s === "—") return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (/-\s*$/.test(s)) { negative = true; s = s.replace(/-\s*$/, ""); }
  s = s.replace(/^(HK\$|US\$|AU\$|NT\$|RMB|CNY|HKD|USD|JPY|EUR|GBP|[$€£¥￥])\s*/i, "")
       .replace(/\s*(HKD|USD|CNY|JPY|EUR|GBP|AUD|CAD|SGD|TWD|KRW|THB|元|圓|円)$/i, "")
       .replace(/,/g, "").replace(/\s+/g, "");
  if (/^-/.test(s)) { negative = true; s = s.slice(1); }
  if (/^\+/.test(s)) s = s.slice(1);
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const cents = Math.round(parseFloat(s) * 100);
  return negative ? -cents : cents;
}

/* YYYY-MM-DD / YYYY/MM/DD / DD/MM/YYYY / DD-MM-YYYY (+ optional time) -> ISO. */
function parseCsvDate(cell) {
  const s = String(cell ?? "").trim();
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/) ||
            s.match(/^(\d{4})(\d{2})(\d{2})(?:\D|$)/);
  let y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    const m2 = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?:\D|$)/);
    if (!m2) return null;
    d = +m2[1]; mo = +m2[2]; y = +m2[3];
    if (y < 100) y += 2000;
  }
  if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 ||
      dt.getUTCDate() !== d) return null;
  return y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}

function parseCsvKind(cell) {
  const s = String(cell ?? "").trim().toLowerCase();
  if (!s) return null;
  // Legacy export vocabulary (e.g. Transactions_*.csv): "Transfer Out" is
  // an expense, "Withdrawal" is income, and a transfer is two rows —
  // "Transfer" (+amount into Account, Category "[source]") paired with
  // "Transfer In" (-amount out of Account, Category "[destination]").
  if (s === "transfer out") return "expense";
  if (s === "withdrawal") return "income";
  if (s === "transfer in") return "transfer-leg";
  if (["expense", "exp", "debit", "out", "支出", "消費", "消费", "花費", "花费"].includes(s)) return "expense";
  if (["income", "inc", "credit", "in", "收入", "入賬", "入账", "存入"].includes(s)) return "income";
  if (["transfer", "轉賬", "转帐", "轉帳", "转账", "轉移", "转移", "調撥", "调拨"].includes(s)) return "transfer";
  return "unknown";
}

/* Account type/currency inference for legacy account names, used only
   when an import creates the account: "Cash" is cash, names containing
   Taiwan hold TWD cash, and card-style suffixed names are credit
   cards. Anything else defaults to a bank account. */
function inferLegacyAccount(name, baseCurrency) {
  const n = String(name || "").trim();
  if (/taiwan/i.test(n)) return {type: "cash", currency: "TWD"};
  if (/^cash$/i.test(n)) return {type: "cash", currency: baseCurrency};
  if (/^zv\./i.test(n) || /\.(m|v)$/i.test(n))
    return {type: "credit", currency: baseCurrency};
  return {type: "bank", currency: baseCurrency};
}

function parseCsvCurrency(cell) {
  const s = String(cell ?? "").trim().toUpperCase();
  if (!s) return null;
  if (s === "HK$" || s === "港幣" || s === "港币") return "HKD";
  if (s === "US$" || s === "美元") return "USD";
  if (s === "RMB" || s === "人民幣" || s === "人民币") return "CNY";
  if (s === "日圓" || s === "日元" || s === "円") return "JPY";
  const code = s.match(/[A-Z]{3}/);
  return code ? code[0] : null;
}

/* Month keys touched by CSV rows (parseable dates), so monthly storage
   only loads/saves those months. */
function csvAffectedMonths(rows) {
  if (!rows.length) return [];
  const cols = detectCsvColumns(rows[0]);
  const months = new Set();
  for (const row of rows.slice(1)) {
    const date = parseCsvDate(String(row[cols.date] ?? "").trim());
    if (date) months.add(date.slice(0, 7));
  }
  return [...months].sort();
}

/* Append CSV rows to `data` (mutated). Returns summary counts.
   rateLookup(currency) -> base-per-unit rate or null (1 for base).
   allocateId() supplies transaction ids; defaults to max+1 in `data`. */
function importCsvRows(data, rows, rateLookup, allocateId) {
  if (!rows.length) throw new Error("CSV file is empty.");
  const cols = detectCsvColumns(rows[0]);
  const summary = {imported: 0, skippedDuplicates: 0, skippedZero: 0,
    skippedTransferLegs: 0, failed: 0, createdAccounts: []};
  const cell = (row, field) =>
    cols[field] === undefined ? "" : String(row[cols[field]] ?? "").trim();

  const findOrCreateAccount = (name, currency) => {
    const clean = (name || "").trim() || "Imported";
    let acc = data.accounts.find((a) =>
      a.name.trim().toLowerCase() === clean.toLowerCase());
    if (!acc) {
      const inferred = inferLegacyAccount(clean, data.baseCurrency);
      acc = {id: nextId(data.accounts), name: clean, type: inferred.type,
        currency: currency || inferred.currency, openingBalanceCents: 0,
        balanceCents: 0, creditLimitCents: null, statementDay: null,
        dueDay: null, lastReconciledDate: null};
      data.accounts.push(acc);
      summary.createdAccounts.push(clean);
    }
    return acc;
  };

  // Legacy transfer pairing: index "Transfer In" legs by
  // date|source|destination so the matching "Transfer" row can recover
  // the source-side amount (differs from the destination amount when
  // the two accounts use different currencies).
  const bracketName = (s) => {
    const m = String(s || "").trim().match(/^\[(.+)\]$/);
    return m ? m[1].trim() : null;
  };
  const transferLegs = new Map();
  for (const row of rows.slice(1)) {
    if (parseCsvKind(cell(row, "type")) !== "transfer-leg") continue;
    const dest = bracketName(cell(row, "category"));
    const date = parseCsvDate(cell(row, "date"));
    const amt = parseCsvAmount(cell(row, "amount"));
    if (!dest || !date || amt === null) continue;
    const key = [date, cell(row, "account").toLowerCase(),
      dest.toLowerCase()].join("|");
    if (!transferLegs.has(key)) transferLegs.set(key, []);
    transferLegs.get(key).push(Math.abs(amt));
  }

  if (!Array.isArray(data.categories)) data.categories = [];
  if (!data.nextCategoryId) data.nextCategoryId =
    data.categories.reduce((m, c) => Math.max(m, c.id || 0), 0) + 1;
  const dupKey = (date, accountId, amountCents, categoryId, note) =>
    [date, accountId, amountCents, categoryId, note].join("|");
  // Multiset dedupe: identical rows can be legitimate repeats (two same
  // lunches), so a row is a duplicate only beyond the count already held.
  const seen = new Map();
  for (const t of data.transactions) {
    const k = dupKey(t.date, t.accountId, t.amountCents,
      recordCategoryIdIn(data, t, true), t.note || "");
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  const rowSeen = new Map();
  const isDuplicate = (key) => {
    const n = (rowSeen.get(key) || 0) + 1;
    rowSeen.set(key, n);
    return n <= (seen.get(key) || 0);
  };

  for (const row of rows.slice(1)) {
    try {
      const date = parseCsvDate(cell(row, "date"));
      if (!date) { summary.failed++; continue; }

      // Resolve kind + signed amount from whichever columns exist.
      let kind = parseCsvKind(cell(row, "type"));
      if (kind === "unknown") { summary.failed++; continue; }
      if (kind === "transfer-leg") { summary.skippedTransferLegs++; continue; }
      let signed = null;
      const debit = parseCsvAmount(cell(row, "debit"));
      const credit = parseCsvAmount(cell(row, "credit"));
      const expCol = parseCsvAmount(cell(row, "expenseAmount"));
      const incCol = parseCsvAmount(cell(row, "incomeAmount"));
      if (debit !== null && debit !== 0) { signed = -Math.abs(debit); kind = kind || "expense"; }
      else if (credit !== null && credit !== 0) { signed = Math.abs(credit); kind = kind || "income"; }
      else if (expCol !== null && expCol !== 0) { signed = -Math.abs(expCol); kind = kind || "expense"; }
      else if (incCol !== null && incCol !== 0) { signed = Math.abs(incCol); kind = kind || "income"; }
      else {
        signed = parseCsvAmount(cell(row, "amount"));
        if (signed === null) { summary.failed++; continue; }
        if (signed === 0) { summary.skippedZero++; continue; }
        kind = kind || (signed < 0 ? "expense" : "income");
      }
      if (signed === null) { summary.failed++; continue; }
      if (signed === 0) { summary.skippedZero++; continue; }
      const originalAmountCents = Math.abs(signed);

      const rowCurrency = parseCsvCurrency(cell(row, "currency"));
      const note = cell(row, "note").replace(/\\n/g, "\n");
      const scheduled = cell(row, "scheduled") || null;
      // Category may be hierarchical ("Food:Lunch"); kept verbatim,
      // reports roll subcategories up to the part before ":".
      let category = cell(row, "category") || "Other";

      // Legacy transfer row: Account is the destination (+amount in its
      // currency), Category "[source]" names the source account. The
      // paired "Transfer In" leg carries the source-side amount.
      const legacySource = kind === "transfer" ? bracketName(category) : null;
      if (legacySource) {
        const dest = findOrCreateAccount(cell(row, "account"), rowCurrency);
        const source = findOrCreateAccount(legacySource, null);
        if (source.id === dest.id) { summary.failed++; continue; }
        const legKey = [date, legacySource.toLowerCase(),
          dest.name.toLowerCase()].join("|");
        const legs = transferLegs.get(legKey) || [];
        const sourceAmountCents = legs.length ? legs.shift()
          : (source.currency === dest.currency ? originalAmountCents : null);
        if (sourceAmountCents === null) { summary.failed++; continue; }
        category = "Transfer";
        const categoryId = ensureCategoryIn(data, category);
        const key = dupKey(date, source.id, sourceAmountCents, categoryId, note);
        if (isDuplicate(key)) { summary.skippedDuplicates++; continue; }
        const rBase = rateLookup(source.currency);
        data.transactions.push({
          id: allocateId ? allocateId() : nextId(data.transactions),
          accountId: source.id, kind,
          amountCents: sourceAmountCents,
          originalAmountCents: sourceAmountCents,
          currency: source.currency, rateToAccount: 1,
          rateToBase: rBase ?? 1, rateDate: date,
          baseAmountCents: Math.round(sourceAmountCents * (rBase ?? 1)),
          baseCurrency: data.baseCurrency,
          counterAccountId: dest.id,
          counterAmountCents: originalAmountCents,
          categoryId, date, note, scheduled
        });
        summary.imported++;
        continue;
      }

      const account = findOrCreateAccount(cell(row, "account"), rowCurrency);
      const entered = rowCurrency || account.currency;

      // Convert entered -> account currency using stored rates if needed.
      let rateToAccount = 1;
      if (entered !== account.currency) {
        const rIn = rateLookup(entered), rAcc = rateLookup(account.currency);
        if (rIn === null || rAcc === null) { summary.failed++; continue; }
        rateToAccount = rIn / rAcc;
      }
      const amountCents = Math.round(originalAmountCents * rateToAccount);
      const rBase = rateLookup(entered);
      const baseAmountCents = rBase !== null
        ? Math.round(originalAmountCents * rBase)
        : Math.round(amountCents * (rateLookup(account.currency) ?? 1));

      let counterAccountId = null, counterAmountCents = null;
      if (kind === "transfer") {
        const counterName = cell(row, "counterAccount");
        if (!counterName ||
            counterName.toLowerCase() === account.name.toLowerCase()) {
          summary.failed++; continue;
        }
        const counter = findOrCreateAccount(counterName, entered);
        counterAccountId = counter.id;
        if (counter.currency === entered) counterAmountCents = originalAmountCents;
        else if (counter.currency === account.currency) counterAmountCents = amountCents;
        else {
          const rCounter = rateLookup(counter.currency);
          if (rBase === null || rCounter === null) { summary.failed++; continue; }
          counterAmountCents = Math.round(baseAmountCents / rCounter);
        }
      }

      const categoryId = ensureCategoryIn(data, category);
      const key = dupKey(date, account.id, amountCents, categoryId, note);
      if (isDuplicate(key)) { summary.skippedDuplicates++; continue; }

      data.transactions.push({
        id: allocateId ? allocateId() : nextId(data.transactions),
        accountId: account.id, kind,
        amountCents, originalAmountCents, currency: entered, rateToAccount,
        rateToBase: rBase ?? 1, rateDate: date, baseAmountCents,
        baseCurrency: data.baseCurrency, counterAccountId, counterAmountCents,
        categoryId, date, note, scheduled
      });
      summary.imported++;
    } catch {
      summary.failed++;
    }
  }
  return summary;
}
/* csv-import:end */

async function importCsvText(text) {
  const rows = parseCSV(text);
  const affected = csvAffectedMonths(rows);
  // Load only the months the CSV touches (for dedupe); other months are
  // neither downloaded nor rewritten.
  await ensureMonths(affected);
  const working = {
    baseCurrency: state.baseCurrency,
    accounts: state.accounts,
    categories: state.categories,
    nextCategoryId: state.nextCategoryId,
    transactions: affected.flatMap((mk) => monthCache.get(mk).transactions)
  };
  const summary = importCsvRows(working, rows, rateToBase,
    () => state.nextTransactionId++);
  state.nextCategoryId = working.nextCategoryId;
  for (const t of working.transactions) convertTxCategory(t);
  const byMonth = groupTransactionsByMonth(working.transactions);
  const changed = [];
  for (const mk of affected) {
    const txs = byMonth[mk] || [];
    if (txs.length !== monthCache.get(mk).transactions.length) changed.push(mk);
    monthCache.get(mk).transactions = txs;
  }
  persist(changed);
  const lines = [
    "CSV import finished:",
    "Imported: " + summary.imported,
    "Skipped duplicates: " + summary.skippedDuplicates,
    "Skipped zero-amount rows: " + summary.skippedZero,
    "Skipped paired transfer legs: " + summary.skippedTransferLegs,
    "Failed rows: " + summary.failed
  ];
  if (summary.createdAccounts.length) {
    lines.push("Created accounts: " + summary.createdAccounts.join(", "));
  }
  alert(lines.join("\n"));
  setStatus("CSV imported: " + summary.imported + " records");
}

/* JSON import replaces everything: split into monthly files, empty any
   month files the import no longer has, then save the new index. */
async function replaceAllData(raw) {
  const {index, monthsTx} = splitCombinedData(raw);
  const oldMonths = {...state.months};
  state = normalizeIndex(index);
  pruneUnusedBuiltinCategoriesIn(state, CATEGORIES);
  for (const [mk, entry] of Object.entries(oldMonths)) {
    if (!monthsTx[mk] && entry.fileId) {
      // Month dropped by the import: keep an empty file + zeroed entry
      // in cache so persist() empties it in Drive instead of orphaning
      // stale transactions.
      const prevMeta = (monthCache.get(mk) || {}).meta || null;
      monthCache.set(mk, {transactions: [], fileId: entry.fileId, meta: prevMeta});
      state.months[mk] = {fileId: entry.fileId, fileName: monthFileName(mk),
        ...computeMonthAggregates([], state.accounts, state.baseCurrency, rateToBase)};
    }
  }
  const changed = [];
  for (const [mk, txs] of Object.entries(monthsTx)) {
    const old = oldMonths[mk];
    const prevMeta = (monthCache.get(mk) || {}).meta || null;
    monthCache.set(mk, {transactions: txs,
      fileId: old ? old.fileId : null, meta: prevMeta});
    changed.push(mk);
  }
  for (const mk of Object.keys(oldMonths)) {
    if (!monthsTx[mk] && oldMonths[mk].fileId) changed.push(mk);
  }
  txMonth = monthKeyOf(todayISO());
  if (!monthCache.has(txMonth)) {
    monthCache.set(txMonth, {transactions: [], fileId: null, meta: null});
  }
  persist(changed);
}

/* Legacy exports may be Big5/GB-encoded rather than UTF-8; decode with
   fallbacks so Chinese notes survive import. */
async function readImportText(file) {
  const buf = await file.arrayBuffer();
  for (const enc of ["utf-8", "big5", "gb18030"]) {
    try {
      return new TextDecoder(enc, {fatal: true}).decode(buf);
    } catch { /* try next encoding */ }
  }
  return new TextDecoder("utf-8").decode(buf);
}

async function handleImportFile(file) {
  if (!file) return;
  try {
    const text = await readImportText(file);
    const isCsv = /\.csv$/i.test(file.name) ||
      !/^\s*[{[]/.test(text.replace(/^\uFEFF/, ""));
    if (isCsv) { await importCsvText(text); return; }
    const raw = JSON.parse(text);
    if (!Array.isArray(raw.accounts) || !Array.isArray(raw.transactions)) {
      throw new Error("Not a Money Expense Tracker export (missing accounts/transactions).");
    }
    if (!confirm("Replace current data with the imported file?")) return;
    await replaceAllData(raw);
    setStatus("Imported " + file.name);
  } catch (err) {
    alert("Import failed: " + err.message);
  }
}

/* ---------------- wiring ---------------- */

function showApp() {
  $("#signin-screen").hidden = true;
  $("#app").hidden = false;
  $("#demo-banner").hidden = mode !== "demo";
  document.body.classList.add("v2-app");
  v2InjectBottomNav();
  v2WireUiSwitch();
  const activeTab = document.querySelector("#tabs button.active");
  v2SyncBottomNav(activeTab ? activeTab.dataset.tab : "overview");
  renderAll();
}

function startDemo() {
  mode = "demo";
  const saved = localStorage.getItem(LS_DATA);
  const {index, monthsTx} = splitCombinedData(
    saved ? JSON.parse(saved) : EMPTY_DATA);
  state = normalizeIndex(index);
  monthCache = new Map(Object.entries(monthsTx).map(([mk, txs]) =>
    [mk, {transactions: txs, fileId: null, meta: null}]));
  txMonth = monthKeyOf(todayISO());
  if (!monthCache.has(txMonth)) {
    monthCache.set(txMonth, {transactions: [], fileId: null, meta: null});
  }
  setStatus("Demo mode · data in this browser only");
  saveDemo(); // persist schema-3 conversion of any legacy demo data
  showApp();
}

function handleItemAction(action, id, btn) {
  if (!state) return;
  if (overviewProtected && btn && btn.closest &&
      btn.closest("#tab-overview") &&
      (action === "edit-account" || action === "delete-account")) return;
  const confirmDelete = (what) => confirm("Delete this " + what + "?");
  /* Overview recent rows always belong to the current month, while
     txMonth tracks the shared Transactions/Register month (renderAll
     re-syncs it after renderOverview). Resolve the month from the
     row's tab instead of disturbing txMonth/sharedMonth. */
  const txActionMonth = btn && btn.closest && btn.closest("#tab-overview")
    ? monthKey(todayISO()) : txMonth;
  if (action === "edit-tx") {
    const txs = loadedTx(txActionMonth) || [];
    txForm(txs.find((t) => t.id === id));
  } else if (action === "delete-tx" && confirmDelete("transaction")) {
    const cached = monthCache.get(txActionMonth);
    if (cached) {
      cached.transactions = cached.transactions.filter((t) => t.id !== id);
      persist([txActionMonth]);
    }
  } else if (action === "open-register") {
    openRegister(id);
  } else if (action === "toggle-archived") {
    const type = btn.dataset.type;
    if (overviewArchivedExpanded.has(type)) {
      overviewArchivedExpanded.delete(type);
    } else overviewArchivedExpanded.add(type);
    renderOverview();
  } else if (action === "toggle-all-archived") {
    const types = ["cash", "credit", "bank"].filter((type) =>
      state.accounts.some((a) => a.type === type && /^z/i.test(a.name.trim())));
    const allExpanded = types.every((t) => overviewArchivedExpanded.has(t));
    overviewArchivedExpanded.clear();
    if (!allExpanded) types.forEach((t) => overviewArchivedExpanded.add(t));
    renderOverview();
  } else if (action === "repair-months") {
    repairMonthFilesAccess().catch((err) =>
      setStatus("Repair failed: " + err.message));
  } else if (action === "add-category") categoryAddForm();
  else if (action === "rename-category")
    categoryRenameForm(state.categories.find((c) => c.id === id));
  else if (action === "merge-category")
    categoryMergeForm(state.categories.find((c) => c.id === id));
  else if (action === "delete-category")
    categoryDelete(state.categories.find((c) => c.id === id));
  else if (action === "edit-account") accountForm(accountById(id));
  else if (action === "reconcile") reconcileForm(accountById(id));
  else if (action === "delete-account") {
    // Guard from index aggregates: no need to load every month.
    const txCount = Object.values(state.months).reduce(
      (n, entry) => n + ((entry.accountTxCounts || {})[id] || 0), 0);
    if (txCount > 0) {
      alert("This account has transactions — delete or move them first.");
    } else if (confirmDelete("account")) {
      state.accounts = state.accounts.filter((a) => a.id !== id); persist();
    }
  } else if (action === "edit-recurring") {
    recurringForm(state.recurring.find((r) => r.id === id));
  } else if (action === "delete-recurring" && confirmDelete("recurring item")) {
    state.recurring = state.recurring.filter((r) => r.id !== id); persist();
  } else if (action === "edit-rate") {
    rateForm(state.exchangeRates.find((r) => r.id === id));
  } else if (action === "delete-rate" && confirmDelete("rate")) {
    state.exchangeRates = state.exchangeRates.filter((r) => r.id !== id); persist();
  }
}

document.addEventListener("change", (e) => {
  if (e.target.id === "overview-protected") {
    overviewProtected = e.target.checked;
    renderOverview();
  } else if (e.target.id === "accounts-archived") {
    accountsShowArchived = e.target.checked;
    renderAccounts();
  }
});
let suppressSwipeClickUntil = 0;
document.addEventListener("click", (e) => {
  if (Date.now() < suppressSwipeClickUntil) return;
  const chip = e.target.closest("[data-v2-chip]");
  if (chip) {
    v2KindFilter = chip.dataset.v2Chip;
    renderTransactions();
    return;
  }
  const navBtn = e.target.closest("[data-v2-nav], [data-v2-tab]");
  if (navBtn) {
    v2CloseMore();
    const target = navBtn.dataset.v2Nav || navBtn.dataset.v2Tab;
    if (target === "add") { if (state) txForm(null); }
    else v2NavTo(target);
    return;
  }
  if (e.target.closest("[data-v2-add]")) {
    if (state) txForm(null);
    return;
  }
  if (e.target.closest("[data-v2-more]")) { v2ToggleMore(); return; }
  if (e.target.classList && e.target.classList.contains("v2-more-backdrop")) {
    v2CloseMore();
    return;
  }
  const btn = e.target.closest("[data-action]");
  if (!btn || !state) return;
  handleItemAction(btn.dataset.action, Number(btn.dataset.id), btn);
});

/* Swipe/drag left to delete. Pointer events cover touch + mouse;
   touch-action: pan-y keeps vertical scrolling native, and we only
   engage after clear horizontal movement. */
const SWIPE_DELETE_PX = 80;
function swipeShouldDelete(dx, width) {
  return dx <= -Math.min(SWIPE_DELETE_PX, Math.max(48, width * 0.35));
}
let swipeState = null;
document.addEventListener("pointerdown", (e) => {
  const wrap = e.target.closest(".swipe-wrap");
  if (!wrap || !state || (e.pointerType === "mouse" && e.button !== 0)) return;
  /* Protected mode blocks account edit/delete on Overview; recent
     transaction rows there stay swipe-deletable. */
  if (overviewProtected && wrap.closest("#tab-overview") &&
      wrap.dataset.deleteAction === "delete-account") return;
  swipeState = {wrap, inner: wrap.querySelector(".swipe-inner"),
    id: e.pointerId, startX: e.clientX, startY: e.clientY,
    dx: 0, engaged: false, dead: false};
});
document.addEventListener("pointermove", (e) => {
  const sw = swipeState;
  if (!sw || e.pointerId !== sw.id || sw.dead) return;
  const dx = e.clientX - sw.startX, dy = e.clientY - sw.startY;
  if (!sw.engaged) {
    if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) { sw.dead = true; return; }
    if (dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      sw.engaged = true;
      sw.inner.classList.add("swiping");
      try { sw.wrap.setPointerCapture(e.pointerId); } catch (_) {}
    } else return;
  }
  sw.dx = Math.max(-160, Math.min(0, dx));
  sw.inner.style.transform = "translateX(" + sw.dx + "px)";
  sw.wrap.classList.toggle("swipe-armed",
    swipeShouldDelete(sw.dx, sw.wrap.offsetWidth));
});
function endSwipe(e, cancelled) {
  const sw = swipeState;
  if (!sw || e.pointerId !== sw.id) return;
  swipeState = null;
  if (!sw.engaged) return;
  suppressSwipeClickUntil = Date.now() + 400;
  /* A long/fast row swipe is a pager gesture, not a delete
     (see viewSwipeOutcome); it must never delete, even at the
     last view where no next view exists. */
  const vs = viewSwipe;
  const pagerIntent = !!(vs && vs.id === e.pointerId &&
    (vs.pagerLatched || viewSwipeOutcome(
      e.clientX - sw.startX, e.clientY - sw.startY,
      viewSwipeOpts(vs, e.clientX, performance.now())) === "next"));
  const shouldDelete = !cancelled && !pagerIntent &&
    swipeShouldDelete(sw.dx, sw.wrap.offsetWidth);
  const snapBack = () => {
    if (!sw.inner.isConnected) return;
    sw.inner.classList.remove("swiping");
    sw.inner.style.transform = "";
    sw.wrap.classList.remove("swipe-armed");
  };
  if (shouldDelete) {
    // Existing delete flow (confirm + guards) runs synchronously;
    // if cancelled/guarded, the row snaps back.
    handleItemAction(sw.wrap.dataset.deleteAction,
      Number(sw.wrap.dataset.id), sw.wrap);
  }
  snapBack();
}
document.addEventListener("pointerup", (e) => endSwipe(e, false));
document.addEventListener("pointercancel", (e) => endSwipe(e, true));

/* ---- Swipe left/right to change view (pager) ----
   Swipe left = next view, swipe right = previous view, in tab
   order, stopping at both ends (no wrap). Register counts as the
   Accounts position. The gesture works ANYWHERE on the main
   content — background, cards, summary hero, header and item
   rows — like a pager. Row swipe-left-to-delete survives by
   distance: releasing a row swipe in the delete zone (armed at
   ~80px, up to the pager threshold) deletes; continuing past
   the pager threshold (>=140px, >=35% of viewport width capped
   at 240px, or a fast flick >=120px at >=1px/ms) cancels the
   delete (row snaps back, disarmed) and pages instead. Row
   swipe-right pages with the normal 60px threshold. Buttons/
   inputs/selects, the drag handle, charts, horizontally
   scrolling areas and open dialogs/month picker/More sheet
   never start it; vertical movement cancels it, so page
   scrolling is untouched. touch-action:pan-y plus a
   non-passive touchmove preventDefault once horizontal keeps
   iOS Safari from treating the swipe as scroll/history as far
   as the web allows (the extreme screen edge may still trigger
   Safari's own back/forward gesture). The switch clicks the
   matching #tabs button, reusing the existing tab handler. */
/* view-swipe:start (pure helpers, unit-tested under node) */
const VIEW_SWIPE_ORDER = ["overview", "transactions", "accounts",
  "reports", "cashflow", "forecast", "settings"];
const VIEW_SWIPE_MIN_PX = 60;
const VIEW_SWIPE_ROW_LEFT_MIN_PX = 140;
const VIEW_SWIPE_ROW_LEFT_MAX_PX = 240;
const VIEW_SWIPE_FLICK_MIN_PX = 120;
const VIEW_SWIPE_FLICK_VELOCITY = 1.0; // px/ms, leftward magnitude
function viewSwipeRowLeftPagerPx(viewportWidth) {
  const w = Number(viewportWidth) > 0 ? Number(viewportWidth) : 390;
  return Math.min(VIEW_SWIPE_ROW_LEFT_MAX_PX,
    Math.max(VIEW_SWIPE_ROW_LEFT_MIN_PX, w * 0.35));
}
function viewSwipeIsPagerDx(dx, opts) {
  opts = opts || {};
  if (dx >= 0) return dx >= VIEW_SWIPE_MIN_PX;
  if (!opts.row) return dx <= -VIEW_SWIPE_MIN_PX;
  return dx <= -viewSwipeRowLeftPagerPx(opts.viewportWidth) ||
    (dx <= -VIEW_SWIPE_FLICK_MIN_PX &&
     (opts.velocity || 0) <= -VIEW_SWIPE_FLICK_VELOCITY);
}
function viewSwipeTarget(tab, dx, opts) {
  if (!viewSwipeIsPagerDx(dx, opts)) return null;
  const i = VIEW_SWIPE_ORDER.indexOf(
    tab === "register" ? "accounts" : tab);
  if (i < 0) return null;
  const j = i + (dx < 0 ? 1 : -1);
  return j >= 0 && j < VIEW_SWIPE_ORDER.length
    ? VIEW_SWIPE_ORDER[j] : null;
}
/* "next"/"prev" = pager intent (even at the ends, where no view
   changes — a long row swipe there must not fall through to
   delete); "delete-zone" = row swipe-left released short of the
   pager threshold; "none" = neither. */
function viewSwipeOutcome(dx, dy, opts) {
  if (viewSwipeClassify(dx, dy) === "vertical") return "none";
  if (viewSwipeIsPagerDx(dx, opts)) return dx < 0 ? "next" : "prev";
  if (opts && opts.row && dx <= -48) return "delete-zone";
  return "none";
}
function viewSwipeClassify(dx, dy) {
  if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx))
    return "vertical";
  if (Math.abs(dx) >= 18 && Math.abs(dx) > Math.abs(dy) * 1.8)
    return "horizontal";
  return "pending";
}
function viewSwipeStartAllowed(f) {
  /* Rows are allowed: distance arbitrates delete vs pager. */
  return !!(f && f.appVisible && !f.dialogOpen && !f.interactive &&
    !f.chart && !f.horizontalScroll && !f.hasSelection);
}
/* view-swipe:end */
let viewSwipe = null;
function viewSwipeCurrentTab() {
  const sec = document.querySelector(".tab.active");
  return sec ? sec.id.replace(/^tab-/, "") : null;
}
function viewSwipeInHScroll(el) {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 4) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === "auto" || ox === "scroll") return true;
    }
  }
  return false;
}
function viewSwipeVelocity(vs, x, t) {
  const samples = vs.samples || [];
  let first = null;
  for (const s of samples) if (s.t >= t - 120) { first = s; break; }
  if (first && t - first.t >= 30) return (x - first.x) / (t - first.t);
  const dt = t - vs.startT;
  return dt > 0 ? (x - vs.startX) / dt : 0;
}
function viewSwipeOpts(vs, x, t) {
  return {row: vs.row, viewportWidth: vs.viewportWidth,
    velocity: viewSwipeVelocity(vs, x, t)};
}
function viewSwipeCleanup(snap) {
  const vs = viewSwipe;
  viewSwipe = null;
  document.body.classList.remove("view-swiping");
  if (!vs || !vs.section) return;
  const sec = vs.section;
  if (snap && vs.engaged && sec.isConnected) {
    sec.classList.add("view-swipe-snap");
    sec.style.transform = "";
    sec.style.opacity = "";
    setTimeout(() => sec.classList.remove(
      "view-swipe-snap", "view-swipe-drag"), 220);
  } else {
    sec.classList.remove("view-swipe-snap", "view-swipe-drag");
    sec.style.transform = "";
    sec.style.opacity = "";
  }
}
document.addEventListener("pointerdown", (e) => {
  if (viewSwipe) { viewSwipeCleanup(true); return; } // 2nd finger
  if (!state || (e.pointerType === "mouse" && e.button !== 0)) return;
  const t = e.target;
  if (!t || !t.closest) return;
  const app = $("#app");
  const sel = window.getSelection && window.getSelection();
  const wrap = t.closest(".swipe-wrap");
  /* A row only needs the long-swipe arbitration when its
     swipe-left can actually delete; protected rows page at the
     normal threshold like background. */
  const rowDelete = !!wrap && !(overviewProtected && wrap.closest("#tab-overview") &&
        wrap.dataset.deleteAction === "delete-account");
  const act = t.closest("[data-action]");
  const allowed = viewSwipeStartAllowed({
    appVisible: !!(app && !app.hidden),
    dialogOpen: !!document.querySelector(
      "dialog[open], .v2-more-sheet:not([hidden])"),
    interactive: !!t.closest("button, input, select, textarea, a, " +
      "label, [contenteditable='true'], [data-drag-handle], " +
      "#tabs, .v2-bottom-nav, .v2-more-sheet, .v2-more-backdrop, " +
      "dialog") || !!(act && act !== wrap),
    chart: !!t.closest("#cf-chart, .cf-svg, .v2-donut, svg, canvas"),
    horizontalScroll: viewSwipeInHScroll(t),
    hasSelection: !!(sel && !sel.isCollapsed)
  });
  if (!allowed) return;
  viewSwipe = {id: e.pointerId, startX: e.clientX, startY: e.clientY,
    startT: performance.now(), dx: 0, engaged: false, pager: false,
    pagerLatched: false, row: rowDelete,
    viewportWidth: window.innerWidth || 390,
    samples: [{x: e.clientX, t: performance.now()}],
    section: document.querySelector(".tab.active")};
});
document.addEventListener("pointermove", (e) => {
  const vs = viewSwipe;
  if (!vs || e.pointerId !== vs.id) return;
  const now = performance.now();
  vs.samples.push({x: e.clientX, t: now});
  while (vs.samples.length > 2 && vs.samples[0].t < now - 150)
    vs.samples.shift();
  const dx = e.clientX - vs.startX, dy = e.clientY - vs.startY;
  const kind = viewSwipeClassify(dx, dy);
  if (!vs.engaged) {
    if (kind === "vertical") { viewSwipeCleanup(false); return; }
    if (kind !== "horizontal") return;
    vs.engaged = true;
    document.body.classList.add("view-swiping");
    if (vs.section) vs.section.classList.add("view-swipe-drag");
  }
  vs.dx = dx;
  vs.pager = viewSwipeIsPagerDx(dx, viewSwipeOpts(vs, e.clientX, now));
  if (vs.pager && !vs.pagerLatched) {
    vs.pagerLatched = true;
    /* Pager wins over row delete: cancel it and snap the row
       back disarmed, even if the finger later retreats into
       the delete zone before release. */
    const sw = swipeState;
    if (sw && sw.id === vs.id) {
      sw.dead = true;
      if (sw.inner) {
        sw.inner.classList.remove("swiping");
        sw.inner.style.transform = "";
      }
      if (sw.wrap) sw.wrap.classList.remove("swipe-armed");
    }
  }
  if (vs.section && vs.section.isConnected) {
    /* Follow the finger. In the row delete zone the row itself
       follows instead; past the pager threshold the section
       takes over from where the threshold was crossed. */
    let eff = dx;
    if (vs.row && dx < 0)
      eff = vs.pager ? Math.min(0, dx + VIEW_SWIPE_FLICK_MIN_PX) : 0;
    const shift = Math.max(-64, Math.min(64, eff * 0.35));
    vs.section.style.transform = "translateX(" + shift + "px)";
    vs.section.style.opacity =
      String(1 - Math.min(0.25, Math.abs(eff) / 480));
  }
});
/* Once a horizontal gesture is engaged, stop the browser from
   turning it into scroll / history navigation. */
document.addEventListener("touchmove", (e) => {
  if ((viewSwipe && viewSwipe.engaged) ||
      (swipeState && swipeState.engaged && !swipeState.dead))
    e.preventDefault();
}, {passive: false});
function endViewSwipe(e, cancelled) {
  const vs = viewSwipe;
  if (!vs || e.pointerId !== vs.id) return;
  const dx = e.clientX - vs.startX, dy = e.clientY - vs.startY;
  const target = !cancelled && vs.engaged &&
    viewSwipeClassify(dx, dy) !== "vertical"
    ? viewSwipeTarget(viewSwipeCurrentTab(), dx,
        viewSwipeOpts(vs, e.clientX, performance.now()))
    : null;
  if (vs.engaged) suppressSwipeClickUntil = Date.now() + 400;
  viewSwipeCleanup(!target);
  if (!target) return;
  const btn = document.querySelector(
    '#tabs [data-tab="' + target + '"]');
  if (!btn) return;
  btn.click();
  const sec = document.querySelector(".tab.active");
  if (sec) {
    const cls = dx < 0
      ? "view-enter-from-right" : "view-enter-from-left";
    sec.classList.add(cls);
    setTimeout(() => sec.classList.remove(cls), 280);
  }
}
document.addEventListener("pointerup", (e) => endViewSwipe(e, false));
document.addEventListener("pointercancel", (e) => endViewSwipe(e, true));

/* ---- Account drag-and-drop (Overview, Protected OFF only) ----
   Drag starts only from the ⠿ handle (touch-action:none), so row
   click-edit, swipe-delete and page scroll are never hijacked.
   A fixed-position ghost follows the pointer; the drop target is
   the group section under the pointer and the first row whose
   midpoint is below it (null = end of group, incl. empty groups).
   Esc / pointercancel / dropping outside a group = no change. */
let accountDrag = null;
function clearDropIndicators() {
  document.querySelectorAll(".drop-before, .drop-end, .drop-group")
    .forEach((el) => el.classList.remove(
      "drop-before", "drop-end", "drop-group"));
}
function accountDropTarget(x, y, dragId) {
  const el = document.elementFromPoint(x, y);
  const section = el && el.closest
    ? el.closest("[data-account-group]") : null;
  if (!section) return null;
  const rows = [...section.querySelectorAll("[data-account-row]")]
    .filter((r) => Number(r.dataset.id) !== dragId);
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (y < rect.top + rect.height / 2) {
      return {type: section.dataset.accountGroup,
        beforeId: Number(row.dataset.id), row, section};
    }
  }
  return {type: section.dataset.accountGroup, beforeId: null,
    row: null, section};
}
function endAccountDrag(cancelled) {
  const drag = accountDrag;
  if (!drag) return;
  accountDrag = null;
  if (drag.ghost) drag.ghost.remove();
  drag.wrap.classList.remove("drag-source");
  clearDropIndicators();
  suppressSwipeClickUntil = Date.now() + 400;
  if (!drag.engaged) return;
  if (!cancelled && drag.target &&
      applyAccountMove(state.accounts, drag.id, drag.target.type,
        drag.target.beforeId)) {
    persist(); // saves index (order + type) with conflict handling
  } else {
    renderOverview(); // snap back, nothing changed
  }
}
document.addEventListener("pointerdown", (e) => {
  const handle = e.target.closest
    ? e.target.closest("[data-drag-handle]") : null;
  if (!handle || !state || overviewProtected ||
      (e.pointerType === "mouse" && e.button !== 0)) return;
  const wrap = handle.closest("[data-account-row]");
  if (!wrap) return;
  e.preventDefault();
  e.stopPropagation(); // keep swipe-delete out of this gesture
  accountDrag = {id: Number(handle.dataset.dragHandle), wrap,
    pointerId: e.pointerId, startY: e.clientY, engaged: false,
    ghost: null, target: null};
}, true);
document.addEventListener("pointermove", (e) => {
  const drag = accountDrag;
  if (!drag || e.pointerId !== drag.pointerId) return;
  const dy = e.clientY - drag.startY;
  if (!drag.engaged) {
    if (Math.abs(dy) < 6) return;
    drag.engaged = true;
    const rect = drag.wrap.getBoundingClientRect();
    drag.ghost = drag.wrap.cloneNode(true);
    drag.ghost.classList.add("drag-ghost");
    drag.ghost.removeAttribute("data-account-row");
    Object.assign(drag.ghost.style, {left: rect.left + "px",
      top: rect.top + "px", width: rect.width + "px"});
    drag.ghostTop = rect.top;
    document.body.appendChild(drag.ghost);
    drag.wrap.classList.add("drag-source");
    try { drag.wrap.setPointerCapture(e.pointerId); } catch (_) {}
  }
  e.preventDefault();
  drag.ghost.style.top = (drag.ghostTop + dy) + "px";
  if (e.clientY < 70) window.scrollBy(0, -14);
  else if (e.clientY > window.innerHeight - 70) window.scrollBy(0, 14);
  drag.target = accountDropTarget(e.clientX, e.clientY, drag.id);
  clearDropIndicators();
  if (drag.target) {
    drag.target.section.classList.add("drop-group");
    if (drag.target.row) drag.target.row.classList.add("drop-before");
    else drag.target.section.classList.add("drop-end");
  }
});
document.addEventListener("pointerup", (e) => {
  if (accountDrag && e.pointerId === accountDrag.pointerId) {
    endAccountDrag(false);
  }
});
document.addEventListener("pointercancel", (e) => {
  if (accountDrag && e.pointerId === accountDrag.pointerId) {
    endAccountDrag(true);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (accountDrag) { endAccountDrag(true); return; }
    v2CloseMore();
  }
  const wrap = e.target.closest && e.target.closest(".swipe-wrap");
  if (!wrap || !state) return;
  if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      wrap.dataset.accountRow && !overviewProtected) {
    e.preventDefault();
    const acct = accountById(Number(wrap.dataset.id));
    const list = sortedAccounts(
      state.accounts.filter((a) => a.type === acct.type));
    const i = list.indexOf(acct);
    const beforeId = e.key === "ArrowUp"
      ? (list[i - 1] ? list[i - 1].id : acct.id)
      : (list[i + 2] ? list[i + 2].id : null);
    if (applyAccountMove(state.accounts, acct.id, acct.type, beforeId)) {
      persist();
      const row = document.querySelector(
        `[data-account-row][data-id="${acct.id}"]`);
      if (row) row.focus();
    }
    return;
  }
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    handleItemAction(wrap.dataset.action, Number(wrap.dataset.id), wrap);
  } else if (e.key === "Delete" || e.key === "Backspace") {
    e.preventDefault();
    if (overviewProtected && wrap.closest("#tab-overview") &&
        wrap.dataset.deleteAction === "delete-account") return;
    handleItemAction(wrap.dataset.deleteAction, Number(wrap.dataset.id), wrap);
  }
});

$("#tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tab]");
  if (!btn) return;
  document.querySelectorAll("#tabs button").forEach((b) =>
    b.classList.toggle("active", b === btn));
  document.querySelectorAll(".tab").forEach((s) =>
    s.classList.toggle("active", s.id === "tab-" + btn.dataset.tab));
  // The category filter only applies to Transactions; hide the bar on
  // other tabs. Hiding keeps the selected value for when you return.
  $("#category-bar").hidden = btn.dataset.tab !== "transactions";
  v2CloseMore();
  v2SyncBottomNav(btn.dataset.tab);
  // Overview always starts protected.
  if (btn.dataset.tab === "overview") overviewProtected = true;
  // Fresh render on entry so the tab reflects the latest loaded data.
  if (state) {
    const renders = {overview: renderOverview, transactions: renderTransactions,
      accounts: renderAccounts, reports: renderReports,
      cashflow: renderCashFlow,
      forecast: renderForecast, settings: renderSettings};
    try { renders[btn.dataset.tab]?.(); }
    catch (e) { console.error(btn.dataset.tab, e); }
  }
});
/* Header controls: force reload + day/night switch (all views,
   including the sign-in screen — header is outside #app). */
const LS_THEME = "met-theme";
function forceReloadUrl(href, token) {
  const url = new URL(href);
  url.searchParams.set("_r", String(token));
  url.hash = ""; // never carry an OAuth token fragment into a reload
  return url.toString();
}
$("#force-reload-btn").onclick = async (ev) => {
  // Robust force reload: unique token (timestamp + random, so
  // rapid taps never reuse a cached URL), remembered in
  // localStorage by the index.html loader so the OAuth return and
  // later relaunches keep the fresh asset URLs; Cache Storage and
  // any service worker cleared defensively; replace() so Back
  // cannot restore the stale page from bfcache/history. Other
  // params (ui/manual/demo) are kept; the OAuth redirect_uri is
  // origin + pathname only, so _r cannot break sign-in, and the
  // session token survives in sessionStorage. Note this beats
  // browser/CDN cache, not a build GitHub Pages has not deployed
  // yet (deploy lag is usually a few minutes after a push).
  const btn = ev.currentTarget;
  if (btn.disabled) return;
  btn.disabled = true;
  btn.classList.add("spinning");
  btn.setAttribute("aria-label", "Reloading");
  const status = $("#sync-status");
  if (status) status.textContent = "Reloading\u2026";
  const token = Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  try { localStorage.setItem("met-asset-bust", token); } catch (e) {}
  const cleanup = (async () => {
    try {
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch (e) { /* ignore */ }
    try {
      if (navigator.serviceWorker) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
    } catch (e) { /* ignore */ }
  })();
  // Never let cleanup block navigation for long.
  await Promise.race([cleanup,
    new Promise((r) => setTimeout(r, 800))]);
  location.replace(forceReloadUrl(location.href, token));
};
{ const bi = $("#build-info");
  if (bi) bi.textContent = "Build " + MET_BUILD; }
function applyTheme(theme, persist) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  const meta = document.getElementById("theme-color");
  if (meta) meta.content = theme === "dark" ? "#13131d" : "#f4f4f8";
  const btn = $("#theme-toggle-btn");
  const dark = theme === "dark";
  /* Icon is inline SVG in index.html; CSS shows sun in dark mode,
     moon in light mode (data-theme on <html>). */
  btn.title = dark ? "Switch to day mode" : "Switch to night mode";
  btn.setAttribute("aria-label", btn.title);
  btn.setAttribute("aria-pressed", String(dark));
  if (persist) {
    try { localStorage.setItem(LS_THEME, theme); } catch (e) { /* ignore */ }
  }
}
applyTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light", false);
$("#theme-toggle-btn").onclick = () =>
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
// Follow system changes only while the user has made no explicit choice.
if (window.matchMedia) {
  window.matchMedia("(prefers-color-scheme: dark)")
    .addEventListener?.("change", (e) => {
      let saved = null;
      try { saved = localStorage.getItem(LS_THEME); } catch (err) { /* ignore */ }
      if (saved !== "dark" && saved !== "light") {
        applyTheme(e.matches ? "dark" : "light", false);
      }
    });
}
$("#add-tx-btn").onclick = () => txForm(null);
$("#register-add-tx-btn").onclick = () => txForm(null, registerAccountId);
$("#add-account-btn").onclick = () => accountForm(null);
$("#add-recurring-btn").onclick = () => recurringForm(null);
$("#add-rate-btn").onclick = () => rateForm();
$("#tx-search").oninput = renderTransactions;
$("#tx-filter-account").onchange = renderTransactions;
$("#category-filter").onchange = () => {
  // Jump to Transactions so the category's records are what you see.
  document.querySelector('[data-tab="transactions"]').click();
  renderTransactions();
};
const shiftMonthKey = (mk, delta) => {
  const [y, m] = mk.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
};
const shiftTxMonth = (delta) => {
  setSharedMonth(shiftMonthKey(getSharedMonth(), delta));
  renderTransactions();
};
const shiftReportMonth = (delta) => {
  setSharedMonth(shiftMonthKey(getSharedMonth(), delta));
  renderReports();
};
$("#tx-month-prev").onclick = () => shiftTxMonth(-1);
$("#tx-month-next").onclick = () => shiftTxMonth(1);
$("#tx-month-prev-year").onclick = () => shiftTxMonth(-12);
$("#tx-month-next-year").onclick = () => shiftTxMonth(12);
$("#report-month-prev").onclick = () => shiftReportMonth(-1);
$("#report-month-next").onclick = () => shiftReportMonth(1);
$("#report-month-prev-year").onclick = () => shiftReportMonth(-12);
$("#report-month-next-year").onclick = () => shiftReportMonth(12);
const shiftAccountMonth = (delta) => {
  setSharedMonth(shiftMonthKey(getSharedMonth(), delta));
  renderAccounts(); // aggregates only; no month file download
};
$("#account-month-prev").onclick = () => shiftAccountMonth(-1);
$("#account-month-next").onclick = () => shiftAccountMonth(1);
$("#account-month-prev-year").onclick = () => shiftAccountMonth(-12);
$("#account-month-next-year").onclick = () => shiftAccountMonth(12);
$("#account-month").onchange = (e) => {
  if (!isMonthKey(e.target.value)) e.target.value = monthKeyOf(todayISO()); // reset/empty = this month
  setSharedMonth(e.target.value);
  renderAccounts();
};
$("#tx-month").onchange = (e) => {
  if (!isMonthKey(e.target.value)) e.target.value = monthKeyOf(todayISO()); // reset/empty = this month
  setSharedMonth(e.target.value);
  renderTransactions(); // loads that month on demand
};
$("#report-month").onchange = (e) => {
  if (!isMonthKey(e.target.value)) e.target.value = monthKeyOf(todayISO()); // reset/empty = this month
  setSharedMonth(e.target.value);
  renderReports();
};
$("#register-back").onclick = () =>
  document.querySelector('[data-tab="accounts"]').click();
$("#register-account").onchange = (e) => {
  registerAccountId = Number(e.target.value);
  renderRegister();
};
const shiftRegisterMonth = (delta) => {
  setSharedMonth(shiftMonthKey(getSharedMonth(), delta));
  renderRegister();
};
$("#register-month-prev").onclick = () => shiftRegisterMonth(-1);
$("#register-month-next").onclick = () => shiftRegisterMonth(1);
$("#register-month-prev-year").onclick = () => shiftRegisterMonth(-12);
$("#register-month-next-year").onclick = () => shiftRegisterMonth(12);
$("#register-month").onchange = (e) => {
  if (!isMonthKey(e.target.value)) e.target.value = monthKeyOf(todayISO()); // reset/empty = this month
  setSharedMonth(e.target.value);
  renderRegister();
};
$("#cf-account").onchange = (e) => { cfAccountId = e.target.value; renderCashFlow(); };
$("#cf-from").onchange = (e) => {
  if (!isMonthKey(e.target.value)) e.target.value = monthKeyOf(todayISO()); // reset/empty = this month
  cfFrom = e.target.value; cfRangeTouched = true; renderCashFlow();
};
$("#cf-to").onchange = (e) => {
  if (!isMonthKey(e.target.value)) e.target.value = monthKeyOf(todayISO()); // reset/empty = this month
  cfTo = e.target.value; cfRangeTouched = true; renderCashFlow();
};
document.querySelectorAll("[data-cf-preset]").forEach((btn) => {
  btn.onclick = () => {
    const currentMk = monthKey(todayISO());
    const preset = btn.dataset.cfPreset;
    if (preset === "all") {
      const d = cashFlowDefaultRange(state.months, currentMk);
      cfFrom = d.fromMk; cfTo = d.toMk;
    } else {
      cfTo = currentMk;
      cfFrom = shiftMonthKey(currentMk, -(Number(preset) - 1));
    }
    cfRangeTouched = true;
    renderCashFlow();
  };
});
$("#base-currency").onchange = async (e) => {
  // Base-currency aggregates are stored per month, so recompute them
  // all: this is the one settings change that loads every month.
  state.baseCurrency = e.target.value;
  try {
    await ensureMonths(Object.keys(state.months));
    for (const mk of Object.keys(state.months)) refreshMonthAggregates(mk);
  } catch (err) { setStatus("Could not recompute totals: " + err.message); }
  persist();
};

$("#export-btn").onclick = async () => {
  // Export is the combined old shape, so load every month first.
  setStatus("Loading all months for export…");
  try {
    await ensureMonths(Object.keys(state.months));
  } catch (err) {
    setStatus("Export failed: " + err.message);
    return;
  }
  const blob = new Blob([JSON.stringify(
    {exportedAt: new Date().toISOString(), app: "Money Expense Tracker",
     ...combinedData()},
    null, 2)], {type: "application/json"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = FILE_PREFIX + "-export.json";
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus("Exported all months");
};
$("#import-file").onchange = async (e) => {
  await handleImportFile(e.target.files[0]);
  e.target.value = "";
};
$("#import-csv-file").onchange = async (e) => {
  await handleImportFile(e.target.files[0]);
  e.target.value = "";
};
$("#save-btn").onclick = () => {
  if (mode === "demo") { saveDemo(); return; }
  clearTimeout(pendingSave);
  indexDirty = true;
  saveToDrive().catch((err) => setStatus("Save failed: " + err.message));
};
$("#reload-btn").onclick = () => {
  if (mode !== "demo") loadFromDrive().catch((err) =>
    setStatus("Reload failed: " + err.message));
};
$("#repair-btn").onclick = () =>
  repairMonthFilesAccess().catch((err) => {
    setStatus("Repair failed: " + err.message);
    alert("Repair failed: " + err.message);
  });
$("#conflict-reload").onclick = () =>
  loadFromDrive().catch((err) => setStatus("Reload failed: " + err.message));
$("#conflict-overwrite").onclick = () => {
  clearTimeout(pendingSave);
  saveToDrive(true).catch((err) => setStatus("Save failed: " + err.message));
};
$("#conflict-dismiss").onclick = () => { hideConflict();
  setStatus("Unsaved changes \u2014 will retry saving on your next change"); };


/* ---------------- custom month picker ----------------
   The native month picker (iOS especially) offers Reset, which
   blanks the field, and its label/behaviour cannot be changed.
   Month fields are therefore buttons (see installMonthFields)
   opening this themed picker instead: year stepper + 12-month
   grid, "This month" resets to the current month, Cancel/Done.
   Committing sets the button value
   and fires change, so shared-month sync, shift buttons and the
   Cash Flow range handlers all run exactly as before. A month
   value can never be blank: the adapter and every change handler
   fall back to the current month. */
/* month-picker:start (pure helpers, unit-tested under node) */
const currentMonthKey = () => todayISO().slice(0, 7);
const resolveMonthValue = (v) =>
  isMonthKey(v) ? v : currentMonthKey();
const resolveDateValue = (v) =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? v : todayISO();
const monthKeyParts = (mk) => {
  const [y, m] = resolveMonthValue(mk).split("-").map(Number);
  return {year: y, month: m};
};
const makeMonthKey = (year, month) =>
  year + "-" + String(month).padStart(2, "0");
/* month-picker:end */

let monthPickerTarget = null;   // month button being edited
let monthPickerPending = null;  // "YYYY-MM" highlighted in the grid
let monthPickerYear = null;     // year shown in the grid

function ensureMonthPickerDialog() {
  let dlg = $("#month-picker-dialog");
  if (dlg) return dlg;
  dlg = document.createElement("dialog");
  dlg.id = "month-picker-dialog";
  dlg.className = "month-picker";
  dlg.setAttribute("aria-label", "Choose month");
  dlg.innerHTML =
    '<div class="month-picker-head">' +
      '<button type="button" class="month-picker-year-btn" data-mp-year="-1" aria-label="Previous year">‹</button>' +
      '<span class="month-picker-year" aria-live="polite"></span>' +
      '<button type="button" class="month-picker-year-btn" data-mp-year="1" aria-label="Next year">›</button>' +
    '</div>' +
    '<div class="month-picker-grid" role="group" aria-label="Months"></div>' +
    '<div class="dialog-actions month-picker-actions">' +
      '<button type="button" class="month-picker-this">This month</button>' +
      '<span class="month-picker-spacer"></span>' +
      '<button type="button" class="month-picker-cancel">Cancel</button>' +
      '<button type="button" class="primary month-picker-done">Done</button>' +
    '</div>';
  document.body.appendChild(dlg);
  dlg.querySelectorAll("[data-mp-year]").forEach((btn) => {
    btn.onclick = () => {
      monthPickerYear += Number(btn.dataset.mpYear);
      renderMonthPickerGrid();
    };
  });
  dlg.querySelector(".month-picker-this").onclick = () =>
    commitMonthPicker(currentMonthKey());
  dlg.querySelector(".month-picker-cancel").onclick = () => dlg.close();
  dlg.querySelector(".month-picker-done").onclick = () =>
    commitMonthPicker(monthPickerPending);
  dlg.addEventListener("close", () => { monthPickerTarget = null; });
  return dlg;
}

function renderMonthPickerGrid() {
  const dlg = ensureMonthPickerDialog();
  dlg.querySelector(".month-picker-year").textContent = monthPickerYear;
  const grid = dlg.querySelector(".month-picker-grid");
  const thisMk = currentMonthKey();
  grid.innerHTML = MONTH_NAMES.map((name, i) => {
    const mk = makeMonthKey(monthPickerYear, i + 1);
    const cls = ["month-picker-month",
      mk === monthPickerPending ? "selected" : "",
      mk === thisMk ? "is-current" : ""].filter(Boolean).join(" ");
    return `<button type="button" class="${cls}" data-mp-month="${mk}"` +
      ` aria-pressed="${mk === monthPickerPending}">${name}</button>`;
  }).join("");
  grid.querySelectorAll("[data-mp-month]").forEach((btn) => {
    btn.onclick = () => {
      monthPickerPending = btn.dataset.mpMonth;
      renderMonthPickerGrid();
    };
    btn.ondblclick = () => commitMonthPicker(btn.dataset.mpMonth);
  });
}

function commitMonthPicker(mk) {
  const target = monthPickerTarget;
  const dlg = ensureMonthPickerDialog();
  if (target && isMonthKey(mk)) {
    target.value = mk;
    target.dispatchEvent(new Event("change", {bubbles: true}));
  }
  dlg.close();
}

function openMonthPicker(field) {
  monthPickerTarget = field;
  monthPickerPending = resolveMonthValue(field.value);
  monthPickerYear = monthKeyParts(monthPickerPending).year;
  const dlg = ensureMonthPickerDialog();
  renderMonthPickerGrid();
  dlg.showModal();
  // No default focus on any month button either.
  dlg.tabIndex = -1;
  dlg.focus({preventScroll: true});
}

/* Wire every month BUTTON (shared month + Cash Flow From/To) to the
   custom picker. There is no native month input anywhere, so the
   iOS picker (and its blanking Reset) can never appear; the button
   label is one line ("Dec 2026") via installMonthFields. */
for (const id of MONTH_FIELD_IDS) {
  const field = $(id);
  if (!field) continue;
  field.addEventListener("click", () => openMonthPicker(field));
}

/* ---------------- init ---------------- */

(async function init() {
  window.__metBooted = true;
  // Biometric lock first: no data renders and no Google redirect
  // happens until Face ID / Touch ID unlock (bio-lock.js).
  if (window.MetBioLock) await MetBioLock.gate();
  v2WireUiSwitch();
  $("#data-file-name").textContent = DATA_FILE_NAME || "";
  const folderEl = $("#drive-folder-name");
  if (folderEl) folderEl.textContent = DRIVE_FOLDER_NAME;
  const patternEl = $("#month-file-pattern");
  if (patternEl) patternEl.textContent = FILE_PREFIX + "-YYYY-MM.json";
  const params = new URLSearchParams(location.search);
  // Escape hatches only: ?demo=1 enters the local demo, ?manual=1
  // shows the sign-in card (demo / Old-New version buttons). Normal
  // startup NEVER shows that card (Chiu, 2026-12-31): a valid token
  // goes straight to loading Drive, otherwise we redirect to Google
  // immediately. The card stays hidden in the initial HTML and is
  // only unhidden here for manual mode, an OAuth error return, or
  // repeated sign-in/load failure (loop protection).
  if (DEMO || params.has("demo")) { startDemo(); return; }
  const manual = params.has("manual");

  const SS_LAST = "met-auto-redirect";
  const SS_COUNT = "met-auto-redirect-count";
  const SS_FAIL = "met-load-fail-count";
  const ssGet = (k) => { try { return Number(sessionStorage.getItem(k) || 0); }
    catch (e) { return 0; } };
  const ssSet = (k, v) => { try { sessionStorage.setItem(k, String(v)); }
    catch (e) { /* ignore */ } };
  const ssClear = () => { try {
      sessionStorage.removeItem(SS_LAST);
      sessionStorage.removeItem(SS_COUNT);
      sessionStorage.removeItem(SS_FAIL);
    } catch (e) { /* ignore */ } };

  function showSigninCard(errorMsg) {
    $("#signin-screen").hidden = false;
    setStatus("Not signed in");
    const err = $("#signin-error");
    if (err) err.textContent = errorMsg || "";
    $("#demo-btn").onclick = startDemo;
    $("#signin-btn").onclick = () => {
      ssClear(); // manual retry resets loop protection
      setStatus("Redirecting to Google sign-in…");
      startRedirectAuth();
    };
  }

  /* Redirect to Google now. Loop protection is a count of
     consecutive auto-redirects that never produced a loaded app
     (reset on success / manual retry), NOT a time guard: the old
     10-minute guard stranded the user on the sign-in card. */
  function autoRedirect() {
    const now = Date.now();
    let count = ssGet(SS_COUNT);
    if (now - ssGet(SS_LAST) > 10 * 60 * 1000) count = 0;
    if (count >= 3) {
      showSigninCard("Google sign-in did not complete after " +
        "several tries. Tap Sign in with Google to retry, or " +
        "use the local demo.");
      return;
    }
    ssSet(SS_COUNT, count + 1);
    ssSet(SS_LAST, now);
    setStatus("Redirecting to Google sign-in…");
    startRedirectAuth();
  }

  // OAuth error return (e.g. access_denied): show the card with the
  // error and a retry instead of redirecting straight back (loop).
  if (location.hash && location.hash.length > 1) {
    const hash = new URLSearchParams(location.hash.slice(1));
    const oauthError = hash.get("error");
    if (oauthError && hash.get("state") === "met-signin") {
      history.replaceState(null, "", location.pathname + location.search);
      showSigninCard("Google sign-in failed (" + oauthError +
        "). Tap Sign in with Google to try again.");
      return;
    }
  }

  if (manual) { showSigninCard(""); return; }

  // Sign in with Google by default, no popup: redirect token or
  // saved token goes straight to Drive (card stays hidden, only
  // the loading status shows); no/expired token redirects at once.
  if (handleRedirectToken() || restoreToken()) {
    try {
      setStatus("Signing in with Google…");
      mode = "drive";
      await loadFromDrive();
      ssClear();
      return;
    } catch (err) {
      // driveFetch already started a re-auth redirect (401/expiry).
      if (/redirecting/i.test(err && err.message || "")) return;
      const fails = ssGet(SS_FAIL) + 1;
      ssSet(SS_FAIL, fails);
      if (fails >= 2) {
        showSigninCard("Could not load from Drive (" +
          (err && err.message || err) + "). Tap Sign in with " +
          "Google to retry.");
        return;
      }
      // One automatic retry via fresh Google sign-in.
      accessToken = null; tokenExpiry = 0;
      autoRedirect();
      return;
    }
  }
  autoRedirect();
})();
