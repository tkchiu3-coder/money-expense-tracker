#!/usr/bin/env node
/* Pre-push runtime smoke test (no dependencies).
 *
 * Why: `node --check` only parses. Build 2026-12-31.5 shipped
 * `const DATA_FILE_NAME = DATA_FILE_NAME || ...` — valid syntax,
 * ReferenceError (TDZ) the instant the script loads, app dead on
 * "Loading...". This test EVALUATES config.js + bio-lock.js +
 * app.js (+ app-v2.js when present) top-level in a vm context with
 * minimal browser stubs, so load-time ReferenceError/TypeError
 * fails here instead of on the user's device.
 *
 * Also asserts: build markers agree across index.html and the app
 * script(s), and config identity fields are present.
 *
 * Usage: node scripts/smoke-test.mjs [app-root]
 * Exit 0 = pass, 1 = fail. Run before EVERY push (see README). */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = resolve(process.argv[2] ||
  join(dirname(fileURLToPath(import.meta.url)), ".."));
const read = (name) => readFileSync(join(root, name), "utf8");

let failures = 0;
const fail = (msg) => { failures++; console.error("FAIL " + msg); };
const ok = (msg) => console.log("ok   " + msg);

/* ---- build markers ---- */
const indexHtml = read("index.html");
const indexBuild = (indexHtml.match(
  /window\.__\w*[Bb]uild\s*=\s*"([^"]+)"/) || [])[1];
if (!indexBuild) fail("index.html: no window.__*Build marker found");
else ok("index.html build marker: " + indexBuild);

const appFiles = ["app.js", "app-v2.js"].filter(
  (f) => existsSync(join(root, f)));
for (const f of appFiles) {
  const m = read(f).match(/const\s+\w*BUILD\s*=\s*"([^"]+)"/);
  if (!m) fail(f + ": no const *BUILD marker found");
  else if (indexBuild && m[1] !== indexBuild)
    fail(f + " build " + m[1] + " != index.html build " + indexBuild);
  else ok(f + " build marker matches: " + m[1]);
}

/* ---- browser stubs ---- */
function stubElement() {
  const el = {
    children: [], dataset: {}, style: {}, value: "", textContent: "",
    innerHTML: "", className: "", hidden: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { return c; }, removeChild(c) { return c; },
    insertBefore(c) { return c; }, remove() {}, click() {}, focus() {},
    blur() {}, setAttribute() {}, getAttribute: () => null,
    removeAttribute() {}, querySelector: () => stubElement(),
    querySelectorAll: () => [], closest: () => null,
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
    getContext: () => ({ measureText: () => ({ width: 0 }),
      fillRect() {}, clearRect() {}, beginPath() {}, stroke() {} }),
    showModal() {}, close() {}, scrollIntoView() {},
  };
  return el;
}
function stubStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k), clear: () => m.clear() };
}
function makeContext() {
  const elements = new Map();
  const elFor = (sel) => {
    if (!elements.has(sel)) elements.set(sel, stubElement());
    return elements.get(sel);
  };
  const location = {
    href: "https://example.github.io/app/", origin: "https://example.github.io",
    pathname: "/app/", search: "", hash: "",
    replace() {}, assign() {}, reload() {},
  };
  const document = {
    readyState: "complete", title: "", hidden: false,
    body: stubElement(), head: stubElement(),
    documentElement: stubElement(),
    querySelector: elFor, getElementById: elFor,
    querySelectorAll: () => [], createElement: () => stubElement(),
    createTextNode: (t) => ({ textContent: t }),
    addEventListener() {}, removeEventListener() {},
    fonts: { ready: Promise.resolve() },
  };
  const window = {
    location, document, navigator: { userAgent: "smoke-test",
      platform: "smoke", language: "en", onLine: true },
    localStorage: stubStorage(), sessionStorage: stubStorage(),
    innerWidth: 390, innerHeight: 844, devicePixelRatio: 2,
    matchMedia: () => ({ matches: false, addEventListener() {},
      removeEventListener() {} }),
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    // Never resolves: init() may wait on the network, that is fine —
    // we only assert the scripts load and start without throwing.
    fetch: () => new Promise(() => {}),
    history: { replaceState() {}, pushState() {}, back() {} },
    alert() {}, confirm: () => false, prompt: () => null,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    __metBuild: indexBuild, __appBuild: indexBuild,
  };
  window.window = window;
  window.self = window;
  const sandbox = Object.assign(window, {
    console, URL, URLSearchParams, TextEncoder, TextDecoder,
    setTimeout, clearTimeout, setInterval, clearInterval,
    queueMicrotask, atob, btoa, crypto: globalThis.crypto,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(type, opts) {
      this.type = type; this.detail = opts && opts.detail; } },
    Event: class { constructor(type) { this.type = type; } },
    Blob: globalThis.Blob, FileReader: class {},
    // PublicKeyCredential intentionally absent: biometric gate must
    // degrade gracefully where WebAuthn is unsupported.
  });
  sandbox.globalThis = sandbox;
  return vm.createContext(sandbox);
}

/* ---- evaluate each UI the way the browser loads it ---- */
for (const appFile of appFiles) {
  const ctx = makeContext();
  const loadOrder = ["config.js", "bio-lock.js", appFile]
    .filter((f) => existsSync(join(root, f)));
  for (const f of loadOrder) {
    try {
      vm.runInContext(read(f), ctx, { filename: f, timeout: 5000 });
      ok(appFile + " <- " + f + " evaluated");
    } catch (err) {
      fail(appFile + " <- " + f + " threw at load: " +
        (err && err.name) + ": " + (err && err.message));
    }
  }
  // Config identity must be present and non-empty.
  const cfg = ctx.window.APP_CONFIG || {};
  for (const key of ["APP_ID", "APP_NAME", "DRIVE_FOLDER_NAME",
                     "FILE_PREFIX"]) {
    if (!cfg[key]) fail("config.js: " + key + " missing/empty");
  }
  if (cfg.APP_ID && cfg.FILE_PREFIX)
    ok("config identity: " + cfg.APP_ID + " / " + cfg.FILE_PREFIX);
}

/* Let async init() settle a tick; an unhandled rejection during
   startup is also a load failure. */
let asyncError = null;
process.on("unhandledRejection", (err) => { asyncError = err; });
await new Promise((r) => setTimeout(r, 250));
if (asyncError)
  fail("async startup threw: " + (asyncError && asyncError.name) +
    ": " + (asyncError && asyncError.message));

if (failures) {
  console.error("\nSMOKE TEST FAILED (" + failures + " failure(s)) — do not push.");
  process.exit(1);
}
console.log("\nSMOKE TEST PASSED");
