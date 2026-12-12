/*
 * CloudDesk Browser Control - background service worker (Manifest V3), version 1.9.0
 *
 * Chrome Access: after the owner of this Chrome approves a request in a CloudDesk meeting, the participant who asked
 * can see and control the tabs of ONE Chrome window: the window that holds the owner's CloudDesk meeting tab.
 *
 * What it does:
 *  - Accepts a session only with a grant SIGNED by the CloudDesk server (public key in server-key.js, written by that
 *    server) and only after the server confirms it (activate). It then re-confirms with the server every 3 seconds
 *    (signed answers to a fresh random challenge). Any "no" ends the session at once.
 *  - Scope = the tabs of the owner's meeting window, except CloudDesk tabs and incognito. Tabs the owner or the
 *    participant open or drag into that window join; tabs moved out leave. Chrome pages (chrome://, New Tab,
 *    Web Store, other extensions) are listed as "cannot be controlled" and are never attached.
 *  - One tab of that window is controlled at a time (chrome.debugger / CDP): its picture is streamed to the owner's
 *    meeting page (which shows it AND forwards it to the participant), and input goes to that tab only.
 *  - The owner sees the real tab in Chrome: when the owner looks at one of the shared tabs, the controlled tab follows
 *    the owner's choice and the owner's window follows the participant's tab switches.
 *  - The owner can pause remote input ("take back control"), resume, or stop - in the meeting page or in this
 *    extension's toolbar popup. Chrome's own "is debugging this browser" bar is shown the whole time; Cancel there
 *    also stops.
 *  - Network route (1.9.0, network.js): the participant chooses whether the controlled tab uses the owner's
 *    internet connection (owner's IP, the default) or the participant's own connection (participant's IP). In the
 *    second mode the requests of the controlled tab, with the owner's cookies for that site, are loaded by the
 *    participant's Chrome. Taking back control switches back to the owner's connection at once.
 *
 * What it never does:
 *  - No other window, no incognito, no Chrome UI (toolbar, menus, settings), no other application, no desktop,
 *    no files. No passwords, history or tokens are read. Cookies are read only in the "participant's IP" route, only
 *    for the request being made, so that request can be made from the participant's connection. Nothing is recorded
 *    or stored.
 *  - No command from any page except the CloudDesk websites in config.js, and none without a valid session.
 */
importScripts("config.js");
try { importScripts("server-key.js"); } catch { self.CLOUDDESK_SERVER_KEY = null; }   // written by the CloudDesk server
importScripts("network.js");                                                      // network route: owner's IP / participant's IP

const VERSION = chrome.runtime.getManifest().version;
const DEBUGGER_VERSION = "1.3";
const BEAT_TIMEOUT_MS = 20000;                // the owner's meeting page must heartbeat within this window
const CHECK_EVERY_MS = 3000;                  // server confirmation interval
const CHECK_MAX_FAILURES = 8;                 // network failures in a row before the session stops (fail closed); 8 x 3 s rides out a short network drop
const INPUT_CONFIRMED_MS = CHECK_EVERY_MS * 4;   // remote input only while the server confirmed the session in the last 12 s (paused, not ended, while unconfirmed)
const CHECK_TIMEOUT_MS = 8000;                // a check with no answer by then counts as one network failure
const MAX_EVENTS_PER_BATCH = 60;
const MAX_EVENTS_PER_SECOND = 400;
const LOAD_WAIT_MS = 10000;
const START_DEADLINE_MS = 25000;
const ATTACH_ATTEMPTS = 4;
const RECOVERY_WINDOW_MS = 60000;
const MAX_RECOVERIES = 4;

const LEVELS = [
  { quality: 75, max: 1920, fps: 30 },
  { quality: 62, max: 1600, fps: 24 },
  { quality: 50, max: 1280, fps: 15 },
  { quality: 40, max: 1024, fps: 10 }
];
const START_LEVEL = 1;

let session = null;
let starting = false;

/* ------------------------------------------------------------------ helpers */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log("[CloudDesk]", ...a);         // no URLs, titles or page content are logged

const clamp01 = n => { const v = Number(n); return Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0; };
const clampDelta = n => { const v = Number(n); return Number.isFinite(v) ? Math.max(-5000, Math.min(5000, v)) : 0; };
const MOD_MASK = m => (Number(m) || 0) & 15;
const BUTTON_BIT = { left: 1, right: 2, middle: 4 };

function isWebUrl(url) {
  try { const u = new URL(url); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}
function tabUrl(t) {
  if (t.url && isWebUrl(t.url)) return t.url;
  if (t.pendingUrl && isWebUrl(t.pendingUrl)) return t.pendingUrl;
  return t.url || t.pendingUrl || "";
}
// The CloudDesk site itself (same origin as the owner's meeting page, or the same local port). Never controlled:
// it would hand the participant the owner's CloudDesk account.
function isCloudDeskTab(url, hostUrl) {
  try {
    const u = new URL(url), h = new URL(hostUrl);
    if (u.origin === h.origin) return true;
    const local = x => x.hostname === "localhost" || x.hostname === "127.0.0.1";
    return local(u) && local(h) && u.port === h.port;
  } catch { return false; }
}
// Pages Chrome does not let an extension debug, plus the Chrome Web Store.
function isRestrictedUrl(url) {
  if (!url || url === "about:blank") return false;
  if (!isWebUrl(url)) return true;
  try {
    const u = new URL(url);
    return u.hostname === "chromewebstore.google.com" || (u.hostname === "chrome.google.com" && u.pathname.startsWith("/webstore"));
  } catch { return true; }
}
function inScope(s, t) {
  return !!t && t.windowId === s.windowId && !t.incognito && t.id !== s.hostTabId && !isCloudDeskTab(tabUrl(t), s.hostUrl);
}
function controllable(s, t) {
  return inScope(s, t) && !isRestrictedUrl(tabUrl(t));
}

function chromeCall(fn) {
  return new Promise((resolve, reject) => {
    fn((...results) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(results.length > 1 ? results : results[0]);
    });
  });
}
const getTab = tabId => chromeCall(cb => chrome.tabs.get(tabId, cb)).catch(() => null);
const windowTabs = windowId => chromeCall(cb => chrome.tabs.query({ windowId }, cb)).catch(() => []);
const cdpTo = (tabId, method, params = {}) => chromeCall(cb => chrome.debugger.sendCommand({ tabId }, method, params, cb));
const detachQuietly = tabId => chrome.debugger.detach({ tabId }, () => void chrome.runtime.lastError);

function classify(err) {
  const m = String(err && err.message || err || "");
  if (/No tab with id|cannot be shared|Cannot access|not allowed|chrome:\/\/|chrome-extension:\/\/|Cannot attach to this target|was closed/i.test(m)) return "fatal";
  if (/Debugger is not attached|Detached while handling|Target closed|No target with given id|Session with given id not found|not attached to the tab/i.test(m)) return "detached";
  return "navigating";
}

function pushTo(tabId, msg) { chrome.tabs.sendMessage(tabId, { __cd: "push", ...msg }, () => void chrome.runtime.lastError); }
const pushToHost = (s, msg) => pushTo(s.hostTabId, msg);

/* ------------------------------------------------------------------ signatures (server-key.js) */

const b64urlBytes = s => {
  const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};
let verifyKeyPromise = null;
function serverKey() {
  const k = self.CLOUDDESK_SERVER_KEY;
  if (!k || !k.jwk || !k.kid) return null;
  if (!verifyKeyPromise) verifyKeyPromise = crypto.subtle.importKey("jwk", { ...k.jwk, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return verifyKeyPromise;
}
// Verifies { payload, sig } from the CloudDesk server and returns the decoded object, or throws.
async function verifySigned(signed, typ) {
  if (!signed || typeof signed.payload !== "string" || typeof signed.sig !== "string") throw new Error("The answer is not signed.");
  const key = serverKey();
  if (!key) throw new Error("This extension has no CloudDesk server key. Download the extension from your CloudDesk server (Dashboard > Install Chrome Extension).");
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await key, b64urlBytes(signed.sig), new TextEncoder().encode(signed.payload));
  if (!ok) throw new Error("The signature is not valid.");
  const obj = JSON.parse(new TextDecoder().decode(b64urlBytes(signed.payload)));
  if (obj.kid !== self.CLOUDDESK_SERVER_KEY.kid) throw new Error("Signed by another CloudDesk server.");
  if (typ && obj.typ !== typ) throw new Error("Unexpected signed message.");
  return obj;
}
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), b => b.toString(16).padStart(2, "0")).join("");

// Calls the CloudDesk server the owner's meeting page belongs to. Returns the verified, signed answer.
async function serverCall(s, path, body) {
  const n = nonce();
  let res;
  try {
    res = await fetch(s.server + "/api/access/ext/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Tunnel-Skip-AntiPhishing-Page": "true" },
      body: JSON.stringify({ sid: s.sid, token: s.token, nonce: n, ...body }),
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
  } catch (err) {
    throw Object.assign(new Error("The CloudDesk server did not answer (" + (err && err.name === "TimeoutError" ? "timeout" : "network") + ")."), { network: true });
  }
  const j = await res.json().catch(() => null);
  if (!j || !j.answer) throw Object.assign(new Error("The CloudDesk server did not answer (" + res.status + ")."), { network: true });
  const a = await verifySigned(j.answer, "check");
  if (a.sid !== s.sid || a.nonce !== n) throw new Error("The server answer does not match this session.");
  return a;
}

/* ------------------------------------------------------------------ status */

function status() {
  const base = { version: VERSION, windowScope: true, tokenAuth: true, netRoute: true, serverKid: (self.CLOUDDESK_SERVER_KEY || {}).kid || "" };
  if (!session) return { ...base, active: false };
  const s = session;
  return {
    ...base,
    active: true,
    state: s.state,
    sessionId: s.sid,
    tabId: s.tabId,
    tabTitle: s.tabTitle,
    controllerName: s.controllerName,
    controllerEmail: s.controllerEmail,
    paused: s.paused,
    startedAt: s.startedAt,
    expiresAt: s.expiresAt,
    level: s.level,
    net: netState(s)
  };
}
function requireSession(payload, sender) {
  if (!session || payload.sessionId !== session.sid || !sender.tab || sender.tab.id !== session.hostTabId) {
    throw new Error("Chrome Access is not active for this CloudDesk page.");
  }
  session.lastBeat = Date.now();
  return session;
}
function setBadge() {
  const s = session;
  try {
    chrome.action.setBadgeText({ text: s ? (s.paused ? "II" : "LIVE") : "" });
    chrome.action.setBadgeBackgroundColor({ color: s && s.paused ? "#b45309" : "#b91c1c" });
    chrome.action.setTitle({ title: s ? "CloudDesk: " + s.controllerName + (s.paused ? " - paused (view only)" : " controls tabs of this window") : "CloudDesk Browser Control" });
  } catch {}
}

/* ------------------------------------------------------------------ attach + stream (one tab at a time) */

async function prepareTab(tabId, deadline) {
  let t = await getTab(tabId);
  if (!t) throw new Error("That tab was closed.");
  if (t.discarded || t.status === "unloaded") {
    log("waking a sleeping tab before attaching");
    await chromeCall(cb => chrome.tabs.reload(tabId, {}, cb)).catch(() => {});
  }
  const end = Math.min(deadline, Date.now() + LOAD_WAIT_MS);
  for (;;) {
    t = await getTab(tabId);
    if (!t) throw new Error("That tab was closed.");
    if (t.status === "complete" && !t.discarded) return t;
    if (Date.now() > end) {
      if (!t.discarded && (isWebUrl(t.url || "") || t.url === "about:blank")) return t;
      throw new Error("The tab did not finish loading.");
    }
    await sleep(150);
  }
}

async function attachWithRetry(tabId) {
  if (session) netDetached(session, tabId);             // a fresh attach has no request interception yet
  let lastErr = null;
  for (let attempt = 1; attempt <= ATTACH_ATTEMPTS; attempt++) {
    try {
      await chromeCall(cb => chrome.debugger.attach({ tabId }, DEBUGGER_VERSION, cb));
      return;
    } catch (err) {
      lastErr = err;
      if (/no tab with id|cannot access|not allowed|chrome:\/\/|Cannot attach to this target/i.test(err.message)) break;
      if (/already attached|another debugger/i.test(err.message)) detachQuietly(tabId);
      await sleep(300 * attempt);
    }
  }
  const devtools = lastErr && /already attached|another debugger/i.test(lastErr.message);
  throw new Error(devtools
    ? "Chrome DevTools is open on that tab. Close DevTools on it first."
    : /Cannot access|chrome:\/\/|Cannot attach/i.test(lastErr ? lastErr.message : "")
      ? "Chrome does not allow this page to be controlled (Chrome pages, the Web Store and other extensions are protected)."
      : "Chrome would not attach to the tab (" + (lastErr ? lastErr.message : "unknown error") + ").");
}

async function waitForActivePage(s, tabId, deadline) {
  let lastErr = null;
  for (let attempt = 1; Date.now() < deadline; attempt++) {
    try {
      const r = await cdpTo(tabId, "Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
      if (r && r.result && typeof r.result.value === "string") return;
      lastErr = new Error("the page did not report its state");
    } catch (err) {
      lastErr = err;
      if (classify(err) !== "navigating") throw err;
    }
    await sleep(Math.min(150 * attempt, 800));
  }
  throw lastErr || new Error("the page did not become active");
}

function waitFirstPicture(s, ms) {
  if (s.lastFrame > s.streamStartedAt) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => { s.firstPictureWaiters.delete(done); resolve(false); }, ms);
    const done = () => { clearTimeout(timer); resolve(true); };
    s.firstPictureWaiters.add(done);
  });
}
function pictureArrived(s) {
  s.lastFrame = Date.now();
  if (s.firstPictureWaiters.size) { for (const f of s.firstPictureWaiters) f(); s.firstPictureWaiters.clear(); }
}
async function startScreencast(s) {
  const L = LEVELS[s.level] || LEVELS[START_LEVEL];
  await cdpTo(s.tabId, "Page.startScreencast", { format: "jpeg", quality: L.quality, maxWidth: L.max, maxHeight: L.max, everyNthFrame: 1 });
}

// Bounded start of the stream on s.tabId (already attached): active page -> Page.enable -> screencast -> a picture.
async function establishStream(s, deadline) {
  let lastErr = null;
  const tabId = s.tabId;
  for (let attempt = 1; ; attempt++) {
    if (session !== s || s.tabId !== tabId) throw new Error("the session changed");
    try {
      await waitForActivePage(s, tabId, deadline);
      await cdpTo(tabId, "Page.enable");
      await cdpTo(tabId, "Inspector.enable").catch(() => {});
      const tree = await cdpTo(tabId, "Page.getFrameTree").catch(() => null);
      s.mainFrameId = tree && tree.frameTree && tree.frameTree.frame ? tree.frameTree.frame.id : "";
      await cdpTo(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
      s.streamStartedAt = Date.now();
      await startScreencast(s);
      if (!(await waitFirstPicture(s, 600))) await captureFrame(s);
      if (s.lastFrame <= s.streamStartedAt) throw new Error("no picture arrived");
      return;
    } catch (err) {
      lastErr = err;
      const kind = classify(err);
      log("stream start attempt", attempt, "failed:", kind, err.message);
      if (kind === "fatal" || Date.now() > deadline - 500 || /session changed/.test(err.message)) break;
      if (kind === "detached") {
        if (!(await getTab(tabId))) break;
        await attachWithRetry(tabId).catch(e => { lastErr = e; });
      } else {
        s.navPendingUntil = Date.now() + 1500;
        await waitForLoadComplete(tabId, Math.min(deadline, Date.now() + 4000));
      }
      await sleep(Math.min(200 * attempt, 1000));
    }
  }
  throw lastErr || new Error("the stream did not start");
}
async function waitForLoadComplete(tabId, until) {
  while (Date.now() < until) {
    const t = await getTab(tabId);
    if (!t || t.status === "complete") return;
    await sleep(150);
  }
}

async function captureFrame(s) {
  const L = LEVELS[s.level] || LEVELS[START_LEVEL];
  const tabId = s.tabId;
  if (!tabId) return;
  const r = await cdpTo(tabId, "Page.captureScreenshot", { format: "jpeg", quality: L.quality, optimizeForSpeed: true });
  if (session !== s || s.tabId !== tabId) return;
  const m = await cdpTo(tabId, "Page.getLayoutMetrics").catch(() => null);
  const vp = m && (m.cssVisualViewport || m.visualViewport);
  if (vp && vp.clientWidth) { s.viewport = { w: vp.clientWidth, h: vp.clientHeight }; s.cssViewport = s.viewport; s.cssAt = Date.now(); }
  pushToHost(s, { type: "frame", data: r.data, seq: ++s.frameSeq, w: (s.viewport || {}).w || 0, h: (s.viewport || {}).h || 0 });
  pictureArrived(s);
}
async function snapshotFrame(s) {
  if (s.snapBusy || session !== s || s.state !== "live" || !s.tabId) return;
  if (Date.now() < s.navPendingUntil) return;
  s.snapBusy = true;
  try {
    await captureFrame(s);
    s.snapFails = 0;
  } catch (err) {
    const kind = classify(err);
    if (kind === "navigating") { s.navPendingUntil = Date.now() + 600; s.snapFails++; }
    else if (kind === "detached") recover(s, "the debugger link to the tab was lost");
    else s.snapFails++;
    if (s.snapFails >= 25) recover(s, "the tab stopped producing pictures");
  } finally { s.snapBusy = false; }
}

/* ------------------------------------------------------------------ session */

function setState(s, state, detail) {
  if (s.state === state && !detail) return;
  s.state = state;
  pushToHost(s, { type: "state", state, detail: detail || "" });
}

// Makes `tabId` the controlled tab: attach it (before letting go of the old one), stream it, release the old one.
// tabId null = no controllable tab right now ("idle": the participant can open a new tab or pick another one).
async function controlTab(s, tabId, deadline = Date.now() + 15000) {
  const old = s.tabId;
  if (old === tabId && s.state === "live") return;
  if (old) {
    await cdpTo(old, "Page.stopScreencast").catch(() => {});
    await releaseAll(s);
    await cdpTo(old, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
  }
  s.tabId = tabId; s.viewport = null; s.cssViewport = null; s.cssAt = 0; s.lastCast = 0; s.lastFrame = 0; s.mainFrameId = ""; s.click = null;
  if (!tabId) {
    if (old && old !== tabId) { detachQuietly(old); netDetached(s, old); }
    s.tabTitle = "";
    setState(s, "idle", "No tab of the shared window can be controlled right now. Open a new tab or pick another tab.");
    pushTabs(s);
    return;
  }
  s.state = "starting";
  pushTabs(s);
  try {
    const t = await prepareTab(tabId, deadline);
    if (session !== s || s.tabId !== tabId) return;
    if (!controllable(s, t)) throw new Error("Chrome does not allow this page to be controlled.");
    s.tabTitle = (t.title || "").slice(0, 200);
    if (!(await isAttached(tabId))) await attachWithRetry(tabId);
    s.attached.add(tabId);
    await netApply(s).catch(err => log("network route not applied yet:", err.message));
    await establishStream(s, deadline);
    await netApply(s).catch(err => log("network route not applied:", err.message));
    await netReloadIfPending(s);
  } catch (err) {
    if (session !== s || s.tabId !== tabId) return;
    detachQuietly(tabId);
    s.tabId = null;
    if (old && old !== tabId) detachQuietly(old);
    setState(s, "idle", "That tab cannot be controlled: " + err.message);
    pushTabs(s);
    throw err;
  }
  if (old && old !== tabId) { detachQuietly(old); s.attached.delete(old); netDetached(s, old); }
  if (session !== s) return;
  setState(s, "live");
  pushTabs(s);
}

async function pickInitialTab(s) {
  const tabs = (await windowTabs(s.windowId)).filter(t => controllable(s, t));
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0] || null;
}

// The CloudDesk server to confirm with: the page's own server, or the API address the page names (e.g. port 3000
// while the page itself is served elsewhere). It must be an allowed CloudDesk address; the signatures decide the rest.
function serverOrigin(named, pageUrl) {
  try {
    if (named) { const u = new URL(String(named)); if (self.isCloudDeskUrl(u.href)) return u.origin; }
  } catch {}
  return new URL(pageUrl).origin;
}

async function startSession(payload, sender) {
  if (session || starting) throw new Error("Chrome Access is already active. Stop it first.");
  starting = true;
  let s = null;
  try {
    const host = sender.tab;
    if (!host || host.incognito) throw new Error("Chrome Access cannot share an incognito window.");
    // 1) the grant must be signed by THIS CloudDesk server and still be in time
    let grant;
    try { grant = await verifySigned(payload.grant, "grant"); }
    catch (err) { throw new Error("The approval could not be verified: " + err.message); }
    const now = Date.now();
    if (grant.v !== 1 || grant.scope !== "window" || typeof grant.sid !== "string") throw new Error("Unsupported approval.");
    // Freshness is decided by the SERVER's clock, not this computer's: comparing the server's startBy/exp with this
    // computer's clock made every approval look "expired" when the two clocks differed by more than a minute (the
    // owner's PC vs the PC running the server) - so access worked in one direction only (2.1.0 session 8).
    // Here only the approval's own shape is checked; /ext/activate below enforces the start deadline with the server's
    // clock and answers with a signed, nonce-bound server time, from which the clock difference is taken.
    if (typeof grant.iat !== "number" || typeof grant.exp !== "number" || typeof grant.startBy !== "number" || grant.startBy < grant.iat || grant.exp < grant.startBy || grant.startBy - grant.iat > 10 * 60 * 1000) throw new Error("Unsupported approval.");
    if (typeof payload.token !== "string" || payload.token.length < 20) throw new Error("The session token is missing.");

    s = {
      sid: grant.sid,
      token: payload.token,
      server: serverOrigin(payload.server, sender.url),
      code: grant.code,
      hostTabId: host.id,
      hostUrl: sender.url,
      windowId: host.windowId,
      controllerName: String(grant.requesterName || "Participant").slice(0, 80),
      controllerEmail: String(grant.requesterEmail || "").slice(0, 120),
      expiresAt: grant.exp,
      state: "starting",
      tabId: null,
      tabTitle: "",
      paused: false,
      startedAt: now,
      lastBeat: now,
      lastValid: now,
      checkFails: 0,
      checking: false,
      viewport: null,
      queue: Promise.resolve(),
      pressedKeys: new Map(),
      pressedButtons: new Map(),
      click: null,
      level: Number.isInteger(payload.level) && LEVELS[payload.level] ? payload.level : START_LEVEL,
      lastFrame: 0, lastCast: 0, lastInput: 0, lastAckAt: 0, streamStartedAt: 0,
      snapBusy: false, snapFails: 0, navPendingUntil: 0, mainFrameId: "", frameSeq: 0,
      recoveries: [], recovering: null, firstPictureWaiters: new Set(),
      rate: { second: 0, count: 0 },
      attached: new Set(),
      tabsTimer: null,
      net: { mode: "owner", onTab: null, children: new Map(), pending: new Map(), seq: 0, relayed: new Set(), reloadTab: null }   // network route (network.js)
    };

    // 2) the server must confirm: approved, in time, both people still in the meeting -> "active"
    const a = await serverCall(s, "activate", {});
    if (!a.valid) throw new Error(a.reason || "The CloudDesk server did not confirm this access.");
    // server time minus this computer's time, from the signed answer to THIS request (its nonce makes it fresh)
    s.clockOffset = typeof a.at === "number" && isFinite(a.at) ? a.at - Date.now() : 0;
    if (Date.now() + s.clockOffset > grant.exp) throw new Error("The approval has expired. Ask for access again.");
    if (a.code !== grant.code || a.ownerPid !== grant.ownerPid) throw new Error("The server answer does not match the approval.");
    s.expiresAt = Math.min(s.expiresAt, a.exp || s.expiresAt);
    session = s;
    setBadge();
    log("session active (window scope)");

    // 3) control the tab the owner used last in this window (or a new blank tab when there is none)
    let first = await pickInitialTab(s);
    if (!first) {
      first = await chromeCall(cb => chrome.tabs.create({ windowId: s.windowId, index: host.index + 1, url: "about:blank", active: false }, cb));
      log("opened a blank tab for the session (no other tab in the window)");
    }
    await controlTab(s, first.id, Date.now() + START_DEADLINE_MS).catch(err => log("first tab not controllable:", err.message));
    return status();
  } catch (err) {
    if (s && session === s) await stopSession("Could not start: " + err.message, { notifyHost: false, kind: "failed" });
    else if (s && s.sid && s.token && !/verified|expired|Unsupported|token/.test(err.message)) serverCall(s, "end", { kind: "failed", reason: err.message.slice(0, 180) }).catch(() => {});
    throw new Error(err.message);
  } finally {
    starting = false;
  }
}

// opts.kind: "revoked" (owner decided) | "failed" | "server" (the server already ended it)
async function stopSession(reason, opts = {}) {
  const s = session;
  if (!s) return { stopped: false };
  session = null;                                        // first, so no further command or frame is accepted
  s.state = "stopped";
  for (const f of s.firstPictureWaiters) f();
  s.firstPictureWaiters.clear();
  setBadge();
  try {
    if (s.tabId) {
      for (const [, p] of s.pressedKeys) await cdpTo(s.tabId, "Input.dispatchKeyEvent", { ...p, type: "keyUp" }).catch(() => {});
      for (const [button, p] of s.pressedButtons) await cdpTo(s.tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, buttons: 0, clickCount: p.clickCount || 1 }).catch(() => {});
      await cdpTo(s.tabId, "Page.stopScreencast").catch(() => {});
      await cdpTo(s.tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    }
  } finally {
    for (const id of s.attached) detachQuietly(id);      // every tab this session attached to; the tabs themselves stay as they are
    if (s.tabId) detachQuietly(s.tabId);
    s.net.pending.clear(); s.net.children.clear(); s.net.onTab = null;   // detaching ends every request interception
  }
  log("session stopped");
  if (opts.kind !== "server") serverCall(s, "end", { kind: opts.kind === "failed" ? "failed" : "revoked", reason: String(reason || "").slice(0, 180) }).catch(err => log("could not tell the server:", err.message));
  if (opts.notifyHost !== false) pushToHost(s, { type: "stopped", reason: reason || "Chrome Access was stopped.", kind: opts.kind || "revoked" });
  return { stopped: true };
}

async function checkWithServer(s) {
  if (s.checking || session !== s) return;
  s.checking = true;
  try {
    const a = await serverCall(s, "check", {});
    if (session !== s) return;
    if (!a.valid) {
      log("server ended the session:", a.state);
      await stopSession(a.reason || "Chrome Access ended (" + a.state + ").", { kind: "server" });
      return;
    }
    s.lastValid = Date.now();
    s.checkFails = 0;
  } catch (err) {
    if (session !== s) return;
    if (err.network || /fetch|Failed|NetworkError|did not answer/i.test(err.message)) {
      if (++s.checkFails >= CHECK_MAX_FAILURES) await stopSession("Chrome Access stopped: the CloudDesk server could not confirm it.", { kind: "failed" });
    } else {
      await stopSession("Chrome Access stopped: " + err.message, { kind: "failed" });   // a bad signature is never retried
    }
  } finally { s.checking = false; }
}

function recover(s, why) {
  if (session !== s || s.recovering || !s.tabId) return s.recovering;
  const now = Date.now();
  s.recoveries = s.recoveries.filter(t => now - t < RECOVERY_WINDOW_MS);
  if (s.recoveries.length >= MAX_RECOVERIES) {
    const tabId = s.tabId;
    detachQuietly(tabId);
    s.tabId = null;
    setState(s, "idle", "The tab kept failing (" + why + "). Pick another tab.");
    pushTabs(s);
    return null;
  }
  s.recoveries.push(now);
  log("recovering:", why);
  setState(s, "reconnecting", why);
  const tabId = s.tabId;
  s.recovering = (async () => {
    try {
      const t = await getTab(tabId);
      if (!t) throw new Error("The tab was closed.");
      if (!controllable(s, t)) throw new Error("The tab now shows a page that cannot be controlled.");
      if (!(await isAttached(tabId))) {
        if (t.discarded) await chromeCall(cb => chrome.tabs.reload(tabId, {}, cb)).catch(() => {});
        await attachWithRetry(tabId);
        s.attached.add(tabId);
      }
      await netApply(s).catch(() => {});
      await cdpTo(tabId, "Page.stopScreencast").catch(() => {});
      s.state = "starting";
      await establishStream(s, Date.now() + 15000);
      if (session !== s || s.tabId !== tabId) return;
      await netApply(s).catch(() => {});
      await netReloadIfPending(s);
      s.snapFails = 0;
      setState(s, "live");
      log("recovered");
    } catch (err) {
      if (session === s && s.tabId === tabId) {
        detachQuietly(tabId);
        s.tabId = null;
        setState(s, "idle", err.message);
        pushTabs(s);
      }
    } finally { s.recovering = null; }
  })();
  return s.recovering;
}
const isAttached = tabId => new Promise(resolve => chrome.debugger.getTargets(ts => resolve((ts || []).some(t => t.tabId === tabId && t.attached))));

/* ------------------------------------------------------------------ input (controlled tab only) */

// Input positions (0..1 of the picture) are turned into CSS pixels of the tab's visible area: that is the unit of
// Input.dispatchMouseEvent. The screencast reports its size in DIP, which differs from CSS pixels whenever the tab is
// zoomed (Ctrl +/-), so clicks and wheel events landed off target and inner panels did not scroll (2.1.0 session 8).
const viewportOf = s => (s.cssViewport && s.cssViewport.w && s.cssViewport.h ? s.cssViewport : s.viewport && s.viewport.w && s.viewport.h ? s.viewport : { w: 1280, h: 720 });
function refreshCssViewport(s) {
  if (!s || s.cssBusy || Date.now() - (s.cssAt || 0) < 500 || s.tabId == null) return;
  s.cssBusy = true;
  const tab = s.tabId;
  cdpTo(tab, "Page.getLayoutMetrics").then(m => {
    const vp = m && (m.cssVisualViewport || m.visualViewport);
    if (vp && vp.clientWidth && vp.clientHeight && s.tabId === tab) s.cssViewport = { w: vp.clientWidth, h: vp.clientHeight };
  }).catch(() => {}).finally(() => { s.cssBusy = false; s.cssAt = Date.now(); });
}
function nextClickCount(s, button, x, y) {
  const now = Date.now(), c = s.click;
  const same = c && c.button === button && now - c.time < 500 && Math.abs(c.x - x) < 6 && Math.abs(c.y - y) < 6;
  const count = same ? Math.min(c.count + 1, 3) : 1;
  s.click = { button, time: now, x, y, count };
  return count;
}
function buttonsMask(s) { let m = 0; for (const n of s.pressedButtons.keys()) m |= BUTTON_BIT[n] || 0; return m; }

async function handleMouse(s, ev) {
  const vp = viewportOf(s);
  const x = clamp01(ev.x) * vp.w, y = clamp01(ev.y) * vp.h;
  const modifiers = MOD_MASK(ev.mods);
  if (ev.type === "move") return cdpTo(s.tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers, buttons: buttonsMask(s) });
  if (ev.type === "wheel") return cdpTo(s.tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: clampDelta(ev.dx), deltaY: clampDelta(ev.dy), modifiers });
  const button = ["left", "middle", "right"].includes(ev.button) ? ev.button : null;
  if (!button) return;
  if (ev.type === "down") {
    const clickCount = nextClickCount(s, button, x, y);
    s.pressedButtons.set(button, { x, y, clickCount });
    return cdpTo(s.tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: buttonsMask(s), clickCount, modifiers });
  }
  if (ev.type === "up") {
    const held = s.pressedButtons.get(button);
    s.pressedButtons.delete(button);
    return cdpTo(s.tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: buttonsMask(s), clickCount: held ? held.clickCount : 1, modifiers });
  }
}
async function handleKey(s, ev) {
  const code = String(ev.code || "").slice(0, 30), key = String(ev.key || "").slice(0, 20);
  if (!code && !key) return;
  const modifiers = MOD_MASK(ev.mods);
  const vk = Math.max(0, Math.min(255, Number(ev.keyCode) || 0));
  const id = code || key;
  const base = { key: key || code, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  if (ev.type === "up") { s.pressedKeys.delete(id); return cdpTo(s.tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" }); }
  const ctrlOrMeta = modifiers & (2 | 4);
  const altGr = (modifiers & 3) === 3 && !(modifiers & 4);
  const printable = key.length === 1 && (!ctrlOrMeta || altGr);
  const text = printable ? key : (key === "Enter" && !ctrlOrMeta ? "\r" : "");
  const down = altGr && printable ? { ...base, modifiers: modifiers & ~3 } : base;
  s.pressedKeys.set(id, down);
  return cdpTo(s.tabId, "Input.dispatchKeyEvent", { ...down, type: text ? "keyDown" : "rawKeyDown", text, unmodifiedText: text, autoRepeat: !!ev.repeat });
}
async function handleEvent(s, ev) {
  if (!ev || typeof ev !== "object") return;
  s.lastInput = Date.now();
  if (ev.k === "mouse") return handleMouse(s, ev);
  if (ev.k === "key") return handleKey(s, ev);
  if (ev.k === "text") { const text = String(ev.text || "").slice(0, 2000); if (text) return cdpTo(s.tabId, "Input.insertText", { text }); }
  if (ev.k === "release") return releaseAll(s);
}
async function releaseAll(s) {
  const tabId = s.tabId;
  for (const [id, p] of [...s.pressedKeys]) { s.pressedKeys.delete(id); if (tabId) await cdpTo(tabId, "Input.dispatchKeyEvent", { ...p, type: "keyUp" }).catch(() => {}); }
  for (const [button, p] of [...s.pressedButtons]) { s.pressedButtons.delete(button); if (tabId) await cdpTo(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, buttons: 0, clickCount: p.clickCount || 1 }).catch(() => {}); }
}
function enqueue(s, fn) { const run = s.queue.then(fn); s.queue = run.catch(() => {}); return run; }
// Remote input is accepted only while the session is confirmed, live on a tab, and not paused by the owner.
function inputAllowed(s) {
  return session === s && s.state === "live" && !!s.tabId && !s.paused && Date.now() - s.lastValid < INPUT_CONFIRMED_MS;
}
function rateOk(s, n) {
  const sec = Math.floor(Date.now() / 1000);
  if (s.rate.second !== sec) { s.rate.second = sec; s.rate.count = 0; }
  s.rate.count += n;
  return s.rate.count <= MAX_EVENTS_PER_SECOND;
}

/* ------------------------------------------------------------------ tabs of the shared window */

async function tabList(s) {
  const out = [];
  for (const t of await windowTabs(s.windowId)) {
    if (!inScope(s, t)) continue;
    const url = tabUrl(t);
    const restricted = isRestrictedUrl(url);
    out.push({ id: t.id, title: String(t.title || (restricted ? "Chrome page" : url) || "New tab").slice(0, 120), url: restricted ? "" : url.slice(0, 500), restricted, active: t.id === s.tabId });
  }
  return out;
}
function pushTabs(s) {                                   // many tab events come in bursts: one update is enough
  if (session !== s || s.tabsTimer) return;
  s.tabsTimer = setTimeout(async () => {
    s.tabsTimer = null;
    if (session !== s) return;
    pushToHost(s, { type: "tabs", tabs: await tabList(s), activeId: s.tabId, title: s.tabTitle });
  }, 120);
}
// When the owner is looking at one of the shared tabs, the owner's window follows the participant's tab choice.
async function followInWindow(s, tabId) {
  const [active] = await chromeCall(cb => chrome.tabs.query({ windowId: s.windowId, active: true }, cb)).catch(() => []);
  if (active && active.id !== tabId && inScope(s, active)) chrome.tabs.update(tabId, { active: true }, () => void chrome.runtime.lastError);
}
async function switchTo(s, tabId) {
  const t = await getTab(tabId);
  if (!t || !inScope(s, t)) throw new Error("That tab is not part of the shared window.");
  if (!controllable(s, t)) throw new Error("Chrome does not allow this page (" + (t.title || "Chrome page").slice(0, 60) + ") to be controlled. Pick another tab.");
  if (tabId === s.tabId && s.state === "live") return;
  await controlTab(s, tabId);
  await followInWindow(s, tabId);
}
async function newTab(s, q) {
  const url = q ? toSafeUrl(q) : "about:blank";
  if (q && isCloudDeskTab(url, s.hostUrl)) throw new Error("CloudDesk pages cannot be opened in the shared window.");
  const all = await windowTabs(s.windowId);
  // With the participant's IP the new tab starts empty and opens the address only once its requests are routed.
  const later = s.net.mode === "participant" && url !== "about:blank";
  const t = await chromeCall(cb => chrome.tabs.create({ windowId: s.windowId, index: all.length, url: later ? "about:blank" : url, active: false }, cb));
  await controlTab(s, t.id);
  if (later && session === s && s.tabId === t.id) await cdpTo(t.id, "Page.navigate", { url }).catch(() => {});
  await followInWindow(s, t.id);
}
async function closeTab(s, tabId) {
  const t = await getTab(tabId);
  if (!t || !inScope(s, t)) throw new Error("That tab is not part of the shared window.");
  const left = (await windowTabs(s.windowId)).filter(x => controllable(s, x) && x.id !== tabId);
  if (!left.length) throw new Error("This is the last tab that can be controlled. Use End Access to stop.");
  chrome.tabs.remove(tabId, () => void chrome.runtime.lastError);
}

/* ------------------------------------------------------------------ navigation (controlled tab only) */

const DANGEROUS_SCHEME = /^(javascript|data|file|chrome|chrome-extension|about|view-source|blob|vbscript|devtools|chrome-search|edge):/i;
function toSafeUrl(q) {
  let s = String(q || "").trim().slice(0, 2000);
  if (!s) throw new Error("Enter an address first.");
  if (DANGEROUS_SCHEME.test(s)) throw new Error("Only web addresses (http or https) can be opened.");
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(s)) s = "http://" + s;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = /^[^\s]+\.[^\s]+$/.test(s) ? "https://" + s : "https://www.google.com/search?q=" + encodeURIComponent(s);
  const u = new URL(s);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only web addresses (http or https) can be opened.");
  return u.href;
}
async function navigate(s, op, q) {
  if (!s.tabId) throw new Error("No tab is controlled right now. Pick a tab or open a new one.");
  s.lastInput = Date.now();
  if (op === "back" || op === "forward") {
    const h = await cdpTo(s.tabId, "Page.getNavigationHistory");
    const entry = h.entries[h.currentIndex + (op === "back" ? -1 : 1)];
    if (!entry) throw new Error("There is no page to go " + op + " to.");
    return cdpTo(s.tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
  }
  if (op === "reload") return cdpTo(s.tabId, "Page.reload");
  if (op === "go") {
    const url = toSafeUrl(q);
    if (isCloudDeskTab(url, s.hostUrl)) throw new Error("CloudDesk pages cannot be opened in the shared window.");
    if (isRestrictedUrl(url)) throw new Error("Chrome does not allow that page to be controlled.");
    return cdpTo(s.tabId, "Page.navigate", { url });
  }
  throw new Error("Unknown navigation.");
}
async function setLevel(s, level) {
  const L = Math.max(0, Math.min(LEVELS.length - 1, Number(level) | 0));
  if (L === s.level) return;
  s.level = L;
  if (s.state !== "live" || !s.tabId) return;
  await cdpTo(s.tabId, "Page.stopScreencast").catch(() => {});
  await startScreencast(s).catch(err => { if (classify(err) === "detached") recover(s, "the debugger link to the tab was lost"); });
}

/* ------------------------------------------------------------------ events from Chrome */

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (netEvent(source, method, params)) return;          // network route (network.js)
  const s = session;
  const ours = s && source.tabId === s.tabId;
  if (method === "Page.screencastFrame") {
    const ack = () => chrome.debugger.sendCommand(source, "Page.screencastFrameAck", { sessionId: params.sessionId }, () => void chrome.runtime.lastError);
    if (!ours) {
      ack();
      if (!starting && !(s && s.state === "starting")) { chrome.debugger.sendCommand(source, "Page.stopScreencast", {}, () => void chrome.runtime.lastError); }
      return;
    }
    const now = Date.now();
    const L = LEVELS[s.level] || LEVELS[START_LEVEL];
    const wait = Math.max(0, Math.round(1000 / L.fps) - (now - (s.lastAckAt || 0)));
    s.lastAckAt = now + wait;
    setTimeout(ack, wait);
    s.lastCast = now;
    s.navPendingUntil = 0;
    const md = params.metadata || {};
    if (md.deviceWidth && md.deviceHeight) s.viewport = { w: md.deviceWidth, h: md.deviceHeight };
    refreshCssViewport(s);                              // zoom can change without the picture size changing
    pushToHost(s, { type: "frame", data: params.data, seq: ++s.frameSeq, w: md.deviceWidth || 0, h: md.deviceHeight || 0 });
    pictureArrived(s);
    return;
  }
  if (!ours) return;
  const mainFrame = id => !s.mainFrameId || id === s.mainFrameId;
  if (method === "Page.frameStartedLoading" && mainFrame(params.frameId)) s.navPendingUntil = Date.now() + 8000;
  else if (method === "Page.frameNavigated" && params.frame && !params.frame.parentId) { s.mainFrameId = params.frame.id; s.navPendingUntil = 0; s.lastFrame = 0; }
  else if (method === "Page.frameStoppedLoading" && mainFrame(params.frameId)) s.navPendingUntil = 0;
  else if (method === "Inspector.targetCrashed") {
    log("the controlled tab's page crashed");
    chrome.tabs.reload(source.tabId, {}, () => void chrome.runtime.lastError);
    recover(s, "the page crashed and is being reloaded");
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const s = session;
  if (!s) return;
  netDetached(s, source.tabId);
  if (reason === "canceled_by_user") { stopSession("The owner cancelled Chrome Access with Chrome's debugging bar."); return; }
  if (source.tabId !== s.tabId) return;
  log("debugger detached:", reason);
  getTab(source.tabId).then(t => {
    if (session !== s || s.tabId !== source.tabId) return;
    if (t && controllable(s, t)) { recover(s, "Chrome detached from the tab (" + reason + ")"); return; }
    s.tabId = null;
    setState(s, "idle", t ? "The tab now shows a page that cannot be controlled. Pick another tab or open a new one." : "The controlled tab was closed. Pick another tab or open a new one.");
    pushTabs(s);
  });
});

chrome.windows.onRemoved.addListener(winId => {
  if (session && winId === session.windowId) stopSession("The shared Chrome window was closed.");
});

chrome.tabs.onRemoved.addListener(tabId => {
  const s = session;
  if (!s) return;
  if (tabId === s.hostTabId) { stopSession("The CloudDesk meeting tab was closed.", { notifyHost: false }); return; }
  if (tabId === s.tabId) {
    s.tabId = null;
    pickInitialTab(s).then(next => {
      if (session !== s || s.tabId) return;
      if (next) controlTab(s, next.id).catch(() => {});
      else setState(s, "idle", "The controlled tab was closed. Open a new tab to continue.");
    });
  }
  pushTabs(s);
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  const s = session;
  if (!s) return;
  if (s.tabId === removedTabId) { s.tabId = addedTabId; recover(s, "Chrome replaced the tab's page"); }
  pushTabs(s);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const s = session;
  if (!s || tab.windowId !== s.windowId) return;
  if (tabId === s.tabId && changeInfo.url) {
    // The controlled tab moved to a page that must not be controlled (Chrome page, Web Store, the CloudDesk site):
    // let go of it at once. The owner's tab itself is never changed.
    if (!controllable(s, tab)) {
      detachQuietly(tabId);
      s.tabId = null;
      setState(s, "idle", "The tab moved to a page that cannot be controlled. Pick another tab or open a new one.");
    }
  }
  if (tabId === s.tabId && (changeInfo.title || changeInfo.status === "complete")) s.tabTitle = (tab.title || "").slice(0, 200);
  if (changeInfo.url || changeInfo.title || changeInfo.status) pushTabs(s);
});

// The owner clicked one of the shared tabs in Chrome: the participant now controls that tab (both see the same).
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const s = session;
  if (!s || windowId !== s.windowId || tabId === s.tabId) return;
  getTab(tabId).then(t => {
    if (session === s && t && controllable(s, t) && t.active) enqueue(s, () => controlTab(s, tabId)).catch(() => {});
  });
});
chrome.tabs.onCreated.addListener(t => { if (session && t.windowId === session.windowId) pushTabs(session); });
chrome.tabs.onAttached.addListener((tabId, info) => { if (session && info.newWindowId === session.windowId) pushTabs(session); });
chrome.tabs.onDetached.addListener((tabId, info) => {
  const s = session;
  if (!s || info.oldWindowId !== s.windowId) return;
  if (tabId === s.tabId) {                                // moved out of the shared window: no longer in scope
    detachQuietly(tabId);
    s.tabId = null;
    setState(s, "idle", "The tab was moved out of the shared window. Pick another tab.");
  }
  pushTabs(s);
});

// Picture keeper: a visible tab paints by itself; a background tab gets a picture after input and about once a second.
setInterval(() => {
  const s = session;
  if (!s || s.state !== "live" || !s.tabId) return;
  const now = Date.now();
  const castAlive = now - s.lastCast < 3000;
  const want = now - s.lastInput < 2500 ? 300 : (castAlive ? 4000 : 1000);
  if (now - s.lastFrame > want) snapshotFrame(s);
}, 150);
// Watchdogs: the owner's page must be alive, the server must keep confirming, the time limit holds.
setInterval(() => {
  const s = session;
  if (!s) return;
  const now = Date.now();
  if (now - s.lastBeat > BEAT_TIMEOUT_MS) stopSession("Chrome Access stopped: the CloudDesk meeting page stopped responding.", { kind: "failed" });
  else if (now + (s.clockOffset || 0) > s.expiresAt) stopSession("Chrome Access stopped: the time limit was reached.", { kind: "failed" });
}, 2000);
setInterval(() => { if (session) checkWithServer(session); }, CHECK_EVERY_MS);

// After a worker restart nothing continues: let go of any tab this extension may still be attached to (detach is a
// no-op for tabs it is not attached to; other debuggers such as DevTools are not affected).
chrome.debugger.getTargets(targets => {
  for (const t of targets || []) if (t.attached && t.tabId) detachQuietly(t.tabId);
});
setBadge();

/* ------------------------------------------------------------------ already-open CloudDesk pages */

async function injectIntoOpenCloudDeskTabs() {
  try {
    const patterns = chrome.runtime.getManifest().content_scripts[0].matches;
    const tabs = await chromeCall(cb => chrome.tabs.query({ url: patterns }, cb));
    for (const t of tabs) {
      if (!t.id || !self.isCloudDeskUrl(t.url || "")) continue;
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["content.js"] }).catch(() => {});
    }
  } catch (err) { console.warn("CloudDesk could not prepare open tabs:", err.message); }
}
chrome.runtime.onInstalled.addListener(() => { injectIntoOpenCloudDeskTabs(); });
if (chrome.permissions && chrome.permissions.onAdded) chrome.permissions.onAdded.addListener(() => { injectIntoOpenCloudDeskTabs(); });

/* ------------------------------------------------------------------ message router */

async function handleMessage(msg, sender) {
  const cmd = msg && msg.cmd;
  const payload = (msg && msg.payload) || {};

  // This extension's own toolbar popup: status, pause / resume and stop (the owner's switch, even without the page).
  const ownPage = sender.id === chrome.runtime.id && (!sender.tab || (sender.url || "").startsWith(chrome.runtime.getURL("")));
  if (ownPage) {
    if (cmd === "status") return status();
    if (cmd === "stop") return stopSession("The owner stopped Chrome Access in the CloudDesk extension.");
    if (cmd === "pause" && session) { setPaused(session, !!payload.paused, "extension"); return status(); }
    throw new Error("Unknown command.");
  }

  if (!sender.tab || !sender.url || !self.isCloudDeskUrl(sender.url)) throw new Error("This page is not allowed to use CloudDesk Browser Control.");

  switch (cmd) {
    case "ping":
      return { ...status(), extensionId: chrome.runtime.id };
    case "pageOpened":                                   // a CloudDesk page (re)loaded in the owner's meeting tab
      if (session && session.hostTabId === sender.tab.id) await stopSession("The meeting page was reloaded.", { notifyHost: false });
      if (relay && relay.tabId === sender.tab.id) setRelay(false);
      return { ok: true };
    case "startSession":
      return startSession(payload, sender);
    case "heartbeat": {
      if (!session || payload.sessionId !== session.sid || sender.tab.id !== session.hostTabId) return { active: false };
      session.lastBeat = Date.now();
      return { active: true, state: session.state, paused: session.paused };
    }
    case "input": {
      const s = requireSession(payload, sender);
      const events = (Array.isArray(payload.events) ? payload.events : []).slice(0, MAX_EVENTS_PER_BATCH);
      if (s.paused) return { applied: 0, state: s.state, paused: true };
      if (!rateOk(s, events.length)) return { applied: 0, limited: true };
      // queued behind a tab switch that is still starting, so no input is lost; checked again for every event
      await enqueue(s, async () => {
        for (const ev of events) {
          if (!inputAllowed(s)) break;                     // a pause / stop takes effect between two events
          try { await handleEvent(s, ev); }
          catch (err) {
            if (classify(err) === "detached") { recover(s, "the debugger link to the tab was lost"); break; }
            console.warn("[CloudDesk] input skipped:", err.message);
          }
        }
      });
      return { applied: events.length };
    }
    case "nav": {
      const s = requireSession(payload, sender);
      if (s.paused) throw new Error("The owner has paused remote control.");
      await enqueue(s, () => {
        if (!inputAllowed(s)) throw new Error(s.paused ? "The owner has paused remote control." : "No tab is ready for control.");
        return navigate(s, String(payload.op || ""), payload.q);
      });
      return status();
    }
    case "stream": {
      const s = requireSession(payload, sender);
      await enqueue(s, () => setLevel(s, payload.level));
      return { level: s.level };
    }
    case "tabs":
    case "refresh": {
      const s = requireSession(payload, sender);
      if (cmd === "refresh") { s.lastFrame = 0; await snapshotFrame(s); }
      return { tabs: await tabList(s), activeId: s.tabId, state: s.state, paused: s.paused, title: s.tabTitle };
    }
    case "switchTab":
    case "newTab":
    case "closeTab": {
      const s = requireSession(payload, sender);
      if (s.paused) throw new Error("The owner has paused remote control.");
      if (cmd === "switchTab") await enqueue(s, () => switchTo(s, Number(payload.tabId)));
      else if (cmd === "newTab") await enqueue(s, () => newTab(s, String(payload.q || "").trim()));
      else await enqueue(s, () => closeTab(s, Number(payload.tabId)));
      return status();
    }
    case "release": {
      const s = requireSession(payload, sender);
      await enqueue(s, () => releaseAll(s));
      return { ok: true };
    }
    case "pause": {
      const s = requireSession(payload, sender);
      setPaused(s, !!payload.paused, "page");
      return status();
    }
    case "show": {                                       // "Show in Chrome": bring the controlled tab to the front
      const s = requireSession(payload, sender);
      if (!s.tabId) throw new Error("No tab is controlled right now.");
      await chromeCall(cb => chrome.tabs.update(s.tabId, { active: true }, cb));
      chrome.windows.update(s.windowId, { focused: true }, () => void chrome.runtime.lastError);
      return status();
    }
    /* network route (network.js) - owner side: the participant's choice, and the answers to relayed requests */
    case "netMode": {
      const s = requireSession(payload, sender);
      return netSetMode(s, String(payload.mode || ""));
    }
    case "netReply": {
      const s = requireSession(payload, sender);
      return netAnswer(s, String(payload.id || ""), payload.res);
    }
    /* network route - participant side: switched on by the participant in their own meeting tab */
    case "netRelay":
      return setRelay(!!payload.on, sender.tab);
    case "netFetch":
      requireRelay(sender);
      return relayFetch(payload.req || {});
    case "stop": {
      if (!session || payload.sessionId !== session.sid || sender.tab.id !== session.hostTabId) return { stopped: false };
      return stopSession(String(payload.reason || "Chrome Access was stopped by the owner.").slice(0, 200), { notifyHost: false, kind: payload.kind === "server" ? "server" : "revoked" });
    }
    default:
      throw new Error("Unknown command.");
  }
}

function setPaused(s, paused, by) {
  if (s.paused === paused) return;
  s.paused = paused;
  if (paused) enqueue(s, () => releaseAll(s)).catch(() => {});   // nothing stays pressed while the owner has control
  // While the owner has control, every request of the tab goes out on the owner's own connection (what the owner
  // types is never sent through the participant). The participant's choice comes back when control is given back.
  pushNet(s);
  setBadge();
  pushToHost(s, { type: "paused", paused, by });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender).then(
    result => sendResponse({ ok: true, result }),
    err => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) })
  );
  return true;
});

// Diagnostics only ("is the extension installed?") for CloudDesk pages where the content script cannot run.
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (!sender.url || !self.isCloudDeskUrl(sender.url) || !msg || msg.cmd !== "ping") { sendResponse({ ok: false }); return; }
  sendResponse({ ok: true, result: { version: VERSION, extensionId: chrome.runtime.id, external: true } });
});
