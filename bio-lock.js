"use strict";
/* Biometric lock (Face ID / Touch ID / Windows Hello) via WebAuthn.
   Shared by both UIs (loaded from index.html before app.js/app-v2.js).

   This is a LOCAL gate only: there is no server to verify the
   assertion, so it stops casual access on an unlocked device, it is
   not account security. The credential is a platform passkey created
   for this origin; biometric data never leaves the device and the app
   only stores the credential id + enabled flag in localStorage
   (per device AND per browser surface: Safari and the home-screen
   app have separate storage, so enable it in the surface you use).

   Behaviour (Chiu, 2026-12-31): unlock on every app open.
   - gate() is awaited at the top of init() in both UIs, before any
     data renders and before the automatic Google redirect.
   - If the lock is NOT set up on this surface and a platform
     authenticator is available, startup asks to set it up
     (Enable / Not now / Don't ask again). "Not now" asks again
     next startup; "Don't ask again" is remembered locally and
     Settings can still enable it later (enabling clears it).
   - If the lock IS set up, startup automatically invokes the
     passkey prompt (Face ID / Touch ID without tapping first).
     Some browsers/surfaces block WebAuthn without a user gesture;
     then the lock screen simply waits for one tap on Unlock.
   - Returning from the Google OAuth redirect does not double-lock
     and does not show the setup prompt: startRedirectAuth() marks
     a short-lived session marker and the return (access_token in
     the fragment) skips the gate once.
   - Resuming after being hidden >15s re-locks (auto-invoking the
     passkey again); a brief app switch does not.
   - Fallback: "Sign in with Google instead" clears the session and
     disables the lock on this device, then does a full Google
     sign-in; re-enable in Settings afterwards. */
(function () {
  const LS_KEY = "met-bio-lock";
  const LS_DONT_ASK = "met-bio-lock-dont-ask";
  const SS_OAUTH = "met-bio-oauth-until";
  const RESUME_LOCK_MS = 15000;
  const OAUTH_WINDOW_MS = 10 * 60 * 1000;

  const $ = (sel) => document.querySelector(sel);

  function load() {
    try {
      const v = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      if (v && v.enabled && v.credentialId) return v;
    } catch (e) { /* ignore */ }
    return null;
  }
  function save(v) {
    try {
      if (v) localStorage.setItem(LS_KEY, JSON.stringify(v));
      else localStorage.removeItem(LS_KEY);
    } catch (e) { /* ignore */ }
  }
  const enabled = () => !!load();
  function dontAsk() {
    try { return localStorage.getItem(LS_DONT_ASK) === "1"; }
    catch (e) { return false; }
  }
  function setDontAsk(v) {
    try {
      if (v) localStorage.setItem(LS_DONT_ASK, "1");
      else localStorage.removeItem(LS_DONT_ASK);
    } catch (e) { /* ignore */ }
  }

  function b64urlEncode(buf) {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_")
      .replace(/=+$/, "");
  }
  function b64urlDecode(str) {
    const s = str.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (str.length % 4)) % 4);
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }
  const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

  function supported() {
    return !!(window.isSecureContext && window.PublicKeyCredential &&
      navigator.credentials && navigator.credentials.create &&
      navigator.credentials.get);
  }
  async function platformAvailable() {
    if (!supported()) return false;
    try {
      return await PublicKeyCredential
        .isUserVerifyingPlatformAuthenticatorAvailable();
    } catch (e) { return false; }
  }

  /* authenticatorData: rpIdHash(32) + flags(1) + signCount(4) + ...
     UV (user verified, i.e. biometric/PIN) is flag bit 0x04. */
  function uvFlag(authenticatorData) {
    const bytes = new Uint8Array(authenticatorData);
    return bytes.length > 32 && (bytes[32] & 0x04) !== 0;
  }
  function assertionOk(cred, storedId) {
    return !!cred && b64urlEncode(cred.rawId) === storedId &&
      !!cred.response && uvFlag(cred.response.authenticatorData);
  }

  async function createCredential() {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: randomBytes(32),
        rp: {id: location.hostname, name: "Money Expense Tracker"},
        user: {id: randomBytes(16), name: "tracker-user",
          displayName: "Money Expense Tracker"},
        pubKeyCredParams: [{type: "public-key", alg: -7},
          {type: "public-key", alg: -257}],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          userVerification: "required",
          residentKey: "preferred"
        },
        attestation: "none",
        timeout: 60000
      }
    });
    if (!cred) throw new Error("No credential created.");
    return b64urlEncode(cred.rawId);
  }

  async function verify() {
    const rec = load();
    if (!rec) throw new Error("Biometric lock is not enabled.");
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId: location.hostname,
        allowCredentials: [{type: "public-key",
          id: b64urlDecode(rec.credentialId)}],
        userVerification: "required",
        timeout: 60000
      }
    });
    if (!assertionOk(cred, rec.credentialId))
      throw new Error("Biometric verification failed.");
    return true;
  }

  /* ---- lock overlay ---- */
  let locked = false;
  let gateResolve = null;
  function showLock() {
    locked = true;
    document.documentElement.classList.add("bio-locked");
    const el = $("#bio-lock");
    if (el) el.hidden = false;
    const err = $("#bio-lock-error");
    if (err) err.textContent = "";
    const btn = $("#bio-unlock-btn");
    if (btn) btn.focus({preventScroll: true});
  }
  function hideLock() {
    locked = false;
    document.documentElement.classList.remove("bio-locked");
    const el = $("#bio-lock");
    if (el) el.hidden = true;
    if (gateResolve) { const r = gateResolve; gateResolve = null; r(); }
  }
  function lockError(msg) {
    const err = $("#bio-lock-error");
    if (err) err.textContent = msg;
  }

  /* One unlock attempt. Auto attempts (startup/resume, no tap yet)
     fail quietly to the Unlock button: browsers that require a
     user gesture for WebAuthn reject immediately, and that is not
     an error worth scaring the user with. Manual attempts report. */
  let unlocking = false;
  async function attemptUnlock(auto) {
    if (unlocking || !locked) return;
    unlocking = true;
    const btn = $("#bio-unlock-btn");
    if (btn) btn.disabled = true;
    try {
      await verify();
      hideLock();
    } catch (e) {
      if (!auto) lockError("Unlock failed or cancelled. Try " +
        "again, or sign in with Google instead.");
      else lockError("");
      if (btn) btn.focus({preventScroll: true});
    } finally {
      unlocking = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ---- startup setup prompt ---- */
  let setupResolve = null;
  function showSetup() {
    document.documentElement.classList.add("bio-locked");
    const el = $("#bio-setup");
    if (el) el.hidden = false;
    const err = $("#bio-setup-error");
    if (err) err.textContent = "";
    const btn = $("#bio-setup-enable-btn");
    if (btn) btn.focus({preventScroll: true});
  }
  function hideSetup() {
    document.documentElement.classList.remove("bio-locked");
    const el = $("#bio-setup");
    if (el) el.hidden = true;
    if (setupResolve) { const r = setupResolve; setupResolve = null; r(); }
  }

  function oauthReturn() {
    let until = 0;
    try { until = Number(sessionStorage.getItem(SS_OAUTH) || 0); }
    catch (e) { /* ignore */ }
    if (!until || Date.now() > until) return false;
    if (!/(^|[#&])access_token=/.test(location.hash || "")) return false;
    try { sessionStorage.removeItem(SS_OAUTH); } catch (e) { /* ignore */ }
    return true;
  }
  function markOAuthPending() {
    try {
      sessionStorage.setItem(SS_OAUTH,
        String(Date.now() + OAUTH_WINDOW_MS));
    } catch (e) { /* ignore */ }
  }

  let resumeWired = false;
  function wireResumeLock() {
    if (resumeWired) return;
    resumeWired = true;
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (!enabled() || locked || !hiddenAt) return;
      if (Date.now() - hiddenAt > RESUME_LOCK_MS) {
        showLock();
        attemptUnlock(true); // auto passkey prompt on resume too
      }
      hiddenAt = 0;
    });
  }

  /* Awaited by init() before anything renders or redirects.
     - OAuth return leg: resolves at once (no lock, no setup ask).
     - Lock on: shows the overlay and auto-invokes the passkey;
       resolves on unlock (button fallback if auto is blocked).
     - Lock off, supported, not "don't ask": asks to set up first;
       resolves on Enable (registered = verified, straight in),
       Not now (asks again next startup) or Don't ask again.
     - Unsupported / no platform authenticator: resolves silently.
     Demo mode is gated the same way. */
  async function gate() {
    wireResumeLock();
    if (oauthReturn()) return;
    if (enabled()) {
      showLock();
      const done = new Promise((resolve) => { gateResolve = resolve; });
      attemptUnlock(true);
      return done;
    }
    if (dontAsk() || !supported()) return;
    /* Hide the startup screen while checking, so nothing flashes
       behind the prompt. */
    document.documentElement.classList.add("bio-locked");
    if (!(await platformAvailable())) {
      document.documentElement.classList.remove("bio-locked");
      return;
    }
    showSetup();
    return new Promise((resolve) => { setupResolve = resolve; });
  }

  function googleRedirect() {
    const cfg = window.APP_CONFIG || {};
    if (!cfg.GOOGLE_CLIENT_ID) { location.reload(); return; }
    let path = location.pathname.replace(/index\.html$/, "");
    if (!path.endsWith("/")) path += "/";
    markOAuthPending();
    const params = new URLSearchParams({
      client_id: cfg.GOOGLE_CLIENT_ID,
      redirect_uri: location.origin + path,
      response_type: "token",
      scope: "https://www.googleapis.com/auth/drive.file",
      include_granted_scopes: "true",
      state: "met-signin"
    });
    location.href = "https://accounts.google.com/o/oauth2/v2/auth?" +
      params;
  }

  function wireOverlay() {
    const unlockBtn = $("#bio-unlock-btn");
    if (unlockBtn) unlockBtn.onclick = () => attemptUnlock(false);
    const enableBtn = $("#bio-setup-enable-btn");
    if (enableBtn) enableBtn.onclick = async () => {
      enableBtn.disabled = true;
      try {
        const credentialId = await createCredential();
        save({enabled: true, credentialId});
        setDontAsk(false);
        refreshToggle();
        hideSetup(); // just registered = verified; straight in
      } catch (e) {
        const err = $("#bio-setup-error");
        if (err) err.textContent = "Setup was cancelled or " +
          "failed. You can try again, or continue without it.";
      } finally { enableBtn.disabled = false; }
    };
    const laterBtn = $("#bio-setup-later-btn");
    if (laterBtn) laterBtn.onclick = () => hideSetup();
    const neverBtn = $("#bio-setup-never-btn");
    if (neverBtn) neverBtn.onclick = () => {
      setDontAsk(true);
      hideSetup();
    };
    const fb = $("#bio-fallback-btn");
    if (fb) fb.onclick = () => {
      const ok = confirm("Sign in with Google instead?\n\nThis turns " +
        "OFF the biometric lock on this device and signs you out " +
        "here. After signing in you can turn the lock back on in " +
        "Settings.");
      if (!ok) return;
      save(null);
      setDontAsk(true); // don't nag at startup after a bypass
      try {
        sessionStorage.clear();
        localStorage.removeItem("met-signed-in");
      } catch (e) { /* ignore */ }
      googleRedirect();
    };
  }

  /* ---- Settings toggle (shared shell, both UIs) ---- */
  function setStatus(msg) {
    const el = $("#bio-lock-status");
    if (el) el.textContent = msg;
  }
  async function refreshToggle() {
    const toggle = $("#bio-lock-toggle");
    if (!toggle) return;
    toggle.checked = enabled();
    if (!supported()) {
      toggle.disabled = true;
      setStatus("Biometric lock is not supported in this browser " +
        "(needs Face ID / Touch ID / Windows Hello over HTTPS).");
      return;
    }
    if (!(await platformAvailable())) {
      toggle.disabled = true;
      setStatus("No Face ID / Touch ID / Windows Hello is set up " +
        "on this device, so the lock cannot be enabled here.");
      return;
    }
    toggle.disabled = false;
    setStatus(enabled()
      ? "On: Face ID / Touch ID is asked automatically every " +
        "time the app opens on this device."
      : "Off. The app asks at startup whether to set it up" +
        (dontAsk() ? " (you chose not to be asked)" : "") +
        "; turn it on here any time. Each device/browser (Safari " +
        "vs home-screen app) is set up separately.");
  }
  function wireSettings() {
    const toggle = $("#bio-lock-toggle");
    if (!toggle) return;
    toggle.onchange = async () => {
      toggle.disabled = true;
      try {
        if (toggle.checked) {
          const credentialId = await createCredential();
          save({enabled: true, credentialId});
          setDontAsk(false);
          setStatus("On: Face ID / Touch ID is asked " +
            "automatically every time the app opens on this device.");
        } else {
          await verify(); // confirm biometrics before disabling
          save(null);
          setDontAsk(true); // explicit off: no startup nagging
          setStatus("Off.");
        }
      } catch (e) {
        toggle.checked = enabled();
        setStatus(toggle.checked
          ? "Still on: biometric confirmation was cancelled or " +
            "failed, so the lock was not turned off."
          : "Not enabled: biometric setup was cancelled or failed.");
      } finally { toggle.disabled = false; }
    };
    refreshToggle();
  }

  wireOverlay();
  wireSettings();
  wireResumeLock();

  window.MetBioLock = {
    gate, markOAuthPending, enabled,
    _test: {b64urlEncode, b64urlDecode, uvFlag, assertionOk, load,
      dontAsk}
  };
})();
