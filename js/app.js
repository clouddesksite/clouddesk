
/* ================================
   CloudDesk - Frontend JavaScript
================================ */

window.CloudDesk = window.CloudDesk || {};


const makeCode = () =>
  Array.from(
    { length: 6 },
    () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[
      Math.floor(Math.random() * 32)
    ]
  ).join("");

// Dusre device/PC se test karo to "localhost" us device ko point karta hai, isliye hostname use kar rahe hain.
const API_URL = (location.protocol === "file:" || !location.hostname)
  ? "http://localhost:3000"
  : (location.port && location.port !== "3000" ? `${location.protocol}//${location.hostname}:3000` : "");   // port 3000 ya https link (tunnel) = same server, koi alag port nahi
/* ---------- LOGIN STORAGE ----------
   Without "Remember me" the login lives in sessionStorage (gone when the browser / app is closed).
   With "Remember me" it lives in localStorage and survives closing the app and restarting Windows; the server then
   issues a 30-day login instead of 1 day. Log out removes it from both. Only the CloudDesk login token and the
   display name are stored, never a password. */
const AUTH_KEYS = new Set(["clouddesk-token", "clouddesk-user"]);
const authStore = {
  remembered() { try { return localStorage.getItem("clouddesk-remember") === "1"; } catch { return false; } },
  get(key) {
    try { return sessionStorage.getItem(key) ?? localStorage.getItem(key); } catch { return null; }
  },
  set(key, value, remember = authStore.remembered()) {
    try {
      (remember ? localStorage : sessionStorage).setItem(key, value);
      (remember ? sessionStorage : localStorage).removeItem(key);
    } catch {}
  },
  del(key) { try { sessionStorage.removeItem(key); localStorage.removeItem(key); } catch {} },
  // after a successful login (password, Google, or a hand-off from the desktop app)
  signedIn(token, name, remember) {
    try { if (remember) localStorage.setItem("clouddesk-remember", "1"); else localStorage.removeItem("clouddesk-remember"); } catch {}
    authStore.set("clouddesk-token", token, !!remember);
    if (name) authStore.set("clouddesk-user", name, !!remember);
  },
  signOut() { authStore.del("clouddesk-token"); authStore.del("clouddesk-user"); authStore.del("clouddesk-admin-token"); },
  // seconds left on the stored login (from the token itself), or 0 when it has expired / is unreadable
  secondsLeft() {
    const t = authStore.get("clouddesk-token");
    if (!t) return 0;
    try {
      const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return p.exp ? Math.max(0, p.exp - Date.now() / 1000) : 3600;
    } catch { return 0; }
  }
};
window.CloudDeskAuth = authStore;

/* ---------- ONE-TIME HAND-OFF FROM THE DESKTOP APP ----------
   meeting.html?room=CODE&role=host&handoff=<one-time code>&takeover=<app participant id>&accept=<request id>
   The CloudDesk app opens this in Google Chrome (Chrome Access is accepted from Chrome). The one-time code logs
   Chrome in as the same account; it is removed from the address bar before anything else happens. */
(() => {
  const q = new URLSearchParams(location.search);
  const code = q.get("handoff");
  if (!code) return;
  window.__cdHandoff = true;
  const clean = new URL(location.href);
  ["handoff", "takeover", "accept", "role", "name"].forEach(k => clean.searchParams.delete(k));
  history.replaceState(null, "", clean.toString());
  const show = text => { document.addEventListener("DOMContentLoaded", () => { document.body.innerHTML = `<main class="center-view"><div class="card auth"><h2>CloudDesk</h2><p class="muted">${text}</p></div></main>`; }); if (document.body) document.body.innerHTML = `<main class="center-view"><div class="card auth"><h2>CloudDesk</h2><p class="muted">${text}</p></div></main>`; };
  const toDashboard = location.pathname.endsWith("/dashboard.html");    // dashboard "Open Desktop App" (2.1.0 update)
  show(toDashboard ? "Signing you in to CloudDesk…" : window.CloudDeskDesktop ? "Opening your meeting in the CloudDesk app…" : "Opening your meeting in Chrome…");
  fetch(`${API_URL}/api/auth/handoff/redeem`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) })
    .then(r => r.json().then(b => ({ ok: r.ok, b })))
    .then(({ ok, b }) => {
      // the server's text is written for the meeting hand-off; a dashboard link gets its own (it was opened FROM the dashboard)
      if (!ok || !b.token) { show(toDashboard ? "This link has expired. Press Open Desktop App on the dashboard again." : (b.message || "This link has expired. Go back to the CloudDesk app and try again.")); return; }
      authStore.signedIn(b.token, b.user && b.user.name, b.remember);
      if (!toDashboard) try {
        const room = (q.get("room") || "").toUpperCase();
        sessionStorage.setItem("clouddesk-room-code", room);
        sessionStorage.setItem("clouddesk-room-role", q.get("role") === "host" ? "host" : "guest");
        if (q.get("name")) sessionStorage.setItem("clouddesk-room-name", q.get("name")); else sessionStorage.removeItem("clouddesk-room-name");
        if (q.get("takeover")) sessionStorage.setItem("clouddesk-takeover", q.get("takeover"));
        if (q.get("accept")) sessionStorage.setItem("clouddesk-accept-hint", q.get("accept"));
      } catch {}
      clean.searchParams.delete("room");
      location.replace(clean.pathname);
    })
    .catch(() => show("Cannot reach the CloudDesk server. Check that it is running, then try again from the app."));
})();

let micStream = null;
let cameraStream = null;
let screenStream = null;
let remotePeerId = null;   // the other participant's id (was an undeclared global: reading it before the first connection threw)
let tabAudioStream = null;   // Chrome Access: sound of the owner's shared tab (owner chose it in Chrome's tab picker)
let desktopAudioStream = null;   // Desktop Access "Share audio": the shared computer's whole system sound (Windows loopback)
// Mix microphone + captured browser/system audio during remote browser access.
// This keeps the mic button independent from camera and screen sharing.
let audioMixContext = null;
let audioMixKey = "";
let audioMixTrack = null;
let peerConnection = null;
let meetingSessionId = null;
let unreadChatCount = 0;

// 2.6.0: the server refused because this Basic account has used its 3 meetings -> the Premium dialog
function meetingQuotaUpsell(result) {
  if (!result || result.code !== "MEETING_QUOTA_REACHED" || !window.CloudDeskPremium) return false;
  window.CloudDeskPremium.showUpgrade({ text: (result.message || "CloudDesk Basic includes 3 meetings per account.") + " Premium is $1/month.", resetHelp: true });
  return true;
}

// Small helper used by the email-code / password-reset / contact features below.
async function postJson(path, body) {
  let response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {
    throw new Error("Cannot reach the CloudDesk server. Run START-CLOUDDESK.bat and keep the Backend window open.");
  }

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(result.message || "Request failed. Try again.");
  }

  return result;
}

CloudDesk.services = {
  generateCode: makeCode,

  /* ---------- LOGIN ---------- */
  async login(email, password, remember = false) {
    let response;
    try {
      response = await fetch(`${API_URL}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ email, password, remember: !!remember })
      });
    } catch {
      throw new Error("Cannot reach the CloudDesk server. Run START-CLOUDDESK.bat and keep the Backend window open.");
    }

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(result.message || "Login failed");
    }

    if (result.token) authStore.signedIn(result.token, result.user && result.user.name, !!remember);

    return result.user;
  },

  /* ---------- EMAIL CODE / PASSWORD RESET / CONTACT (backend: routes/auth.js) ---------- */
  register(data) {                           // { name, email, password } -> code emailed, nothing created yet
    return postJson("/api/auth/register", data);
  },

  async registerVerify(email, code) {        // creates the account after the emailed code was checked
    const result = await postJson("/api/auth/register/verify", { email, code });
    if (result.token) authStore.signedIn(result.token, result.user && result.user.name, false);
    return result.user;
  },

  registerResend(email) {
    return postJson("/api/auth/register/resend", { email });
  },

  sendCode(email, purpose) {                 // purpose: "reset"
    return postJson("/api/auth/send-code", { email, purpose });
  },

  verifyCode(email, code, purpose) {         // returns { verifyToken }
    return postJson("/api/auth/verify-code", { email, code, purpose });
  },

  resetPassword(data) {                      // { email, verifyToken, password }
    return postJson("/api/auth/reset-password", data);
  },

  sendContact(data) {                        // { name, email, message, screenshots? } -> goes to the official CloudDesk inbox
    return postJson("/api/auth/contact", data);
  },

  /* ---------- CREATE ROOM ---------- */
  async createRoom({ name, code, options, extensionProof }) {
    const token = authStore.get("clouddesk-token");

    if (!token) {
      throw new Error("Please login or signup to create a meeting.");
    }

    const response = await fetch(`${API_URL}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`
      },
      body: JSON.stringify({ name, code, options, extensionProof })
    });

    const result = await response.json();

    if (!response.ok) {
      meetingQuotaUpsell(result);                              // 2.6.0: Basic - 3 meetings per account
      throw new Error(result.message || "Could not create room");
    }

    return result.room;
  },

  /* ---------- JOIN ROOM ---------- */
  async joinRoom(code) {
    const token = authStore.get("clouddesk-token");

    if (!token) {
      throw new Error("Please login or signup to join a meeting.");
    }

    const response = await fetch(
      `${API_URL}/api/rooms/${encodeURIComponent(code)}`,
      {
        headers: {
          "Authorization": `Bearer ${token}`
        }
      }
    );

    const result = await response.json();

    if (!response.ok) {
      meetingQuotaUpsell(result);                              // 2.6.0: Basic - 3 meetings per account
      throw new Error(result.message || "Room not found");
    }

    return result.room;
  },
  /* ---------- MEDIA ---------- */
  toggleMicrophone(enabled) {
    if (micStream) micStream.getAudioTracks().forEach(track => track.enabled = enabled);
    return enabled;
  },
  toggleCamera(enabled) {
    if (cameraStream) cameraStream.getVideoTracks().forEach(track => track.enabled = enabled);
    return enabled;
  },
  async startScreenShare(options) {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("Screen sharing is not supported");
    screenStream = await navigator.mediaDevices.getDisplayMedia(options || { video: true });
    return screenStream;
  },
  stopScreenShare() {
    if (screenStream) screenStream.getTracks().forEach(track => track.stop());
    screenStream = null;
  },
  leaveMeeting() {
    [micStream, cameraStream, screenStream, tabAudioStream, desktopAudioStream].forEach(stream => {
      if (stream) stream.getTracks().forEach(track => track.stop());
    });
    micStream = cameraStream = screenStream = tabAudioStream = desktopAudioStream = null;
  }
};



/* ---------- CLOUDDESK UI ---------- */

(() => {
  if (window.__cdHandoff) return;            // a hand-off page logs in first, then loads the meeting again
  const { services: api } = CloudDesk;

  const $ = (selector, root = document) =>
    root.querySelector(selector);

  const $$ = (selector, root = document) =>
    [...root.querySelectorAll(selector)];

  /* ---------- LOCAL STORAGE ---------- */

  const store = {
    get(key) {
      if (AUTH_KEYS.has(key)) return authStore.get(key);
      try {
        return sessionStorage.getItem(key);
      } catch {
        return null;
      }
    },

    set(key, value) {
      if (AUTH_KEYS.has(key)) return authStore.set(key, value);
      try {
      sessionStorage.setItem(key, value);
      } catch {}
    },

    del(key) {
      if (AUTH_KEYS.has(key)) return authStore.del(key);
      try {
       sessionStorage.removeItem(key);
      } catch {}
    }
  };

  const page = location.pathname.split("/").pop() || "index.html";

  const state = {
    user: store.get("clouddesk-user"),
    mic: true,
    cam: false,
    sharing: false
  };
let signalTimer = null;
let signalCursor = 0;
let localParticipantId = storeSafeId();
window.__cdMeetingId = () => localParticipantId;   // 2.3.0: this page's participant id, read by js/meeting-privacy.js
let pendingIceCandidates = [];
let meetingReady = false;
let participantRoster = new Map();

function storeSafeId() {
  // Har meeting page load par NAYA id. (sessionStorage me save karne se duplicate tab me
  // dono ka id same ho jata tha aur ek dusre ke signals ignore ho jate the.)
  return (crypto.randomUUID ? crypto.randomUUID() : "p-" + Date.now() + "-" + Math.random().toString(36).slice(2));
}

  const go = url => location.assign(url);
  // After logging in, go back to the page that asked for the login (e.g. join.html), otherwise the dashboard.
  const RETURN_PAGES = ["dashboard.html", "about.html", "contact.html", "create.html", "join.html", "meeting.html", "subscription.html"];
  const rememberReturn = p => { try { if (RETURN_PAGES.includes(p)) sessionStorage.setItem("clouddesk-after-login", p); } catch {} };
  const afterLogin = () => {
    let p = "";
    try { p = sessionStorage.getItem("clouddesk-after-login") || ""; sessionStorage.removeItem("clouddesk-after-login"); } catch {}
    return RETURN_PAGES.includes(p) ? p : "dashboard.html";
  };


  /* ---------- AUTH GUARD ---------- */

  // A stored login that has expired is removed at once (and the server is asked once per page whether it is still
  // valid), so nobody lands on a page that then fails with "not logged in" errors.
  if (state.user && authStore.get("clouddesk-token") && authStore.secondsLeft() <= 0) {
    authStore.signOut();
    state.user = null;
    if (document.body.dataset.auth === "required") { state.redirecting = true; rememberReturn(page); location.replace("login.html?expired=1"); }
  }
  if (
    document.body.dataset.auth === "required" &&
    !state.user && !state.redirecting
  ) {
    rememberReturn(page);
    go("login.html");
  }
  if (document.body.dataset.auth === "required" && state.user && authStore.get("clouddesk-token")) {
    fetch(`${API_URL}/api/auth/me`, { headers: { Authorization: "Bearer " + authStore.get("clouddesk-token") } })
      .then(r => { if (r.status === 401) { authStore.signOut(); rememberReturn(page); location.replace("login.html?expired=1"); } })
      .catch(() => {});
  }

  if (
    ["login.html", "signup.html"].includes(page) &&
    state.user
  ) {
    go(afterLogin());
  }


  /* ---------- 2.2.0 ONLINE STATUS ----------
     Every open page of a logged-in user sends a heartbeat every 25 s (POST /api/presence/heartbeat). The server
     decides the client type and IP address itself; the desktop app adds this computer's MAC address and name
     (window.CloudDeskDesktop.deviceInfo). Closing the page or logging out tells the server at once (keepalive
     request, so it still goes out while the page closes). Normal users never see anybody's IP or MAC address. */
  const presence = (() => {
    const desk = () => window.CloudDeskDesktop || null;
    // One connection per tab / app window: the id is kept in this tab's sessionStorage, so reloading or moving to
    // another CloudDesk page continues the same connection instead of starting a new one.
    const CONN_KEY = "clouddesk-conn-id";
    let connId = "", timer = null, stopped = false, device = null, deviceAt = 0, interval = 25000;
    try { connId = sessionStorage.getItem(CONN_KEY) || ""; } catch {}
    const keepConn = id => { connId = id; try { id ? sessionStorage.setItem(CONN_KEY, id) : sessionStorage.removeItem(CONN_KEY); } catch {} };
    const token = () => authStore.get("clouddesk-token");
    const meetingCode = () => (page === "meeting.html" ? String(store.get("clouddesk-room-code") || "").toUpperCase() : "");
    async function deviceDetails() {
      const d = desk();
      if (!d || typeof d.deviceInfo !== "function") return null;
      if (device && Date.now() - deviceAt < 10 * 60 * 1000) return device;
      try { device = await d.deviceInfo(); deviceAt = Date.now(); } catch { device = null; }
      return device;
    }
    // Precise place (2.2.0): only if the person allows the browser's location. The browser asks once, on the
    // dashboard; the answer is remembered by the browser. The desktop app sends Windows' location itself.
    let geo = null, geoAt = 0, geoBusy = false;
    async function refreshPosition() {
      if (desk() || geoBusy || !navigator.geolocation || (geo && Date.now() - geoAt < 10 * 60 * 1000)) return;
      let st = "prompt";
      try { st = (await navigator.permissions.query({ name: "geolocation" })).state; } catch {}
      if (st === "denied" || (st === "prompt" && page !== "dashboard.html")) return;
      geoBusy = true;
      navigator.geolocation.getCurrentPosition(
        p => { geo = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }; geoAt = Date.now(); geoBusy = false; if (!stopped) beat(); },
        () => { geoBusy = false; },
        { enableHighAccuracy: false, timeout: 15000, maximumAge: 10 * 60 * 1000 });
    }
    let beating = false;
    async function beat() {
      if (stopped || !token() || !state.user || beating) return;   // never two at once (would open two connections)
      beating = true;
      try { await beatNow(); } finally { beating = false; }
    }
    async function beatNow() {
      const body = { connId, page, meetingCode: meetingCode(), client: desk() ? "desktop-app" : "browser" };
      const dev = await deviceDetails();
      if (dev) body.device = dev;
      if (geo) body.geo = geo;
      refreshPosition();
      try {
        const r = await fetch(`${API_URL}/api/presence/heartbeat`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token() }, body: JSON.stringify(body) });
        const b = await r.json().catch(() => ({}));
        if (r.ok && typeof b.connId === "string") keepConn(b.connId);
        if (r.ok && Number(b.interval) >= 5000) interval = Number(b.interval);
      } catch {}
    }
    function schedule() { clearTimeout(timer); if (!stopped) timer = setTimeout(() => beat().finally(schedule), interval); }
    function bye(reason) {
      stopped = true; clearTimeout(timer);
      if (!token() || !connId) return Promise.resolve();
      let sent = Promise.resolve();
      try {
        sent = fetch(`${API_URL}/api/presence/bye`, { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token() }, body: JSON.stringify({ connId, reason: reason || "closed" }) }).then(() => {}, () => {});
      } catch {}
      if (reason === "logout") keepConn(""); else connId = "";   // the next page of this tab picks the id up again
      return sent;                         // the desktop app waits for it before its window closes
    }
    function start() {
      if (!state.user || !token() || state.redirecting) return;
      stopped = false;
      if (!connId) { try { connId = sessionStorage.getItem(CONN_KEY) || ""; } catch {} }
      beat().finally(schedule);
    }
    // a page restored from the back/forward cache is open again: it starts a new connection
    window.addEventListener("pagehide", () => bye("closed"));
    window.addEventListener("pageshow", e => { if (e.persisted) start(); });
    return { start, bye, beat, get connId() { return connId; } };
  })();
  CloudDesk.presence = presence;
  presence.start();


  // Desktop app, first start: one short notice about what CloudDesk saves (shown once, then never again).
  (async () => {
    const d = window.CloudDeskDesktop;
    if (!d || !d.privacyNotice || page === "meeting.html") return;
    let st = null;
    try { st = await d.privacyNotice.state(); } catch {}
    if (!st || st.shown) return;
    const host = document.querySelector("main") || document.body;
    const box = document.createElement("div");
    box.className = "privacy-notice";
    box.id = "privacyNotice";
    box.setAttribute("role", "status");
    box.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-shield"/></svg><p><b>Privacy:</b> CloudDesk saves your online status, IP address and approximate place (your exact place only if you allow location), and in the desktop app your computer name and MAC address, for security. Only CloudDesk admins can see them.</p><button class="btn btn-primary btn-sm" type="button" id="privacyNoticeOk">OK, got it</button>';
    host.prepend(box);
    box.querySelector("button").addEventListener("click", async () => { box.remove(); try { await d.privacyNotice.ack(); } catch {} });
  })();


  /* ---------- TOAST ---------- */

  function toast(message, type = "info") {
    const container = $("#toasts");
    if (!container) return;

    const t = document.createElement("div");
    t.className = "toast " + type;
    t.textContent = message;

    container.append(t);

    setTimeout(() => t.remove(), 3500);
  }


  /* ---------- MODAL ---------- */

  const closeModal = () => {
    const modal = $("#modal");
    if (modal) modal.hidden = true;
  };

  function confirmModal(title, text, label, onOk) {
    const modal = $("#modal");
    if (!modal) return;

    $("#modalTitle").textContent = title;
    $("#modalText").textContent = text;
    $("#modalOk").textContent = label;

    modal.hidden = false;
    $("#modalOk").focus();

    $("#modalOk").onclick = () => {
      closeModal();
      onOk();
    };
  }

  $("#modal")?.addEventListener("click", e => {
    if (
      e.target.id === "modal" ||
      e.target.hasAttribute("data-modal-close")
    ) {
      closeModal();
    }
  });


  /* ---------- THEME ---------- */

  const savedTheme = store.get("clouddesk-theme");

  if (savedTheme) {
    document.documentElement.dataset.theme = savedTheme;
  }

  $("#themeToggle")?.addEventListener("click", () => {
    const theme =
      document.documentElement.dataset.theme === "dark"
        ? "light"
        : "dark";

    document.documentElement.dataset.theme = theme;
    store.set("clouddesk-theme", theme);
    // 2.3.1: remembered across visits only with functional cookie consent (otherwise only for this tab)
    try { if (window.CloudXConsent && CloudXConsent.allows("functional")) localStorage.setItem("clouddesk-theme", theme); else localStorage.removeItem("clouddesk-theme"); } catch {}
  });


  /* ---------- HEADER ---------- */

  // Guests can only access Home. Protected pages redirect to Login.
  const protectedPages = new Set(["about.html", "contact.html", "dashboard.html", "create.html", "join.html", "meeting.html"]);

  document.addEventListener("click", e => {
    const link = e.target.closest("a[href]");
    if (!link || state.user) return;

    const href = (link.getAttribute("href") || "").split("#")[0].split("?")[0];
    if (protectedPages.has(href)) {
      e.preventDefault();
      rememberReturn(href);
      go("login.html");
    }
  });

  $$("#topLinks a").forEach(a => {
    a.classList.toggle(
      "active",
      a.getAttribute("href") === page
    );
    a.toggleAttribute("aria-current", a.getAttribute("href") === page);
    if (a.hasAttribute("aria-current")) a.setAttribute("aria-current", "page");
  });

  $("#menuBtn")?.addEventListener("click", e => {
    const open = $("#topLinks")?.classList.toggle("open");
    e.currentTarget.setAttribute("aria-expanded", open);
  });

  if (state.user) {
    if ($("#guestActions")) {
      $("#guestActions").hidden = true;
    }

    if ($("#userMenu")) {
      $("#userMenu").hidden = false;
    }

    $$("[data-auth-only]").forEach(el => {
      el.hidden = false;
    });

    // Navbar "Admin" link: added to the page ONLY when the SERVER says this login belongs to one of the two admin
    // accounts. Nobody else gets it in the page at all; the admin page and every admin API are checked on the server.
    if (authStore.get("clouddesk-token")) {
      fetch(`${API_URL}/api/auth/me`, { headers: { Authorization: "Bearer " + authStore.get("clouddesk-token") }, cache: "no-store" })
        .then(r => (r.ok ? r.json() : null))
        .then(b => {
          if (!b || !b.user || b.user.isAdmin !== true) return;
          const nav = $("#topLinks");
          if (nav && !nav.querySelector("[data-admin-link]")) {
            const a = document.createElement("a");
            a.href = "admin"; a.textContent = "Admin"; a.dataset.adminLink = "";
            nav.appendChild(a);
          }
        })
        .catch(() => {});
    }

    const initials = state.user
      .split(" ")
      .map(word => word[0])
      .join("")
      .slice(0, 2)
      .toUpperCase();

    $$(".avatar").forEach(avatar => {
      if (avatar.closest("#userMenu")) {
        avatar.textContent = initials;
      }
    });

    $$("[data-user-name]").forEach(element => {
      element.textContent = state.user.split(" ")[0];
    });
    $$("[data-user-full-name]").forEach(element => { element.textContent = state.user; });
    $$("[data-start-link]").forEach(a => { a.href = "dashboard.html"; if (a.childElementCount === 0) a.textContent = "Open dashboard"; else a.firstChild.textContent = "Open dashboard "; });
  }

  const dd = $("#userMenuList");
  const ddBtn = $("#userMenuBtn");

  const toggleDD = open => {
    if (!dd || !ddBtn) return;

    dd.hidden = !open;
    ddBtn.setAttribute("aria-expanded", open);
  };

  ddBtn?.addEventListener("click", e => {
    e.stopPropagation();
    toggleDD(dd.hidden);
  });

  document.addEventListener("click", () => {
    toggleDD(false);
  });

  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      toggleDD(false);
      closeModal();
    }
  });


  /* ---------- FORM HELPERS ---------- */

  const setErr = (input, message) => {
    if (!input) return false;

    input.classList.toggle("invalid", !!message);
    input.setAttribute("aria-invalid", !!message);

    const errorElement =
      input.parentElement?.querySelector(".err") || input.closest(".field")?.querySelector(".err");

    if (errorElement) {
      errorElement.textContent = message || "";
    }

    return !message;
  };

  const emailOk = value =>
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

  // Only real-looking Gmail addresses are accepted (6-30 chars, letters/numbers/dots, no "+" tricks).
  // The format check only filters obvious junk; the emailed verification code proves the inbox really exists.
  const gmailOk = value =>
    /^(?!.*\.\.)[a-z0-9][a-z0-9.]{4,28}[a-z0-9]@gmail\.com$/i.test(String(value).trim());

  async function withLoading(button, fn) {
    if (button) button.classList.add("loading");

    try {
      return await fn();
    } finally {
      if (button) button.classList.remove("loading");
    }
  }

  const signIn = name => {
    store.set("clouddesk-user", name);
    go(afterLogin());
  };


  /* ---------- LOGIN FORM ---------- */

  // Show / hide password on the login page (the eye button next to the field). It only changes what is shown.
  $$(".pw-field .eye").forEach(btn => {
    btn.addEventListener("mousedown", e => e.preventDefault());       // keep the cursor in the password field
    btn.addEventListener("click", () => {
      const input = btn.closest(".pw-field")?.querySelector("input");
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.setAttribute("aria-pressed", String(show));
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      btn.title = show ? "Hide password" : "Show password";
      btn.classList.toggle("on", show);
    });
  });

  $("#loginForm")?.addEventListener("submit", async e => {
    e.preventDefault();

    const em = $("#lEmail");
    const pw = $("#lPass");

    if (
      ![
        setErr(
          em,
          gmailOk(em.value) ? "" : "Use your Gmail address (name@gmail.com)"
        ),
        setErr(
          pw,
          pw.value ? "" : "Password is required"
        )
      ].every(Boolean)
    ) {
      return;
    }

    try {
      const remember = !!$("#remember")?.checked;
      const user = await withLoading(e.submitter, () =>
        api.login(em.value.trim(), pw.value, remember)
      );
      rememberEmail(em.value.trim());

      signIn(user.name);
    } catch (err) {
      toast(err.message || "Login failed. Try again.", "error");
    }
  });


  /* ---------- LOGIN PAGE EXTRAS: Remember me, recent accounts, Google ---------- */

  // Email addresses that logged in on this computer before (never passwords), offered as suggestions in the
  // email field — like the browser's own list on the website, and the same in the desktop app.
  function recentEmails() { try { return JSON.parse(localStorage.getItem("clouddesk-recent-emails") || "[]").filter(x => typeof x === "string").slice(0, 5); } catch { return []; } }
  function rememberEmail(email) {
    if (!(window.CloudXConsent && CloudXConsent.allows("functional"))) return;   // 2.3.1: functional consent only
    try { localStorage.setItem("clouddesk-recent-emails", JSON.stringify([email.toLowerCase(), ...recentEmails().filter(x => x !== email.toLowerCase())].slice(0, 5))); } catch {}
  }
  if ($("#loginForm")) {
    const box = $("#remember");
    if (box) box.checked = authStore.remembered() || !!window.CloudDeskDesktop;    // the app remembers by default
    const list = recentEmails();
    const em = $("#lEmail");
    if (em && list.length) {
      const dl = document.createElement("datalist");
      dl.id = "recentEmails";
      list.forEach(x => { const o = document.createElement("option"); o.value = x; dl.append(o); });
      document.body.append(dl);
      em.setAttribute("list", "recentEmails");
      if (!em.value) em.value = list[0];
    }
    if (new URLSearchParams(location.search).get("expired")) setTimeout(() => toast("Your login has expired. Please log in again.", "info"), 300);
  }

  // "Continue with Google" (only when the server owner turned Google sign-in on in backend/.env).
  async function setupGoogleButtons() {
    const buttons = $$("[data-google-login]");
    if (!buttons.length) return;
    let enabled = false;
    try { enabled = !!(await (await fetch(`${API_URL}/api/auth/google/config`)).json()).enabled; } catch {}
    // 2.5.0: Google refuses sign-in inside an app's embedded web view (the CloudDesk Android app): email login there.
    if (/CloudDeskAndroid/.test(navigator.userAgent)) enabled = false;
    buttons.forEach(b => { b.closest(".google-block")?.removeAttribute("hidden"); b.hidden = !enabled; });
    $$(".google-block").forEach(el => { el.hidden = !enabled; });
  }
  setupGoogleButtons();
  let googleWait = null;
  async function googleLogin(button) {
    const remember = !!$("#remember")?.checked || !$("#remember");
    const app = window.CloudDeskDesktop;
    if (!app || !app.openSignIn) {
      location.assign(`${API_URL}/api/auth/google/start?remember=${remember ? 1 : 0}`);
      return;
    }
    // Desktop app: Google's page opens in the normal browser (where the Google accounts are signed in; Google does
    // not allow its sign-in inside app windows). The app waits here until that sign-in has finished.
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const nonce = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const r = await app.openSignIn(`${location.origin}/api/auth/google/start?desktop=1&remember=${remember ? 1 : 0}&nonce=${nonce}`);
    if (!r || !r.ok) { toast((r && r.message) || "Could not open the browser for Google sign-in", "error"); return; }
    button?.classList.add("loading");
    toast("Choose your Google account in the browser window that opened. This page continues by itself.", "info");
    clearInterval(googleWait);
    const until = Date.now() + 5 * 60 * 1000;
    googleWait = setInterval(async () => {
      if (Date.now() > until) { clearInterval(googleWait); button?.classList.remove("loading"); toast("Google sign-in timed out. Press the button to try again.", "warn"); return; }
      try {
        const res = await fetch(`${API_URL}/api/auth/google/desktop-poll`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ nonce }) });
        if (res.status !== 200) return;
        const b = await res.json();
        clearInterval(googleWait);
        authStore.signedIn(b.token, b.user && b.user.name, !!b.remember);
        if (b.user && b.user.email) rememberEmail(b.user.email);
        app.focusWindow && app.focusWindow();
        signIn(b.user.name);
      } catch {}
    }, 1500);
  }
  document.addEventListener("click", e => {
    const b = e.target.closest("[data-google-login]");
    if (b) { e.preventDefault(); googleLogin(b); }
  });
  // google-done.html: the end of the website's Google sign-in (and the browser side of the app's)
  if (page === "google-done.html") {
    const h = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, "", location.pathname);
    const msg = $("#googleMsg");
    if (h.get("error")) { if (msg) msg.textContent = h.get("error"); $("#googleBack")?.removeAttribute("hidden"); }
    else if (h.get("desktop")) { if (msg) msg.textContent = "You are signed in. Go back to the CloudDesk app — it continues by itself. You can close this tab."; }
    else if (h.get("token")) {
      authStore.signedIn(h.get("token"), h.get("name") || "", h.get("remember") === "1");
      if (msg) msg.textContent = "Signed in. Opening your dashboard…";
      setTimeout(() => location.replace(afterLogin()), 300);
    } else if (msg) msg.textContent = "Nothing to do here.";
  }

  /* ---------- SIGNUP FORM ---------- */

  $("#signupForm")?.addEventListener("submit", async e => {
    e.preventDefault();

    const n = $("#sName");
    const em = $("#sEmail");
    const p = $("#sPass");
    const p2 = $("#sPass2");

    if (
      ![
        setErr(
          n,
          n.value.trim() ? "" : "Name is required"
        ),
        setErr(
          em,
          gmailOk(em.value) ? "" : "Use your Gmail address (name@gmail.com)"
        ),
        setErr(
          p,
          p.value.length >= 8
            ? ""
            : "Use at least 8 characters"
        ),
        setErr(
          p2,
          p2.value && p2.value === p.value
            ? ""
            : "Passwords do not match"
        )
      ].every(Boolean)
    ) {
      return;
    }

    try {
      const email = em.value.trim().toLowerCase();

      // Step 1: the server keeps the sign-up (password hashed) and emails a 6-digit code. The account is created
      // only after the code is verified (verify-code.html). The password is not stored in the browser.
      const sent = await withLoading(e.submitter, () => api.register({ name: n.value.trim(), email, password: p.value }));

      store.set("clouddesk-flow", JSON.stringify({ mode: "signup", email, resendIn: sent.resendIn || 60 }));

      go("verify-code.html");
    } catch (err) {
      toast(err.message || "Signup failed. Try again.", "error");
    }
  });


  /* ---------- CONTACT FORM ---------- */

  // Contact Us screenshots: up to 3 pictures, each made smaller than 1.5 MB in the browser before sending
  const CONTACT_SHOT_MAX = 3, CONTACT_SHOT_BYTES = 1.4 * 1024 * 1024, CONTACT_SHOT_TYPES = ["image/png", "image/jpeg", "image/webp"];
  function contactShotsProblem(files) {
    if (files.length > CONTACT_SHOT_MAX) return `You can attach up to ${CONTACT_SHOT_MAX} screenshots.`;
    if (files.some(f => !CONTACT_SHOT_TYPES.includes(f.type))) return "Screenshots must be PNG, JPEG or WebP pictures.";
    if (files.some(f => f.size > 25 * 1024 * 1024)) return "One of the pictures is too large.";
    return "";
  }
  function showContactShots(files) {
    const info = $("#cShotsInfo");
    if (info) info.textContent = files.length ? files.map(f => f.name).join(", ") : "PNG, JPEG or WebP. Helpful if you had a problem in a meeting.";
  }
  const fileToDataUrl = file => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  async function readContactShot(file) {
    if (file.size <= CONTACT_SHOT_BYTES) return { data: await fileToDataUrl(file) };
    const img = new Image();                                   // too large: resize and send as JPEG
    const url = URL.createObjectURL(file);
    try {
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
      for (const [side, quality] of [[1920, 0.85], [1600, 0.75], [1280, 0.65], [1024, 0.6]]) {
        const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        const data = c.toDataURL("image/jpeg", quality);
        if (data.length * 0.75 <= CONTACT_SHOT_BYTES) return { data };
      }
      throw new Error("too large");
    } finally { URL.revokeObjectURL(url); }
  }
  $("#cShots")?.addEventListener("change", e => {
    const files = [...e.target.files];
    setErr(e.target, contactShotsProblem(files));
    showContactShots(files);
  });

  $("#contactForm")?.addEventListener("submit", async e => {
    e.preventDefault();

    const n = $("#cName");
    const em = $("#cEmail");
    const m = $("#cMsg");
    const shotInput = $("#cShots");
    const shotFiles = shotInput ? [...shotInput.files] : [];
    if (shotInput && !setErr(shotInput, contactShotsProblem(shotFiles))) return;

    if (
      ![
        setErr(
          n,
          n.value.trim() ? "" : "Name is required"
        ),
        setErr(
          em,
          emailOk(em.value) ? "" : "Enter a valid email"
        ),
        setErr(
          m,
          m.value.trim().length > 9
            ? ""
            : "Message is too short"
        )
      ].every(Boolean)
    ) {
      return;
    }

    try {
      await withLoading(e.submitter, async () => {
        let screenshots;
        try { screenshots = await Promise.all(shotFiles.map(readContactShot)); }
        catch { throw new Error("A screenshot could not be read. Please choose it again."); }
        return api.sendContact({
          name: n.value.trim(),
          email: em.value.trim(),
          message: m.value.trim(),
          ...(screenshots.length ? { screenshots } : {})
        });
      });

      toast("Message sent. We'll reply soon!", "success");
      e.target.reset();
      showContactShots([]);
    } catch (err) {
      toast(err.message || "Could not send your message. Try again.", "error");
    }
  });


  /* ---------- FORGOT PASSWORD / EMAIL VERIFICATION (3 pages) ---------- */

  // The 3 pages share one small object kept in sessionStorage:
  // { mode: "reset" | "signup", email, name?, password?, verifyToken? }
  const flow = {
    get() {
      try { return JSON.parse(store.get("clouddesk-flow") || "null"); } catch { return null; }
    },
    set(value) { store.set("clouddesk-flow", JSON.stringify(value)); },
    clear() { store.del("clouddesk-flow"); }
  };

  // Same idea as setErr, but the error text lives in the surrounding .field
  const fieldErr = (input, message) => {
    if (!input) return false;

    input.classList.toggle("invalid", !!message);
    input.setAttribute("aria-invalid", !!message);

    const errorElement = input.closest(".field")?.querySelector(".err");
    if (errorElement) errorElement.textContent = message || "";

    return !message;
  };


  /* ----- Page 1: forgot-password.html ----- */

  $("#emailForm")?.addEventListener("submit", async e => {
    e.preventDefault();

    const em = $("#email");
    const email = em.value.trim().toLowerCase();

    if (!fieldErr(em, gmailOk(email) ? "" : "Enter your Gmail address (name@gmail.com)")) return;

    try {
      const sent = await withLoading(e.submitter, () => api.sendCode(email, "reset"));
      flow.set({ mode: "reset", email, resendIn: sent.resendIn || 60 });
      go("verify-code.html");
    } catch (err) {
      toast(err.message || "Could not send the code. Try again.", "error");
    }
  });


  /* ----- Page 2: verify-code.html ----- */

  if ($("#verifyForm")) {
    const f = flow.get();

    if (!f || !f.email) {
      go("forgot-password.html");
    } else {
      const boxes = $$(".otp-input");
      const resend = $("#resendLink");

      if ($("#userEmail")) $("#userEmail").textContent = f.email;

      // Signing up? "Back" should return to the signup page instead.
      const backLink = $(".back-link");
      if (backLink && f.mode === "signup") {
        backLink.href = "signup.html";
        if (backLink.lastChild) backLink.lastChild.textContent = " Back to Signup";
      }

      const otpErr = message => {
        boxes.forEach(b => b.classList.toggle("invalid", !!message));
        if ($("#otpErr")) $("#otpErr").textContent = message || "";
        return !message;
      };

      boxes[0]?.focus();

      boxes.forEach((box, i) => {
        box.addEventListener("input", () => {
          box.value = box.value.replace(/\D/g, "").slice(0, 1);
          otpErr("");
          if (box.value && boxes[i + 1]) boxes[i + 1].focus();
        });

        box.addEventListener("keydown", ev => {
          if (ev.key === "Backspace" && !box.value && boxes[i - 1]) {
            boxes[i - 1].value = "";
            boxes[i - 1].focus();
          }
          if (ev.key === "ArrowLeft" && boxes[i - 1]) boxes[i - 1].focus();
          if (ev.key === "ArrowRight" && boxes[i + 1]) boxes[i + 1].focus();
        });

        box.addEventListener("paste", ev => {
          const digits = (ev.clipboardData?.getData("text") || "").replace(/\D/g, "").slice(0, boxes.length);
          if (!digits) return;

          ev.preventDefault();
          [...digits].forEach((d, k) => { boxes[k].value = d; });
          boxes[Math.min(digits.length, boxes.length - 1)].focus();
        });
      });

      // Resend link with a 30 second cooldown
      let cooldown = 0;
      let cooldownTimer = null;

      const startCooldown = seconds => {
        cooldown = seconds;
        clearInterval(cooldownTimer);

        const label = resend?.querySelector("b") || resend;

        const render = () => {
          if (label) label.textContent = cooldown > 0 ? `Resend in ${cooldown}s` : "Resend Code";
        };

        render();

        cooldownTimer = setInterval(() => {
          cooldown -= 1;
          render();
          if (cooldown <= 0) clearInterval(cooldownTimer);
        }, 1000);
      };

      startCooldown(Number(f.resendIn) || 60);   // a code was just sent

      resend?.addEventListener("click", async ev => {
        ev.preventDefault();
        if (cooldown > 0) return;

        try {
          const r = f.mode === "signup" ? await api.registerResend(f.email) : await api.sendCode(f.email, "reset");
          toast("A new code has been sent to your email. The previous code no longer works.", "success");
          boxes.forEach(b => { b.value = ""; });
          boxes[0]?.focus();
          startCooldown(Number(r.resendIn) || 60);
        } catch (err) {
          toast(err.message || "Could not resend the code.", "error");
        }
      });

      $("#verifyForm").addEventListener("submit", async e => {
        e.preventDefault();

        const code = boxes.map(b => b.value).join("");

        if (!otpErr(code.length === boxes.length ? "" : "Enter the 6-digit code")) return;

        try {
          await withLoading(e.submitter, async () => {
            if (f.mode === "signup") {
              // The server checks the code and only then creates the account (and logs the user in)
              const user = await api.registerVerify(f.email, code);
              flow.clear();
              signIn(user.name);
            } else {
              const result = await api.verifyCode(f.email, code, "reset");
              flow.set({ mode: "reset", email: f.email, verifyToken: result.verifyToken });
              go("reset-password.html");
            }
          });
        } catch (err) {
          otpErr(err.message || "Wrong code. Try again.");
        }
      });
    }
  }


  /* ----- Page 3: reset-password.html ----- */

  if ($("#resetForm")) {
    const f = flow.get();

    if (!f || f.mode !== "reset" || !f.verifyToken) {
      go("forgot-password.html");
    } else {
      if ($("#stepEmail")) $("#stepEmail").textContent = f.email;

      $$(".eye").forEach(btn => {
        btn.addEventListener("click", () => {
          const input = btn.closest(".input-ic")?.querySelector("input");
          if (!input) return;

          const show = input.type === "password";
          input.type = show ? "text" : "password";
          btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
        });
      });

      $("#resetForm").addEventListener("submit", async e => {
        e.preventDefault();

        const p = $("#newPassword");
        const p2 = $("#confirmPassword");

        if (
          ![
            fieldErr(p, p.value.length >= 8 ? "" : "Use at least 8 characters"),
            fieldErr(p2, p2.value && p2.value === p.value ? "" : "Passwords do not match")
          ].every(Boolean)
        ) {
          return;
        }

        try {
          await withLoading(e.submitter, () =>
            api.resetPassword({ email: f.email, verifyToken: f.verifyToken, password: p.value })
          );

          flow.clear();
          toast("Password updated. Please log in.", "success");
          setTimeout(() => go("login.html"), 1200);
        } catch (err) {
          toast(err.message || "Could not reset the password. Try again.", "error");
        }
      });
    }
  }


  /* ---------- CREATE MEETING ---------- */

  if ($("#roomCode")) {
    $("#roomCode").value = api.generateCode();
  }

  // Meeting names: one line, no control characters, at most 60 characters (the server applies the same rule).
  function cleanMeetingName(value) {
    return String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  }
  $("#meetingName")?.addEventListener("input", e => { if (e.target.classList.contains("invalid")) fieldErr(e.target, ""); });
  if ($("#meetingName") && !$("#meetingName").value) setTimeout(() => $("#meetingName")?.focus(), 50);

  $("#createForm")?.addEventListener("submit", async e => {
    e.preventDefault();

    // The meeting name is chosen by the host (shown in the meeting and in "Recent meetings" on the dashboard).
    const nameInput = $("#meetingName");
    const meetingName = nameInput ? cleanMeetingName(nameInput.value) : "My Meeting";
    if (nameInput && !fieldErr(nameInput, !meetingName ? "Enter a name for this meeting" : meetingName.length < 2 ? "The name is too short (at least 2 characters)" : "")) {
      nameInput.focus();
      return;
    }

    const browserControl = $("#browserControlToggle") ? $("#browserControlToggle").checked : true;
    let extensionProof = null;
    if (browserControl && window.CloudDeskDesktop) extensionProof = { desktopApp: true };   // the desktop app has no Chrome extension
    else if (browserControl) {
      const check = await refreshExtensionStatus();
      extensionProof = ext() ? ext().proofOf(check) : null;
      if (!extensionProof) {
        toast("Install and turn on the CloudDesk Browser Control extension first.", "warn");
        return;
      }
    }

    try {
      const room = await withLoading(e.submitter, () =>
        api.createRoom({
          name: meetingName,
          code: $("#roomCode").value,
          options: { browserControl },
          extensionProof
        })
      );

      store.set("clouddesk-room-code", room.code || room.id);
      store.set("clouddesk-room-name", room.name || meetingName);
      store.set("clouddesk-room-role", "host");
      store.set("clouddesk-room-browser-control", browserControl ? "1" : "0");

      toast("Meeting ready", "success");

      setTimeout(() => go("meeting.html"), 500);
    } catch (err) {
      toast(err.message || "Could not create meeting", "error");
    }
  });


  /* ---------- STATUS HELPER ---------- */

  const setStatus = (element, status, text) => {
    if (!element) return;

    element.dataset.state = status;

    const span = $("span", element);
    if (span) span.textContent = text;
  };


  /* ---------- JOIN MEETING ---------- */

  $("#joinForm")?.addEventListener("submit", async e => {
    e.preventDefault();

    const input = $("#joinCode");
    const status = $("#joinStatus");
    const code = input.value.trim().toUpperCase();

    if (
      !setErr(
        input,
        /^[A-Z0-9]{6}$/.test(code)
          ? ""
          : "Enter a valid 6-character code"
      )
    ) {
      return setStatus(status, "error", "Invalid code");
    }

    setStatus(status, "connecting", "Connecting…");

    try {
      const room = await withLoading(e.submitter, () =>
        api.joinRoom(code)
      );

      store.set("clouddesk-room-code", room.code || room.id);
      store.set("clouddesk-room-name", room.name || "");
      store.set("clouddesk-room-role", "guest");
      store.set("clouddesk-room-browser-control", room.options?.browserControl === false ? "0" : "1");

      setStatus(status, "connected", "Connected");
      toast("Joined " + code, "success");

      setTimeout(() => go("meeting.html"), 600);
    } catch (err) {
      setStatus(status, "error", err.message);
      toast(err.message || "Could not join meeting", "error");
    }
  });


  let dashboardStats = null;

  async function loadDashboardStats() {
    const token = store.get("clouddesk-token");
    if (!token) return;
    try {
      const response = await fetch(`${API_URL}/api/meetings/stats`, { headers: { "Authorization": `Bearer ${token}` } });
      if (!response.ok) return;
      const stats = await response.json();
      dashboardStats = stats;
      if ($("#totalMeetings")) $("#totalMeetings").textContent = stats.totalMeetings || 0;
      if ($("#hoursShared")) {
        const hours = Number(stats.totalSeconds || 0) / 3600;
        $("#hoursShared").textContent = `${hours.toFixed(hours >= 10 ? 0 : 1)}h`;
      }
      if ($("#activeCount")) $("#activeCount").textContent = stats.activeCount || 0;
      if ($("#activityList")) {
        const recentActivity = Array.isArray(stats.recent) ? stats.recent.slice(0, 3).map(room => [`You attended ${room.name}`, room.date]) : [];
        $("#activityList").innerHTML = recentActivity.length
          ? recentActivity.map(([text, when]) => `<li><span class="grow">${escapeHtml(text)}</span><small>${escapeHtml(when)}</small></li>`).join("")
          : '<li class="empty">No activity yet</li>';
      }
    } catch {}
  }

  /* ---------- DASHBOARD ---------- */

  if ($("#recentRooms")) {
    // Dashboard is driven only by real backend meeting sessions.
    // No hard-coded/demo rooms are rendered here.
    const renderDashboard = stats => {
      const pill = status => `<span class="pill ${status === "ended" ? "ended" : "live"}">${status === "ended" ? "Ended" : "Live"}</span>`;
      const recent = Array.isArray(stats?.recent) ? stats.recent : [];
      const meetIc = '<span class="avatar sm list-ic"><svg class="ic"><use href="#i-cam"/></svg></span>';
      // 2.2.1: the activity report (PDF) of each access session in the meeting: view or download
      const tm = d => { try { return new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
      const reportChips = room => !Array.isArray(room.reports) || !room.reports.length ? "" : `<span class="dash-reports">${room.reports.map(r =>
        `<span class="dash-report"><svg class="ic"><use href="#i-download"/></svg><b>PDF</b> ${escapeHtml(r.mode === "desktop" ? "Desktop Access" : "Chrome Access")} · ${escapeHtml(tm(r.startedAt))}` +
        `<a href="${escapeHtml(r.viewUrl)}" target="_blank" rel="noopener" data-report-view>View</a><a href="${escapeHtml(r.downloadUrl)}" download="${escapeHtml(r.fileName || "CloudDesk-Activity-Report.pdf")}">Download</a></span>`).join("")}</span>`;
      $("#recentRooms").innerHTML = recent.length
        ? recent.map(room => `<li class="${room.reports?.length ? "has-reports" : ""}">${meetIc}<span class="grow">${escapeHtml(room.name)}<small>${escapeHtml(room.date)}</small>${reportChips(room)}</span>${pill(room.status)}</li>`).join("")
        : '<li class="empty">No meetings yet — create one to get started</li>';

      const act = $("#activityList");
      if (act && !stats && act.querySelector("li.empty")) act.innerHTML = '<li class="empty">No activity yet</li>';
      const active = Array.isArray(stats?.activeSessions) ? stats.activeSessions : [];
      if ($("#activeCount")) $("#activeCount").textContent = active.length;
      if ($("#activeSessions")) {
        $("#activeSessions").innerHTML = active.length
          ? active.map(room => `<li><span class="status-dot on"></span><span class="grow">${escapeHtml(room.name)}<small>${room.people} participant${room.people === 1 ? "" : "s"}</small></span><a class="btn btn-primary btn-sm" href="meeting.html?room=${encodeURIComponent(room.code)}">Open</a></li>`).join("")
          : '<li class="empty">No active sessions right now</li>';
      }
    };

    loadDashboardStats().then(() => renderDashboard(dashboardStats));
    // Refresh so the dashboard changes from Live to Ended immediately after a call finishes.
    setInterval(async () => {
      await loadDashboardStats();
      renderDashboard(dashboardStats);
    }, 3000);
  }

  /* ---------- MEETING PARTICIPANTS ---------- */

  function participantInitials(name) {
    return String(name || "Participant")
      .trim()
      .split(/\s+/)
      .map(word => word[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() || "P";
  }

  // 2.2.0: which CloudDesk client each person uses ("Desktop app" / "Chrome" / ...). The server adds it to every
  // peer-join / peer-info from the request itself; the page never decides it for somebody else.
  function clientLabel(c) {
    if (!c || typeof c !== "object") return "";
    return c.client === "desktop-app" ? "Desktop app" : String(c.browserName || c.label || "Browser").slice(0, 20);
  }
  function localClient() {
    if (window.CloudDeskDesktop) return { client: "desktop-app" };
    const ua = navigator.userAgent;
    const name = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
    return { client: "browser", browserName: name };
  }
  const clientBadge = c => {
    const label = clientLabel(c);
    return label ? `<span class="client-badge ${c.client === "desktop-app" ? "is-app" : "is-browser"}" data-client="${c.client === "desktop-app" ? "desktop-app" : "browser"}" title="Joined from ${escapeHtml(c.client === "desktop-app" ? "the CloudDesk desktop app" : label)}">${escapeHtml(label)}</span>` : "";
  };

  function setParticipant(id, name, mic = true, role = "", client = null) {
    if (!id || id === localParticipantId) return;
    const base = name || "Participant";
    const prev = participantRoster.get(id);
    participantRoster.set(id, {
      id,
      role: role || prev?.role || "",
      name: base + (role === "host" ? " (Host)" : ""),
      baseName: base,
      initials: participantInitials(base),
      mic,
      client: client && typeof client === "object" ? client : prev?.client || null
    });
    renderParticipants();
  }

  function removeParticipant(id) {
    if (id) participantRoster.delete(id);
    renderParticipants();
  }

  function renderParticipants() {
    const participants = $("#participants");
    if (!participants) return;

    const localName = state.user || "You";
    const list = [{ name: localName + (roomRole === "host" ? " (Host)" : ""), initials: participantInitials(localName), mic: state.mic, client: localClient(), me: true }, ...participantRoster.values()];

    participants.innerHTML = list.map(person => `<li${person.me ? ' class="me"' : ""}>
      <span class="avatar">${escapeHtml(person.initials)}</span>
      <span class="grow">${escapeHtml(person.name)}</span>
      ${clientBadge(person.client)}
      <span class="pill ${person.mic ? "live" : "ended"}">${person.mic ? "Mic on" : "Muted"}</span>
    </li>`).join("");

    if (!list.length) participants.innerHTML = '<li class="empty">No participants</li>';
  }


  /* ---------- REAL MEETING MEDIA / WEBRTC / CHAT ---------- */

  async function startMeetingSession() {
    const token = store.get("clouddesk-token");
    if (!token || !roomCode) return;
    const body = { roomCode };
    if (store.get("clouddesk-room-browser-control") !== "0" && store.get("clouddesk-room-role") === "host") {
      if (window.CloudDeskDesktop) body.extensionProof = { desktopApp: true };
      else if (ext()) body.extensionProof = ext().proofOf(await ext().check());
    }
    try {
      const response = await fetch(`${API_URL}/api/meetings/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
        body: JSON.stringify(body)
      });
      if (response.ok) {
        const result = await response.json();
        meetingSessionId = result.sessionId;
        startMeetingHeartbeat();
      } else if (response.status === 412) {
        const result = await response.json().catch(() => ({}));
        toast((result.message || "Browser control needs the CloudDesk extension.") + " This meeting is not recorded in your dashboard until it is ready.", "warn");
      }
    } catch {}
  }

  let meetingHeartbeatTimer = null;

  function startMeetingHeartbeat() {
    if (meetingHeartbeatTimer) clearInterval(meetingHeartbeatTimer);
    const send = async () => {
      const token = store.get("clouddesk-token");
      if (!token || !meetingSessionId) return;
      try {
        await fetch(`${API_URL}/api/meetings/heartbeat`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
          body: JSON.stringify({ sessionId: meetingSessionId })
        });
      } catch {}
    };
    send();
    meetingHeartbeatTimer = setInterval(send, 10000);
  }

  function stopMeetingHeartbeat() {
    if (meetingHeartbeatTimer) clearInterval(meetingHeartbeatTimer);
    meetingHeartbeatTimer = null;
  }

  async function endMeetingSession() {
    const token = store.get("clouddesk-token");
    if (!token || !meetingSessionId) return;
    const sessionId = meetingSessionId;
    const body = JSON.stringify({ sessionId });
    let ended = false;
    try {
      const response = await fetch(`${API_URL}/api/meetings/end`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
        body, keepalive: true
      });
      ended = response.ok;
    } catch {}
    if (!ended && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(`${API_URL}/api/meetings/end?token=${encodeURIComponent(token)}`, new Blob([body], { type: "application/json" }));
      } catch {}
    }
    stopMeetingHeartbeat();
    meetingSessionId = null;
  }

  async function endMeetingSessionBeacon() {
    stopMeetingHeartbeat();
    const token = store.get("clouddesk-token");
    if (!token || !meetingSessionId) return;
    try {
      navigator.sendBeacon?.(`${API_URL}/api/meetings/end?token=${encodeURIComponent(token)}`, new Blob([JSON.stringify({ sessionId: meetingSessionId })], { type: "application/json" }));
    } catch {}
  }

  const queryRoom = new URLSearchParams(location.search).get("room");
  if (queryRoom) {
    const qCode = queryRoom.toUpperCase();
    // Dashboard ke "Open" link se aaye aur room naya hai to is user ko guest samjho
    if (store.get("clouddesk-room-code") !== qCode) { store.set("clouddesk-room-role", "guest"); store.del("clouddesk-room-name"); }
    store.set("clouddesk-room-code", qCode);
  }
  const roomCode = store.get("clouddesk-room-code");
  const roomRole = store.get("clouddesk-room-role") || "guest";

  /* --- meeting header: the meeting's name and its code (always visible, so nobody has to go back to copy it) --- */
  function showMeetingInfo(name) {
    const title = $("#meetTitle");
    if (title && name) { title.textContent = name; document.title = name + " – CloudDesk"; }
    const sub = $("#meetSubtitle");
    if (sub) { sub.hidden = !name; sub.textContent = roomRole === "host" ? "You are the host of this meeting" : "Meeting Room"; }
  }
  if ($("#meetCodeBox") && roomCode) {
    $("#meetCode").textContent = roomCode;
    $("#meetCodeBox").hidden = false;
    showMeetingInfo(store.get("clouddesk-room-name") || "");
    const token = store.get("clouddesk-token");
    if (token) {
      fetch(`${API_URL}/api/rooms/${encodeURIComponent(roomCode)}`, { headers: { "Authorization": `Bearer ${token}` } })
        .then(r => (r.ok ? r.json() : null))
        .then(j => {
          const name = j && j.room && typeof j.room.name === "string" ? j.room.name : "";
          if (name) { store.set("clouddesk-room-name", name); showMeetingInfo(name); }
        })
        .catch(() => {});
    }
  }
  const MAX_PARTICIPANTS = 2;   // ek room me sirf 2 log (host + 1 guest)
  let rejectedFull = false;     // room full hone par baar baar signal mat bhejo
  const RTC_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  };
  // Different networks (mobile data, office / university Wi-Fi, CGNAT) often need a TURN relay. It is set in
  // backend/.env (TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL) and loaded here; nothing is hard-coded in this file.
  let rtcConfigLoaded = null;
  function loadRtcConfig() {
    if (!rtcConfigLoaded) {
      rtcConfigLoaded = fetch(`${API_URL}/api/rtc-config`, { headers: signalHeaders() })
        .then(r => (r.ok ? r.json() : null))
        .then(j => { if (j && Array.isArray(j.iceServers) && j.iceServers.length) RTC_CONFIG.iceServers = j.iceServers; RTC_CONFIG.hasTurn = !!(j && j.turn); })
        .catch(() => {});
    }
    return rtcConfigLoaded;
  }

  let signalQueue = Promise.resolve();

  // Chrome Access state of THIS page. Both directions exist, one at a time per meeting:
  //   hosting     = I accepted; the other person sees + controls my Chrome window
  //   controlling = they accepted; I see + control their Chrome window
  const RB = { grantedPeer: "", channel: null, hosting: false, starting: false, controlling: false, paused: false, requesterName: "", peerName: "",
               suspended: false, pState: "", hostState: "", frameReady: false, inSeq: 0, lastHostMsg: 0, watchTimer: null, closeTimer: null };

  // Signaling uses the backend queue only. Do not mirror the same signal through
  // BroadcastChannel as well: doing both can deliver one offer/answer twice in two
  // tabs, which causes RTCPeerConnection to be replaced while it is connecting.
  // The backend only accepts signaling from a logged-in user, so every call carries the login token.
  const signalHeaders = (extra = {}) => {
    const token = store.get("clouddesk-token");
    return token ? { ...extra, "Authorization": `Bearer ${token}` } : extra;
  };
  let signalAuthWarned = false;
  // A request that gets no answer (lost on a weak connection) is given up after a while, so the next one can go out.
  const signalTimeout = ms => (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? { signal: AbortSignal.timeout(ms) } : {});

  // Resolves to { ok, status, message } so callers that need the server's answer (access requests) can check it;
  // existing callers simply ignore the result.
  function signal(type, data = {}) {
    if (!roomCode) return Promise.resolve({ ok: true, status: 0 });

    const job = signalQueue.then(async () => {
      try {
        const response = await fetch(`${API_URL}/api/signal/${encodeURIComponent(roomCode)}`, {
          method: "POST",
          headers: signalHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ type, data, sender: localParticipantId }),
          ...signalTimeout(15000)                   // one lost request must not hold up every later signal
        });
        const body = await response.json().catch(() => ({}));
        if (response.status === 401 && !signalAuthWarned) {
          signalAuthWarned = true;
          meetingLoginExpired();
        }
        // 2.6.0: the server ended this CloudDesk Basic meeting at its time limit (if the page missed the notice)
        if (response.status === 410 && body.code === "PLAN_LIMIT_REACHED" && type !== "peer-join") setTimeout(() => leaveByAdmin(body.message, { plan: true }), 0);
        return { ok: response.ok, status: response.status, message: body.message || "", body };
      } catch {
        // Polling will retry/continue; keep the UI responsive.
        return { ok: false, status: 0, message: "network" };
      }
    });
    signalQueue = job.then(() => {});
    return job;
  }

  const broadcastMedia = () => signal("media-update", { mic: state.mic, cam: state.cam });

  /* ---------- LOCAL MEDIA ---------- */

  async function prepareMedia() {
    micStream = null;
    cameraStream = null;

    const localVideo = $("#localVideo");
    if (localVideo) {
      localVideo.muted = true;
      localVideo.autoplay = true;
      localVideo.playsInline = true;
    }

    // IMPORTANT: do not request the camera while the meeting is starting.
    // Camera permission/device access must happen only after the user clicks Camera.
    state.mic = false;
    state.cam = false;
    cameraStream = null;
    setLocalPreview();
    $$('[data-action="cam"]').forEach(b => b.setAttribute("aria-pressed", "false"));
    renderParticipants();
  }

  function setLocalPreview() {
    const v = $("#localVideo");
    if (!v) return;
    const videoTracks = (state.cam && cameraStream) ? cameraStream.getVideoTracks() : [];
    v.srcObject = videoTracks.length ? new MediaStream(videoTracks) : null;
    v.muted = true;
    if (videoTracks.length) v.play().catch(() => {});
  }

  /* ---------- WEBRTC ---------- */

  const remoteStream = new MediaStream();

  const remoteScreenStream = new MediaStream();
  // The other person's VOICE plays from its own <audio> element. It used to play from the camera <video>, and a
  // <video> only starts once a picture arrives: with the other person's camera off it never started, so they could
  // not be heard (one-way audio). The <video> now only shows the picture and stays muted.
  const remoteAudioStream = new MediaStream();
  function remoteAudioElement() {
    let a = $("#remoteAudio");
    if (!a) {
      a = document.createElement("audio");
      a.id = "remoteAudio";
      a.autoplay = true;
      a.hidden = true;
      document.body.append(a);
    }
    return a;
  }

  // Each connection has ONE audio sender and TWO video senders, in this order: [camera, screen].
  // Camera and screen sharing therefore never replace each other.
  const getSender = (pc, kind) =>
    pc?.getTransceivers().find(t => t.receiver.track.kind === kind)?.sender || null;
  const videoTransceivers = pc => (pc ? pc.getTransceivers().filter(t => t.receiver.track.kind === "video") : []);

  // camera only (screen sharing has its own sender)
  function currentVideoTrack() {
    const cam = cameraStream?.getVideoTracks()[0];
    if (state.cam && cam && cam.readyState === "live") return cam;
    return null;
  }
  function currentScreenTrack() {
    const desktop = RD.stream?.getVideoTracks()[0];         // Desktop Access uses the same sender as screen sharing
    if (desktop && desktop.readyState === "live") return desktop;
    const screen = screenStream?.getVideoTracks()[0];
    return screen && screen.readyState === "live" ? screen : null;
  }
  // 2.4.0: the live "system view" of this page for admin monitoring (js/meeting-privacy.js), taken ONLY from what is
  // already being shared - never starts a capture itself:
  //   desktop-access  - this page hosts Desktop Access (CloudDesk Windows app desktop stream)
  //   screen          - this page shares its screen with the Share button
  //   chrome-access   - this page controls the other participant's Chrome: the live Chrome picture it receives
  let sysCanvasStream = null, sysCanvas = null;
  window.__cdSystemSource = () => {
    const desktop = RD.stream?.getVideoTracks()[0];
    if (desktop && desktop.readyState === "live") return { kind: "desktop-access", track: desktop };
    const screen = screenStream?.getVideoTracks()[0];
    if (screen && screen.readyState === "live") return { kind: "screen", track: screen };
    const c = document.getElementById("rbScreen");
    if (RB.controlling && RB.frameReady && c && c.captureStream) {
      if (sysCanvas !== c || !sysCanvasStream) { sysCanvas = c; try { sysCanvasStream = c.captureStream(10); } catch { sysCanvasStream = null; } }
      const t = sysCanvasStream?.getVideoTracks()[0];
      if (t && t.readyState === "live") return { kind: "chrome-access", track: t };
    }
    return null;
  };

  function clearAudioMix() {
    const old = audioMixContext;
    audioMixContext = null;
    audioMixKey = "";
    audioMixTrack = null;
    if (old) old.close().catch(() => {});
  }

  function currentAudioTrack() {
    const mic = micStream?.getAudioTracks().find(t => t.readyState === "live") || null;
    // Captured sound: the screen share's tab/system audio and the Chrome Access tab sound.
    const extras = [screenStream, tabAudioStream, desktopAudioStream].map(st => st?.getAudioTracks().find(t => t.readyState === "live")).filter(Boolean);
    // Without captured sound the microphone is sent alone (unchanged behaviour).
    if (!extras.length) {
      if (audioMixContext) clearAudioMix();
      return mic;
    }
    // Mic + captured sound are mixed into the ONE audio sender, so no renegotiation is needed.
    if (!window.AudioContext) return extras[0];
    const shared = extras[0];
    const key = [mic?.id || "no-mic", ...extras.map(t => t.id)].join("|");
    if (audioMixKey === key && audioMixTrack?.readyState === "live") return audioMixTrack;
    clearAudioMix();
    try {
      const ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      for (const track of [mic, ...extras].filter(Boolean)) {
        const source = ctx.createMediaStreamSource(new MediaStream([track]));
        source.connect(dest);
      }
      audioMixContext = ctx;
      audioMixKey = key;
      audioMixTrack = dest.stream.getAudioTracks()[0] || null;
      ctx.resume().catch(() => {});
      return audioMixTrack || shared;
    } catch (err) {
      console.warn("CloudDesk audio mix could not start:", err);
      clearAudioMix();
      return shared;
    }
  }

  // Local mic/camera/screen tracks ko peer connection ke senders me laga do
  async function syncSenders() {
    await syncAudioSender();
    await syncVideoSender();
    await syncScreenSender();
  }

  // Sirf audio sender update karo (mic toggle ke liye) — camera/video pe zero effect
  async function syncAudioSender() {
    const pc = peerConnection;
    if (!pc) return;
    const audioSender = getSender(pc, "audio");
    try { if (audioSender) await audioSender.replaceTrack(currentAudioTrack()); } catch {}
  }

  // Sirf video sender update karo (cam/screen toggle ke liye) — mic/audio pe zero effect
  async function syncVideoSender() {
    const t = videoTransceivers(peerConnection)[0];
    try { if (t) await t.sender.replaceTrack(currentVideoTrack()); } catch {}
  }

  // Screen sharing only — camera and microphone senders are not touched
  async function syncScreenSender() {
    const t = videoTransceivers(peerConnection)[1];
    try { if (t) await t.sender.replaceTrack(currentScreenTrack()); } catch {}
  }

  // The other person's screen share: a separate, view-only stage. Their camera tile stays as it is.
  function showRemoteScreen(on, name) {
    const stage = $("#remoteScreenStage");
    if (!stage) return;
    const v = $("#remoteScreen");
    if (on && v) {
      if (v.srcObject !== remoteScreenStream) v.srcObject = remoteScreenStream;
      v.play().catch(() => {});
      const cap = $("#remoteScreenName");
      if (cap) cap.textContent = name || "Participant";
    }
    if (!on && v) v.srcObject = null;
    stage.hidden = !on;
  }

  function playRemote() {
    const v = $("#remoteVideo");
    if (!v) return;
    v.muted = true;            // picture only: the voice plays from #remoteAudio (works with the camera off)
    v.autoplay = true;
    v.playsInline = true;
    if (v.srcObject !== remoteStream) v.srcObject = remoteStream;
    v.play().catch(() => {});
    const a = remoteAudioElement();
    a.muted = false;
    if (a.srcObject !== remoteAudioStream) a.srcObject = remoteAudioStream;
    if (!remoteAudioStream.getAudioTracks().length) return;
    a.play().then(hideSoundUnlock, err => {
      if (err && err.name === "AbortError") return;           // a newer play() replaced this one
      // Chrome blocks sound until the user clicks on this page (e.g. after a reload). Say so, and play on the next click.
      showSoundUnlock();
      document.addEventListener("click", unlockSound, { once: true });
    });
  }

  function showSoundUnlock() {
    if ($("#soundUnlock")) return;
    const b = document.createElement("button");
    b.id = "soundUnlock";
    b.type = "button";
    b.className = "btn btn-primary btn-pill sound-unlock";
    b.textContent = "🔊 Click to hear the other participant";
    b.addEventListener("click", unlockSound);
    document.body.append(b);
  }
  // play() of a stream whose camera is off only settles with the first video frame, so "playing" is read from
  // v.paused instead of waiting for the promise.
  function unlockSound() {
    const a = $("#remoteAudio");
    if (!a) return;
    a.play().then(hideSoundUnlock, () => {});
    setTimeout(() => { if (!a.paused) hideSoundUnlock(); }, 250);
  }
  function hideSoundUnlock() { $("#soundUnlock")?.remove(); }

  // hard = the other person is gone for good (left, call ended, room full). A plain rebuild of the connection is
  // soft: a running browser-access session waits a short time for the new connection.
  function closePeer(hard = false) {
    rbTeardown(hard);
    rdTeardown(hard);
    if (peerConnection) {
      peerConnection.ontrack = null;
      peerConnection.onicecandidate = null;
      peerConnection.onconnectionstatechange = null;
      try { peerConnection.close(); } catch {}
      peerConnection = null;
    }
    remoteStream.getTracks().forEach(t => remoteStream.removeTrack(t));
    remoteAudioStream.getTracks().forEach(t => remoteAudioStream.removeTrack(t));
    remoteScreenStream.getTracks().forEach(t => remoteScreenStream.removeTrack(t));
    showRemoteScreen(false);
  }

  function createPeer() {
    closePeer();
    const pc = new RTCPeerConnection(RTC_CONFIG);
    peerConnection = pc;

    pc.ondatachannel = event => { if (event.channel.label === "rb") setupRbChannel(event.channel); };
    setupDesktopChannels(pc);

    pc.ontrack = event => {
      // the second video transceiver carries the other person's screen share, never their camera
      const isScreen = event.track.kind === "video" && videoTransceivers(pc).indexOf(event.transceiver) === 1;
      const target = isScreen ? remoteScreenStream : remoteStream;
      target.getTracks().filter(t => t.kind === event.track.kind).forEach(t => target.removeTrack(t));
      target.addTrack(event.track);
      if (event.track.kind === "audio") {
        remoteAudioStream.getAudioTracks().forEach(t => remoteAudioStream.removeTrack(t));
        remoteAudioStream.addTrack(event.track);
      }
      if (!isScreen) playRemote();
    };

    pc.onicecandidate = event => {
      if (event.candidate) signal("ice", { candidate: event.candidate.toJSON(), to: remotePeerId });
    };

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === "connected") { setStatus($("#meetStatus"), "connected", "Connected"); if (RD.hosting) tuneDesktopSender(); if (RD.controlling && RD.ready) setDesktopViewerState("ready"); }
      if (s === "failed" && !RTC_CONFIG.hasTurn && !rtcFailWarned) {
        rtcFailWarned = true;
        toast("The two computers could not connect directly (their networks block it). A TURN server is needed: see README, section 7 (TURN_URLS in backend/.env).", "error");
      }
      if (["failed", "disconnected"].includes(s)) {
        setStatus($("#meetStatus"), "error", "Connection lost");
        // If the host still has the participant, rebuild the peer once. This helps
        // when a local tab briefly loses ICE without creating duplicate connections.
        // "disconnected" usually recovers by itself within a few seconds (a short network drop): rebuilding at once
        // would cut the running Browser / Desktop Access channel, so it waits 8 s; "failed" is rebuilt quickly.
        if (roomRole === "host" && remotePeerId && participantRoster.has(remotePeerId)) {
          const target = remotePeerId;
          setTimeout(() => {
            if (peerConnection === pc && ["failed", "disconnected"].includes(pc.connectionState)) {
              makeOffer(target).catch(() => {});
            }
          }, s === "failed" ? 1200 : 8000);
        }
      }
    };

    return pc;
  }

  // HOST: offer banata hai
  async function makeOffer(targetId) {
    const pc = createPeer();
    remotePeerId = targetId || null;
    pendingIceCandidates = [];

    setupRbChannel(pc.createDataChannel("rb", { ordered: true }));
    pc.addTransceiver(currentAudioTrack() || "audio", { direction: "sendrecv" });
    pc.addTransceiver(currentVideoTrack() || "video", { direction: "sendrecv" });     // camera
    pc.addTransceiver(currentScreenTrack() || "video", { direction: "sendrecv" });    // screen share

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await signal("offer", { description: pc.localDescription, to: remotePeerId });
  }

  // GUEST: offer receive karke answer banata hai
  async function handleOffer(data, from) {
    const pc = createPeer();
    remotePeerId = from || null;

    await pc.setRemoteDescription(new RTCSessionDescription(data.description));

    // Offer se bane transceivers by-default "recvonly" hote hain. sendrecv karna zaroori hai,
    // warna guest ka mic/camera/screen host tak jaata hi nahi.
    pc.getTransceivers().forEach(t => {
      try { t.direction = "sendrecv"; } catch {}
    });
    await syncSenders();
    await flushPendingIce();

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await signal("answer", { description: pc.localDescription, to: remotePeerId });
  }

  async function handleAnswer(data) {
    const pc = peerConnection;
    if (!pc || pc.signalingState !== "have-local-offer") return;
    await pc.setRemoteDescription(new RTCSessionDescription(data.description));
    await flushPendingIce();
  }

  async function flushPendingIce() {
    const pc = peerConnection;
    if (!pc || !pc.remoteDescription) return;
    for (const candidate of pendingIceCandidates.splice(0)) {
      try { await pc.addIceCandidate(candidate); } catch {}
    }
  }

  async function handleIce(data) {
    if (!data?.candidate) return;
    if (!peerConnection || !peerConnection.remoteDescription) {
      pendingIceCandidates.push(data.candidate);
      return;
    }
    try { await peerConnection.addIceCandidate(data.candidate); } catch {}
  }

  function updateChatBadge() {
    const badge = $(".ctrl[data-action=\"chat\"] .badge");
    if (!badge) return;
    badge.textContent = unreadChatCount > 0 ? String(unreadChatCount) : "";
    badge.hidden = unreadChatCount === 0;
  }

  function addChatMessage(message, mine = false, from = "") {
    const box = $("#chatMessages");
    if (!box) return;
    const item = document.createElement("div");
    item.className = "chat-message" + (mine ? " mine" : "");
    item.innerHTML = `<b>${mine ? "You" : escapeHtml(from || "Participant")}</b><p>${escapeHtml(message)}</p>`;
    box.append(item);
    box.scrollTop = box.scrollHeight;
  }

  function escapeHtml(value) {
    const div = document.createElement("div");
    div.textContent = value;
    return div.innerHTML;
  }

  /* ---------- CHROME ACCESS (the owner's real Chrome window, through the CloudDesk Browser Control extension) ----------
     After the owner accepts (server-enforced, see "Chrome Access" below), the owner's extension streams the
     controlled tab of the owner's meeting window to the owner's page, which shows it and forwards it to the person in
     control over the existing peer data channel; their mouse / keyboard / navigation comes back the same way and is
     handed to the extension, which applies it only to that window's tabs. */
  const ext = () => window.CloudDeskExtension;
  const RBX = { sessionId: "", tabId: null, tabTitle: "", beatTimer: null, hbTimer: null, beatFails: 0, inputFails: 0, live: false, extState: "", lastInSeq: 0, suspendTimer: null, paused: false, rate: { sec: 0, n: 0 } };

  const EXT_TEXT = {
    checking: ["Checking…", "Looking for the CloudDesk Browser Control extension on this computer."],
    ready: ["Installed · ready", "Browser control is ready on this computer."],
    outdated: ["Update required", "An OLD CloudDesk Browser Control extension is still loaded in Chrome (version 1.8.0 or newer is required). Download the extension again (Install Chrome Extension), open chrome://extensions, REMOVE every \"CloudDesk Browser Control\" card, then Load unpacked the new folder. This page notices the new version by itself."],
    "key-mismatch": ["Download again", "The installed extension was downloaded from a different CloudDesk server (or this server's security key changed), so it would refuse approvals from this server. Download it again from this server (Install Chrome Extension), remove the old card in chrome://extensions and Load unpacked the new folder."],
    blocked: ["Blocked on this site", "The extension is installed, but Chrome does not let it run on this website. Open chrome://extensions, click Details on \"CloudDesk Browser Control\", set Site access to \"On all sites\" (or add this site). This page continues by itself."],
    "not-connected": ["Not connected", "The extension is installed, but this page cannot reach it (it was turned off, reloaded or updated). Make sure it is turned on in chrome://extensions, then reload this page."],
    "wrong-site": ["Wrong address", "The extension only works when CloudDesk is opened at http://localhost:<port>, http://127.0.0.1:<port> or a https://…devtunnels.ms address."],
    "not-installed": ["Not installed", "Browser-control meetings need the CloudDesk Browser Control extension in Google Chrome. Install it once; this page notices it by itself."]
  };

  // Shows the extension state in any element marked [data-ext-status] (dashboard, create meeting, install guide).
  function renderExtensionStatus(result) {
    const state = result ? result.state : "checking";
    const [label, text] = EXT_TEXT[state] || EXT_TEXT.checking;
    document.querySelectorAll("[data-ext-status]").forEach(box => {
      box.dataset.state = state;
      const pill = box.querySelector("[data-ext-pill]");
      const msg = box.querySelector("[data-ext-message]");
      const update = !!(result && result.updateAvailable);
      if (pill) pill.textContent = update ? "Installed · update available" : label;
      if (msg) {
        msg.textContent = result && result.hint ? result.hint
          : update ? "A newer CloudDesk extension is available. Download it, extract it over the old folder, then press the reload icon of the extension in chrome://extensions."
          : text;
      }
    });
  }
  async function refreshExtensionStatus(quiet) {
    if (!ext()) return null;
    if (!quiet) renderExtensionStatus(null);
    const result = await ext().check();
    renderExtensionStatus(result);
    return result;
  }

  /* --- host: picture of the shared tab -> data channel, with flow control and adaptive quality ---
     At most 2 pictures are "in flight" (sent, not yet painted by the participant). Newer pictures replace an older
     one that is still waiting, so a slow connection shows the newest picture instead of a growing delay. The quality
     level follows what actually gets through. */
  const RBF = { latest: null, timer: null, id: 0, inflight: new Map(), sent: 0, dropped: 0, ackMs: [], level: 1, good: 0, adaptTimer: null, rx: null, busy: false, rxNext: null, rxNextId: 0 };
  const MAX_INFLIGHT = 2;
  function resetFrameFlow() {
    clearTimeout(RBF.timer); RBF.timer = null;
    RBF.latest = null; RBF.inflight.clear(); RBF.sent = 0; RBF.dropped = 0; RBF.ackMs = []; RBF.good = 0;
  }
  function pumpFrames() {
    clearTimeout(RBF.timer); RBF.timer = null;
    const ch = RB.channel;
    if (!RBF.latest || !ch || ch.readyState !== "open") return;
    if (RBF.inflight.size >= MAX_INFLIGHT) {
      const oldest = Math.min(...RBF.inflight.values());
      if (Date.now() - oldest < 4000) return;                 // the next ack calls pumpFrames again
      RBF.inflight.clear();                                    // no ack for 4 s: do not stall forever
    }
    if (ch.bufferedAmount > 1000000) { RBF.timer = setTimeout(pumpFrames, 40); return; }
    const data = RBF.latest; RBF.latest = null;
    const id = ++RBF.id, size = 12000, n = Math.ceil(data.length / size);
    try { for (let i = 0; i < n; i++) ch.send(JSON.stringify({ t: "f", id, i, n, d: data.slice(i * size, (i + 1) * size) })); } catch { return; }
    RBF.inflight.set(id, Date.now());
    RBF.sent++;
  }
  function rbQueueFrame(b64) {
    if (RBF.latest) RBF.dropped++;
    RBF.latest = b64;
    if (!RBF.timer) RBF.timer = setTimeout(pumpFrames, 0);
  }
  function rbFrameAck(id) {
    const now = Date.now();
    for (const [k, t] of [...RBF.inflight]) {
      if (k <= id) { if (k === id) RBF.ackMs.push(now - t); RBF.inflight.delete(k); }
    }
    if (!RBX.live && RB.hosting) {                             // first picture really reached the participant
      RBX.live = true;
      renderHostBar();
      rbSend({ t: "state", s: "live" });
    }
    pumpFrames();
  }
  function startFrameAdaptation() {
    clearInterval(RBF.adaptTimer);
    RBF.adaptTimer = setInterval(() => {
      if (!RB.hosting || !RBX.sessionId) return;
      const total = RBF.sent + RBF.dropped;
      const avgAck = RBF.ackMs.length ? RBF.ackMs.reduce((a, b) => a + b, 0) / RBF.ackMs.length : 0;
      const dropRatio = total ? RBF.dropped / total : 0;
      let level = RBF.level;
      if ((total >= 6 && dropRatio > 0.5) || avgAck > 700) { level = Math.min(3, level + 1); RBF.good = 0; }
      else if (total >= 4 && dropRatio < 0.15 && avgAck < 250) { if (++RBF.good >= 3) { level = Math.max(0, level - 1); RBF.good = 0; } }
      RBF.sent = 0; RBF.dropped = 0; RBF.ackMs = [];
      if (level !== RBF.level) {
        RBF.level = level;
        ext().call("stream", { sessionId: RBX.sessionId, level }, 4000).catch(() => {});
      }
    }, 2000);
  }

  /* --- controller: assemble frames, paint the newest one, acknowledge it --- */
  function rbReceiveChunk(m) {
    if (!RB.controlling || !m || !Number.isInteger(m.n) || m.n < 1 || m.n > 400 || typeof m.d !== "string") return;
    if (!RBF.rx || RBF.rx.id !== m.id) RBF.rx = { id: m.id, n: m.n, parts: [], got: 0 };
    const rx = RBF.rx;
    if (!rx.parts[m.i]) { rx.parts[m.i] = m.d; rx.got++; }
    if (rx.got === rx.n) { RBF.rx = null; rbPaint(rx.parts.join(""), rx.id); }
  }
  async function rbPaint(b64, id) {
    RBF.rxNext = b64; RBF.rxNextId = id;
    if (RBF.busy) return;
    RBF.busy = true;
    try {
      while (RBF.rxNext) {
        const data = RBF.rxNext, fid = RBF.rxNextId; RBF.rxNext = null;
        try {
          const bmp = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob());
          const c = $("#rbScreen");
          if (c && RB.controlling) {
            if (c.width !== bmp.width || c.height !== bmp.height) { c.width = bmp.width; c.height = bmp.height; }
            c.getContext("2d").drawImage(bmp, 0, 0);
            RB.frameReady = true;
            if (!RB.paused && (RB.pState === "connecting" || RB.pState === "idle" || (RB.pState === "reconnecting" && RB.hostState !== "reconnecting" && Date.now() - RB.lastHostMsg < 3000))) setParticipantState("ready");
          }
          bmp.close();
        } catch {}
        rbSend({ t: "ack", id: fid });                         // also for a broken picture, so the host never stalls
      }
    } finally { RBF.busy = false; }
  }

  // pushes from the extension (through the content script): frames of the chosen tab, state changes, stop notice
  if (ext()) {
    ext().onPush(d => {
      if (!(RB.hosting || RB.starting)) return;
      if (d.type === "frame") { rbQueueFrame(d.data); hostViewPaint(d.data); arFrame(d.data); }
      else if (d.type === "tabs") sendTabs(d);
      else if (d.type === "paused") onHostPaused(!!d.paused);
      else if (d.type === "net") hostNetRequest(d);              // network route: a request to load through the participant
      else if (d.type === "netstate") onHostNetState(d);
      else if (d.type === "state") {
        RBX.extState = d.state;
        renderHostBar();
        const st = d.state === "live" ? "live" : d.state === "idle" ? "idle" : "reconnecting";
        rbSend({ t: "state", s: st, text: d.state === "live" ? "" : (d.detail || "") });
      }
      else if (d.type === "stopped") {
        // The extension stopped by itself (owner pressed Stop in the extension / Chrome's Cancel bar, a failure, or
        // the server said no). It already told the server; just clean up here.
        endHosting(false, d.reason, d.kind === "revoked" ? "revoked" : "failed");
        toast("Chrome Access ended: " + (d.reason || ""), "warn");
      }
    });
  }

  /* --- peer channel (control messages and pictures) --- */
  function setupRbChannel(ch) {
    RB.channel = ch;
    try { ch.bufferedAmountLowThreshold = 262144; } catch {}
    ch.onbufferedamountlow = () => { if (RB.channel === ch) pumpFrames(); };
    ch.onopen = () => {
      if (RB.channel !== ch) return;
      // A new connection to the SAME participant (the old one dropped for a moment): continue the session.
      if (RB.hosting && RB.suspended && RB.grantedPeer && remotePeerId === RB.grantedPeer) resumeHosting();
      if (RB.controlling) rbSend({ t: "resume" });
    };
    if (ch.readyState === "open") setTimeout(() => ch.onopen && ch.onopen(), 0);   // a received channel can already be open
    ch.onmessage = ev => {
      if (typeof ev.data !== "string") return;
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m && m.t === "big") { m = rbBigPart(m); if (!m) return; }   // a large message arrives in parts (network route)
      // Host side: only the participant whose request was accepted (and only on the channel of that connection) may send input.
      const authorized = RB.hosting && RB.grantedPeer && remotePeerId === RB.grantedPeer && RB.channel === ch;
      if (authorized) {
        if (m.t === "in") {
          if (Number.isInteger(m.q)) { if (m.q <= RBX.lastInSeq) return; RBX.lastInSeq = m.q; }   // never apply an event twice
          if (RBX.paused) return;                                                                 // the owner has taken back control
          const sec = Math.floor(Date.now() / 1000);                                             // flood guard (the extension limits again)
          if (RBX.rate.sec !== sec) { RBX.rate.sec = sec; RBX.rate.n = 0; }
          if (++RBX.rate.n > 400) return;
          helperInput(m.ev);
        }
        else if (m.t === "cmd" && m.cmd) { if (!RBX.paused) navigateHostTab(m.cmd); else rbSend({ t: "notice", text: "The owner has paused remote control." }); }
        else if (m.t === "ack") rbFrameAck(Number(m.id));
        else if (m.t === "resume") resumeHosting();
        else if (m.t === "net") hostSetNet(String(m.mode || ""));
        else if (m.t === "nr") hostNetReply(m);
        else if (m.t === "ipq") ownerIpRefresh(() => { NETH.ip = IPS.list[0] || null; renderHostBar(); hostNetSend(); });
        return;
      }
      if (!RB.controlling) return;
      RB.lastHostMsg = Date.now();
      if (m.t === "f") rbReceiveChunk(m);
      else if (m.t === "notice") toast(String(m.text || ""), "warn");
      else if (m.t === "tabs") renderRbTabs(m.tabs, m.activeId);
      else if (m.t === "paused") setControllerPaused(!!m.on);
      else if (m.t === "sound") { setControllerSound(!!m.on); toast(m.on ? "You can now hear the sound of the shared tab" : "The owner stopped sharing the tab sound", m.on ? "success" : "info"); playRemote(); }
      else if (m.t === "state" || m.t === "hb") onHostState(String(m.s || ""), String(m.text || ""));
      else if (m.t === "netstate") onNetState(m);
      else if (m.t === "nq") controllerNetRequest(m);
    };
  }
  function rbSend(obj) {
    try { if (RB.channel?.readyState === "open") RB.channel.send(JSON.stringify(obj)); } catch {}
  }

  /* --- large messages (network route): sent in parts of 60 000 characters, put back together on arrival --- */
  const BIG = { rx: new Map(), seq: 0 };
  const BIG_CHUNK = 60000;
  async function rbSendBig(obj) {
    const ch = RB.channel;
    if (!ch || ch.readyState !== "open") return false;
    let text;
    try { text = JSON.stringify(obj); } catch { return false; }
    try {
      if (text.length <= BIG_CHUNK) { ch.send(text); return true; }
      const mid = (++BIG.seq) + "." + Math.random().toString(36).slice(2, 8);
      const n = Math.ceil(text.length / BIG_CHUNK);
      for (let i = 0; i < n; i++) {
        while (ch.bufferedAmount > 4000000) {                  // do not flood the connection (pictures share it)
          if (ch.readyState !== "open" || RB.channel !== ch) return false;
          await new Promise(r => setTimeout(r, 15));
        }
        ch.send(JSON.stringify({ t: "big", mid, i, n, d: text.slice(i * BIG_CHUNK, (i + 1) * BIG_CHUNK) }));
      }
      return true;
    } catch { return false; }
  }
  function rbBigPart(m) {
    if (typeof m.mid !== "string" || !Number.isInteger(m.n) || !Number.isInteger(m.i) || m.n < 1 || m.n > 1200 || m.i < 0 || m.i >= m.n || typeof m.d !== "string") return null;
    const now = Date.now();
    for (const [k, v] of BIG.rx) if (now - v.at > 120000) BIG.rx.delete(k);
    let e = BIG.rx.get(m.mid);
    if (!e) {
      if (BIG.rx.size >= 400) return null;
      e = { n: m.n, parts: new Array(m.n), got: 0, at: now };
      BIG.rx.set(m.mid, e);
    }
    if (e.n !== m.n || e.parts[m.i] !== undefined) return null;
    e.parts[m.i] = m.d; e.got++; e.at = now;
    if (e.got < e.n) return null;
    BIG.rx.delete(m.mid);
    try {
      const whole = JSON.parse(e.parts.join(""));
      return whole && (whole.t === "nq" || whole.t === "nr") ? whole : null;   // only network messages travel in parts
    } catch { return null; }
  }

  /* --- network route (1.9.0): which IP address the websites in the shared tab see ---
     The person in control chooses:
       "Owner's IP" (default)  the owner's Chrome loads the pages itself.
       "My IP"                 every request of the shared tab comes over this data channel to the controller's
                               Chrome, which loads it on its own internet connection (its CloudDesk extension does
                               the request) and sends the answer back. Websites then see the controller's IP.
     The owner sees the current route in the Chrome Access bar. While the owner has taken back control, the owner's
     own connection is used. A request that cannot be answered fails; it never falls back to the other connection. */
  /* --- IP addresses shown in the "Network" panels (2.1.0 update: all addresses, not just one) ---
     IPS = THIS computer's addresses. Public addresses are looked up over IPv4 and IPv6 separately, so a computer
     with both shows both. In the CloudDesk app the app's main process does the lookups (desktop/src/net/ip-info.js):
     directly, never through the Desktop Access "My IP" proxy, and it also reads the local network addresses from the
     operating system. Local addresses are shown only on this computer; only the public ones go to the other person.
     An address is shown only when a lookup service or the operating system reported it. Failures are not cached. */
  const IPS = { state: "idle", list: [], local: [], error: "", at: 0, pending: null, lastForced: 0 };
  const IP_RE4 = /^(\d{1,3}\.){3}\d{1,3}$/, IP_RE6 = /^[0-9a-f:.]{2,45}$/i;
  function cleanIps(arr, kind) {
    const out = [];
    for (const x of Array.isArray(arr) ? arr.slice(0, 12) : []) {
      const ip = String(x && x.ip || "").trim().slice(0, 60);
      const family = IP_RE4.test(ip) ? "IPv4" : (ip.includes(":") && IP_RE6.test(ip) ? "IPv6" : "");
      if (!family || out.some(o => o.ip === ip)) continue;
      out.push({ ip, family, kind: kind || "public", country: String(x.country || "").slice(0, 60), flag: String(x.flag || "").slice(0, 8), iface: String(x.iface || "").slice(0, 60) });
    }
    return out;
  }
  async function browserIps() {
    const get = async (url, ms) => {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), ms);
      try { const r = await fetch(url, { cache: "no-store", credentials: "omit", signal: c.signal }); return r.ok ? await r.json() : null; }
      catch { return null; }
      finally { clearTimeout(t); }
    };
    const [v4, v6, geo] = await Promise.all([get("https://api4.ipify.org?format=json", 6000), get("https://api6.ipify.org?format=json", 6000), get("https://ipwho.is/", 6000)]);
    const list = [];
    if (v4 && v4.ip) list.push({ ip: v4.ip });
    if (v6 && v6.ip) list.push({ ip: v6.ip });
    if (geo && geo.success !== false && geo.ip) {
      const extra = { country: geo.country || "", flag: (geo.flag && geo.flag.emoji) || "" };
      if (!list.some(x => x.ip === geo.ip)) list.push({ ip: geo.ip });
      list.forEach(x => Object.assign(x, extra));      // one connection, one country
    }
    if (!list.length) { const b = await get("https://api.ipify.org?format=json", 5000); if (b && b.ip) list.push({ ip: b.ip }); }
    return { public: list, local: [], error: list.length ? "" : "The IP address could not be looked up (no internet, or the lookup was blocked)." };
  }
  function lookupIps(force) {
    if (!force && IPS.state === "ok" && Date.now() - IPS.at < 60000) return Promise.resolve(IPS);
    if (IPS.pending) return IPS.pending;
    if (IPS.state !== "ok") IPS.state = "loading";
    IPS.pending = (async () => {
      let r = null;
      try { r = desk() && desk().ipInfo ? await desk().ipInfo(!!force) : await browserIps(); }
      catch (err) { r = { public: [], local: [], error: "The IP addresses could not be read: " + (err.message || err) }; }
      r = r || { public: [], local: [], error: "The IP addresses could not be read." };
      IPS.list = cleanIps(r.public, "public");
      IPS.local = cleanIps(r.local, "local");
      IPS.state = IPS.list.length ? "ok" : "error";
      IPS.error = IPS.list.length ? "" : String(r.error || "The IP address could not be looked up.").slice(0, 200);
      IPS.at = Date.now();
      return IPS;
    })().finally(() => { IPS.pending = null; });
    return IPS.pending;
  }
  // what the owner tells the other person (public addresses only; never the local network ones)
  const ownerIpFields = () => ({ ownerIp: IPS.list[0] || null, ownerIps: IPS.list, ownerIpErr: IPS.state === "error" ? IPS.error : "" });
  function peerIps(m) {                                // from the other person's netstate / ns message
    if (Array.isArray(m.ownerIps)) {
      const list = cleanIps(m.ownerIps, "public");
      const err = String(m.ownerIpErr || "").slice(0, 200);
      return { list, state: list.length ? "ok" : (err ? "error" : "loading"), error: err };
    }
    if (m.ownerIp && typeof m.ownerIp === "object" && m.ownerIp.ip) return { list: cleanIps([m.ownerIp], "public"), state: "ok", error: "" };   // older CloudDesk: one address
    return null;
  }
  const ipOne = r => `<b>${escapeHtml(r.ip)}</b> <small>(${escapeHtml(r.family)}${r.country ? " · " + escapeHtml((r.flag ? r.flag + " " : "") + r.country) : ""}${r.iface ? " · " + escapeHtml(r.iface) : ""})</small>`;
  function ipsLabel(st) {
    if (st && st.list && st.list.length) return st.list.map(ipOne).join(", ");
    if (!st || st.state === "loading" || st.state === "idle") return "<i>looking up the IP address…</i>";
    return `<i>IP address not available${st.error ? " — " + escapeHtml(String(st.error).replace(/[.\s]+$/, "")) : ""}</i>`;   // the sentence around it adds the full stop
  }
  const localIpsLabel = () => IPS.local.length ? ` · Local network: ${IPS.local.map(ipOne).join(", ")}` : "";
  function renderAllNet() { renderNet(); renderDesktopNet(); renderHostBar(); renderDesktopHostBar(); }
  // ↻ in the Network panels: look up this computer's addresses again and ask the other person's page to do the same
  async function refreshIps() {
    if (RB.controlling) rbSend({ t: "ipq" });
    if (RD.controlling) dnSend({ t: "ipq" });
    IPS.state = "loading"; renderAllNet();
    await lookupIps(true);
    renderAllNet();
  }
  // read-only diagnostics (browser console / automated tests): what this page detects; changes nothing
  window.CloudDesk.ips = Object.freeze({ lookup: force => lookupIps(!!force).then(st => ({ state: st.state, list: st.list.slice(), local: st.local.slice(), error: st.error })), label: st => ipsLabel(st), fromPeer: m => peerIps(m || {}) });
  // the other person pressed ↻ (at most every 5 seconds, so a page cannot make this computer flood the services)
  function ownerIpRefresh(after) {
    if (Date.now() - IPS.lastForced < 5000) { after(); return; }
    IPS.lastForced = Date.now();
    lookupIps(true).then(after, after);
  }

  // owner side
  const NETH = { mode: "owner", active: false, paused: false, ip: null, unsupported: false };
  function resetHostNet() { NETH.mode = "owner"; NETH.active = false; NETH.paused = false; NETH.unsupported = false; }
  function hostNetSend() {
    rbSend({ t: "netstate", mode: NETH.mode, active: NETH.active, paused: NETH.paused || !!RBX.paused, unsupported: NETH.unsupported, ...ownerIpFields() });
  }
  // 2.6.0: "My IP" is a CloudDesk Premium feature. The OWNER's page (whose computer/Chrome would change its network
  // route) asks the SERVER whether the person in control of this access session has Premium, and refuses otherwise.
  // Nothing the controller's page says about its own plan is trusted.
  const MYIP_LOCKED = "\"My IP\" is a CloudDesk Premium feature: the person in control needs Premium to use it.";
  async function myIpAllowed(sessionId) {
    try {
      const r = await fetch(`${API_URL}/api/subscription/access/${encodeURIComponent(sessionId)}/my-ip`, { headers: { Authorization: "Bearer " + (authStore.get("clouddesk-token") || "") }, cache: "no-store" });
      const b = await r.json().catch(() => ({}));
      if (r.ok) return { allowed: b.allowed === true, text: MYIP_LOCKED };
    } catch { /* refused below */ }
    return { allowed: false, text: "\"My IP\" could not be checked with CloudDesk right now. Try again in a moment." };
  }
  // controller: say it straight away when this account is on Basic (the owner's page still checks with the server)
  async function myIpUpsell() {
    const P = window.CloudDeskPremium;
    if (!P) return false;
    const me = await P.me(true).catch(() => null);      // fresh: the account may have been upgraded meanwhile
    if (!me || me.plan === "premium") return false;
    P.showUpgrade();
    return true;
  }
  async function hostSetNet(mode) {
    if (!RB.hosting || !RBX.sessionId || (mode !== "owner" && mode !== "participant")) return;
    if (mode === "participant") {
      const chk = await myIpAllowed(RBX.sessionId);
      if (!chk.allowed) {
        rbSend({ t: "notice", text: chk.text });
        rbSend({ t: "netstate", mode: NETH.mode, active: NETH.active, paused: NETH.paused || !!RBX.paused, unsupported: false, locked: true, ...ownerIpFields() });
        toast(`${RB.requesterName || "The participant"} asked to use their own IP. ${chk.text}`, "info");
        return;
      }
    }
    try {
      const st = await ext().call("netMode", { sessionId: RBX.sessionId, mode }, 20000);
      NETH.mode = st.mode === "participant" ? "participant" : "owner";
      NETH.active = !!st.active; NETH.paused = !!st.paused; NETH.unsupported = false;
      if (NETH.mode === "participant") toast(`${RB.requesterName || "The participant"} chose their own IP: the pages in your shared tab now load through their internet connection`, "info");
      else toast("The shared tab uses your own internet connection (your IP) again", "info");
    } catch (err) {
      const old = /Unknown command/i.test(err.message || "");
      resetHostNet();
      NETH.unsupported = old;
      rbSend({ t: "notice", text: old
        ? "The owner's CloudDesk extension is older than 1.9.0, so \"My IP\" is not available. The owner can update it (Dashboard > Install Chrome Extension)."
        : "The network route could not be changed: " + (err.message || "unknown error") });
    }
    renderHostBar();
    hostNetSend();
  }
  function onHostNetState(d) {
    NETH.mode = d.mode === "participant" ? "participant" : "owner";
    NETH.active = !!d.active; NETH.paused = !!d.paused;
    renderHostBar();
    hostNetSend();
  }
  async function hostNetRequest(d) {
    const sid = RBX.sessionId;
    if (!sid || typeof d.id !== "string") return;
    const answer = res => ext().call("netReply", { sessionId: sid, id: d.id, res }, 20000).catch(() => {});
    if (!RB.hosting || RB.suspended || RB.channel?.readyState !== "open") { answer({ error: "The participant is not connected right now.", reason: "offline" }); return; }
    if (!(await rbSendBig({ t: "nq", id: d.id, req: d.req }))) answer({ error: "The participant could not be reached.", reason: "offline" });
  }
  function hostNetReply(m) {
    if (!RBX.sessionId || typeof m.id !== "string") return;
    ext().call("netReply", { sessionId: RBX.sessionId, id: m.id, res: m.res && typeof m.res === "object" ? m.res : { error: "empty answer" } }, 20000).catch(() => {});
  }

  // controller side
  const NET = { mode: "owner", want: "owner", busy: false, active: false, paused: false, ownerIps: null, timer: null };
  function resetNet() {
    clearTimeout(NET.timer);
    Object.assign(NET, { mode: "owner", want: "owner", busy: false, active: false, paused: false, ownerIps: null, timer: null });
  }
  function renderNet() {
    const box = $("#rbNet");
    if (!box) return;
    box.dataset.mode = NET.mode;
    $$('[data-action="rb-net"]', box).forEach(b => {
      b.setAttribute("aria-pressed", String(b.dataset.mode === (NET.busy ? NET.want : NET.mode)));
      b.disabled = NET.busy || !RB.controlling;
    });
    const who = escapeHtml(RB.peerName || "the owner");
    let html;
    if (NET.busy) html = NET.want === "participant" ? "Switching to <b>your</b> internet connection… the page reloads." : `Switching back to <b>${who}'s</b> internet connection… the page reloads.`;
    else if (NET.mode === "participant") html = NET.paused
      ? `<b>My IP</b> is chosen — paused while ${who} has control (${who}'s own connection is used until control comes back).`
      : `Websites see <b>your IP</b>: ${ipsLabel(IPS)} — pages in ${who}'s Chrome load through your internet connection.`;
    else html = `Websites see <b>${who}'s IP</b>: ${ipsLabel(NET.ownerIps)}.`;
    const info = $("#rbNetInfo");
    if (info) info.innerHTML = html;
  }
  async function setMyNet(mode) {
    if (!RB.controlling || NET.busy || (mode !== "owner" && mode !== "participant") || mode === NET.mode) return;
    if (mode === "participant" && await myIpUpsell()) return;            // 2.6.0: Premium feature
    if (mode === "participant" && desk() && desk().relay) {
      // In the CloudDesk app the app itself makes the requests on this computer's connection (no extension needed).
      try { const r = await desk().relay.enable(true); if (!r || !r.relay) { toast("The CloudDesk app could not switch on \"My IP\".", "warn"); return; } }
      catch (err) { toast("The CloudDesk app could not switch on \"My IP\": " + err.message, "warn"); return; }
      lookupIps().then(() => renderNet());
    } else if (mode === "participant") {
      // This computer's CloudDesk extension (1.9.0 or newer) makes the requests, so it must be installed here.
      let why = "";
      if (!ext() || !ext().isInstalledMarker()) why = "To use your own IP, install the CloudDesk Browser Control extension (1.9.0) on THIS computer too (Dashboard > Install Chrome Extension), then reload this page.";
      else {
        try { const r = await ext().call("netRelay", { on: true }, 4000); if (!r || !r.relay) why = "Your CloudDesk extension did not switch on."; }
        catch (err) { why = /Unknown command/i.test(err.message || "") ? "Your CloudDesk extension is older than 1.9.0. Update it (Dashboard > Install Chrome Extension), reload it in chrome://extensions, then reload this page." : (err.message || "Your CloudDesk extension did not answer."); }
      }
      if (why) { toast(why, "warn"); return; }
      lookupIps().then(() => renderNet());
    }
    NET.want = mode; NET.busy = true;
    renderNet();
    rbSend({ t: "net", mode });
    clearTimeout(NET.timer);
    NET.timer = setTimeout(() => {
      if (!NET.busy) return;
      NET.busy = false; NET.want = NET.mode;
      if (NET.mode !== "participant") relayOff();
      renderNet();
      toast("The owner's Chrome did not answer. Try again.", "warn");
    }, 25000);
  }
  function onNetState(m) {
    NET.mode = m.mode === "participant" ? "participant" : "owner";
    NET.active = !!m.active; NET.paused = !!m.paused;
    const pips = peerIps(m); if (pips) NET.ownerIps = pips;
    if (NET.busy && (NET.mode === NET.want || m.unsupported || m.locked)) {
      NET.busy = false; clearTimeout(NET.timer);
      if (m.locked) { NET.want = NET.mode; window.CloudDeskPremium?.showUpgrade(); }
      else if (!m.unsupported) toast(NET.mode === "participant" ? "Websites in the shared tab now see YOUR IP address" : "Websites in the shared tab now see the owner's IP address", "success");
    }
    if (NET.mode === "owner" && !NET.busy) relayOff();
    renderNet();
  }
  function relayOff() {
    if (desk() && desk().relay) desk().relay.enable(false).catch(() => {});
    else ext()?.call("netRelay", { on: false }, 3000).catch(() => {});
  }
  async function controllerNetRequest(m) {
    if (typeof m.id !== "string") return;
    const reply = res => rbSendBig({ t: "nr", id: m.id, res });
    const viaApp = !!(desk() && desk().relay);
    if (!RB.controlling || (!viaApp && !ext()) || (NET.mode !== "participant" && NET.want !== "participant")) { reply({ error: "\"My IP\" is off.", reason: "blocked" }); return; }
    let res;
    try { res = viaApp ? await desk().relay.fetch(m.req || {}) : await ext().call("netFetch", { req: m.req || {} }, 65000); }
    catch (err) { res = { error: err.message || "failed", reason: "failed" }; }
    reply(res);
  }

  async function waitForRemoteControlChannel(timeout = 5000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (RB.channel?.readyState === "open") return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return RB.channel?.readyState === "open";
  }

  /* --- host side: input and navigation go only to the chosen tab --- */
  let rbQueue = [], rbFlushing = false;

  function helperInput(ev) {
    if (!RB.hosting || !ev) return;
    arChromeInput(ev);                                       // 2.2.1 activity report
    const last = rbQueue[rbQueue.length - 1];
    if (ev.k === "mouse" && ev.type === "move" && last && last.k === "mouse" && last.type === "move") rbQueue[rbQueue.length - 1] = ev;
    else rbQueue.push(ev);
    if (!rbFlushing) flushInput();
  }
  async function flushInput() {
    rbFlushing = true;
    try {
      while (rbQueue.length && RB.hosting) {
        const batch = rbQueue.splice(0, 50);
        try {
          await ext().call("input", { sessionId: RBX.sessionId, events: batch }, 4000);
          RBX.inputFails = 0;
        } catch {
          if (++RBX.inputFails >= 5) { endHosting(true, "The browser stopped accepting input.", "failed"); break; }
        }
      }
    } finally { rbFlushing = false; }
  }

  const NAV_OPS = new Set(["back", "forward", "reload", "go", "switchTab", "newTab", "closeTab", "refresh"]);
  async function navigateHostTab(cmd) {
    if (!RB.hosting || !NAV_OPS.has(cmd.op)) return;
    arNav(cmd);
    try {
      if (cmd.op === "refresh") { const r = await ext().call("refresh", { sessionId: RBX.sessionId }, 5000); sendTabs(r); return; }
      if (cmd.op === "switchTab" || cmd.op === "newTab" || cmd.op === "closeTab") {
        await ext().call(cmd.op, { sessionId: RBX.sessionId, tabId: Number(cmd.tabId), q: String(cmd.q || "").slice(0, 2000) }, 15000);
        return;
      }
      await ext().call("nav", { sessionId: RBX.sessionId, op: cmd.op, q: String(cmd.q || "").slice(0, 2000) }, 8000);
    } catch (err) {
      rbSend({ t: "notice", text: err.message || "Navigation failed" });
    }
  }

  function startRbHeartbeat() {
    stopRbHeartbeat();
    RBX.beatFails = 0;
    RBX.beatTimer = setInterval(async () => {
      try {
        const r = await ext().call("heartbeat", { sessionId: RBX.sessionId }, 3000);
        RBX.beatFails = 0;
        if (!r || r.active !== true) { endHosting(true, "Chrome Access was stopped by the extension.", "failed"); return; }
        if (!!r.paused !== RBX.paused) onHostPaused(!!r.paused);
      } catch {
        if (++RBX.beatFails >= 3) endHosting(true, "The CloudDesk Browser Control extension stopped responding.", "failed");
      }
    }, 3000);
    // tells the participant every 2 s that the host side is alive and in which state it is
    RBX.hbTimer = setInterval(() => { if (RB.hosting) rbSend({ t: "hb", s: hostStreamState() }); }, 2000);
  }
  function stopRbHeartbeat() {
    clearInterval(RBX.beatTimer); RBX.beatTimer = null;
    clearInterval(RBX.hbTimer); RBX.hbTimer = null;
  }
  function hostStreamState() {
    if (RBX.extState === "reconnecting" || RB.suspended) return "reconnecting";
    if (RBX.extState === "idle") return "idle";
    return RBX.live ? "live" : "connecting";
  }
  /* --- sharer's side: live view of the shared Chrome tab, i.e. exactly what the other person sees and controls --- */
  const HV = { busy: false, next: null, hidden: false };
  async function hostViewPaint(b64) {
    const card = $("#rbHostView");
    if (!card || card.hidden) return;
    HV.next = b64;
    if (HV.busy) return;
    HV.busy = true;
    try {
      while (HV.next) {
        const data = HV.next; HV.next = null;
        try {
          const bmp = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob());
          const c = $("#rbHostCanvas");
          if (c && RB.hosting) {
            if (c.width !== bmp.width || c.height !== bmp.height) { c.width = bmp.width; c.height = bmp.height; }
            c.getContext("2d").drawImage(bmp, 0, 0);
            const w = $("#rbHostViewWaiting"); if (w) w.hidden = true;
          }
          bmp.close();
        } catch {}
      }
    } finally { HV.busy = false; }
  }
  function showHostView(on) {
    const card = $("#rbHostView");
    if (!card) return;
    card.hidden = !on || HV.hidden;
    const b = $('[data-action="rb-host-view"]');
    if (b) b.textContent = HV.hidden ? "Show live view" : "Hide live view";
    if (!on) { const w = $("#rbHostViewWaiting"); if (w) w.hidden = false; }
  }

  function renderHostBar() {
    const bar = $("#rbHostBar");
    if (!bar || !RB.hosting) return;
    const who = escapeHtml(RB.requesterName || "A participant");
    const tab = escapeHtml(RBX.tabTitle || "a tab of this window");
    const st = hostStreamState();
    const conn = RB.suspended ? "Reconnecting to them…" : st === "live" ? "Connected" : st === "reconnecting" ? "Reconnecting…" : st === "idle" ? "Connected · no tab selected" : "Connecting…";
    bar.dataset.state = RBX.paused ? "paused" : st;
    const pill = bar.querySelector(".pill");
    if (pill) pill.textContent = RBX.paused ? "⏸ PAUSED" : st === "live" ? "LIVE" : conn;
    $("#rbHostBarText").innerHTML = RBX.paused
      ? `You took back control. <b>${who}</b> can only watch your Chrome window now (${escapeHtml(conn)}).`
      : `<b>${who}</b> is controlling your Chrome window — now on <b>${tab}</b> · ${escapeHtml(conn)}`;
    const pb = bar.querySelector('[data-action="rb-pause"]');
    if (pb) pb.textContent = RBX.paused ? "Give control back" : "Take back control";
    const sb = bar.querySelector('[data-action="rb-sound"]');
    if (sb) sb.textContent = tabAudioStream ? "🔇 Stop tab sound" : "🔊 Share tab sound";
    const hn = $("#rbHostNet");
    if (hn) {
      hn.hidden = false;
      hn.innerHTML = NETH.mode === "participant"
        ? (NETH.paused || RBX.paused
          ? `🌐 Network: <b>${who}</b> chose their own IP — paused while you have control, so your own connection is used now.`
          : `🌎 Network: <b>${who}'s IP</b> — the pages in this window load through their internet connection, so websites see their IP address.`)
        : `🌐 Network: <b>your IP</b> (${ipsLabel(IPS)}) — websites see your own internet connection.${localIpsLabel()}`;
    }
    const cap = $("#rbHostViewTitle");
    if (cap) cap.innerHTML = `Live view of your Chrome tab <b>${tab}</b> — exactly what <b>${who}</b> sees${RBX.paused ? " (view only while paused)" : " and controls"}`;
  }

  /* ---------- DESKTOP ACCESS (the whole computer, through the CloudDesk desktop app) ----------
     Same request -> decision -> session flow as Chrome Access, on the same server state machine, so the server allows
     only one session at a time. The picture is a normal WebRTC video on the meeting's screen sender. Input travels on
     two channels of the meeting connection: mouse moves on an unreliable one (a late move is useless, so it is never
     waited for) and clicks / keys on a reliable one. The app's own main process applies input to the operating system.

     One cursor: the picture contains the host's real cursor, and the controller's own pointer is hidden over the
     picture. No second cursor is ever drawn on either computer. */
  const desk = () => window.CloudDeskDesktop || null;
  // Inside the desktop app there is no Chrome extension (Chrome Access is used from Google Chrome): the extension
  // cards are hidden there instead of saying "Not installed".
  if (window.CloudDeskDesktop) document.documentElement.classList.add("in-desktop-app");
  // 2.5.0: the CloudDesk Android app (Capacitor). Android cannot share a screen from a web view, run the Chrome
  // extension or host Desktop Access, so those controls are hidden there instead of failing (css/pages.css).
  if (/CloudDeskAndroid/.test(navigator.userAgent)) document.documentElement.classList.add("in-android-app");
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const RD = { hosting: false, starting: false, controlling: false, sessionId: "", grantedPeer: "", requesterName: "", peerName: "", stream: null,
               paused: false, ctl: null, move: null, seq: 0, lastQ: 0, rate: { sec: 0, n: 0 }, ready: false, frameTimer: null, watchTimer: null, closeTimer: null, lastHostMsg: 0 };
  const DA_TEXT = {
    pending: "Pending — waiting for {owner} to answer your Desktop Access request…",
    approved: "Approved — {owner}'s CloudDesk app is starting the session…",
    active: "Active — you control {owner}'s desktop.",
    rejected: "Rejected — {owner} declined your Desktop Access request.",
    revoked: "Revoked — {reason}",
    expired: "Expired — {reason}",
    disconnected: "Disconnected — {reason}"
  };
  // A time from the server (its clock) in THIS computer's clock: the server sends its own "now" with each update
  // (serverNow); the difference is applied, so a computer whose clock is off still shows the right expiry.
  const localTime = (s, serverTime) => { const t = new Date(serverTime).getTime(); return s && typeof s.serverNow === "number" && s.__rx ? t - s.serverNow + s.__rx : t; };
  const isDesktopSession = s => !!s && s.mode === "desktop";
  const accessName = s => isDesktopSession(s) ? "Desktop Access" : "Chrome Access";

  function setupDesktopChannels(pc) {
    const open = (label, id, opts) => {
      const ch = pc.createDataChannel(label, { negotiated: true, id, ...opts });
      ch.onmessage = ev => onDesktopMessage(ev, ch);
      return ch;
    };
    RD.move = open("rd-move", 50, { ordered: false, maxRetransmits: 0 });
    RD.ctl = open("rd-ctl", 51, { ordered: true });
    RD.ctl.onopen = () => { if (RD.hosting) { desktopHostSay(); tuneDesktopSender(); } };
    // Desktop Access "My IP": the shared computer's connections travel here (reliable, ordered, big messages)
    RD.net = pc.createDataChannel("rd-net", { negotiated: true, id: 52, ordered: true });
    RD.net.bufferedAmountLowThreshold = 1 << 20;
    RD.net.onbufferedamountlow = () => dnFlow(true);
    RD.net.onmessage = ev => onDesktopNetMessage(ev);
    // the owner's network state ("My IP" supported, current route, IP addresses) is sent again the moment this channel
    // opens: messages sent before that are dropped, so the controller must not depend on when the IP lookup finishes
    RD.net.onopen = () => { if (RD.hosting) dnHostState(); else if (RD.controlling) dnSend({ t: "nsq" }); };
  }

  /* --- Desktop Access "My IP" ---
     Owner (shared computer, app): a small proxy inside the app is set as the Windows proxy; every connection a
     program opens is sent over this channel to the controller's CloudDesk app, which opens it on ITS internet line.
     HTTPS stays end-to-end encrypted (only bytes are forwarded). Local addresses always stay local. The owner's own
     setting comes back when the owner takes back control, when access ends, or when the app closes.
     Needs the CloudDesk app on BOTH computers (a browser cannot open connections for another computer). */
  const DN = { mode: "owner", want: "owner", busy: false, timer: null, supported: false, systemProxy: false, paused: false, ownerIps: null, flowPaused: false, wired: false };
  const dnSend = obj => { try { if (RD.net?.readyState === "open") { RD.net.send(JSON.stringify(obj)); if (RD.net.bufferedAmount > 8 * 1048576) dnFlow(false); } } catch {} };
  function dnFlow(go) {
    if (go === !DN.flowPaused) return;
    DN.flowPaused = !go;
    desk()?.net?.flow(go); desk()?.tunnel?.flow(go);
  }
  function dnWire() {                                  // the app's events, once per page
    if (DN.wired || !desk() || !desk().net) return;
    DN.wired = true;
    desk().net.onEvent(ev => {                         // owner: a program on this computer opens / uses a connection
      if (!RD.hosting) { if (ev.type === "open") desk().net.opened(ev.id, false, "Desktop Access ended."); return; }
      if (ev.type === "open") dnSend({ t: "o", id: ev.id, host: ev.host, port: ev.port });
      else if (ev.type === "data") dnSend({ t: "d", id: ev.id, d: ev.data });
      else if (ev.type === "close") dnSend({ t: "x", id: ev.id });
    });
    desk().tunnel.onEvent(ev => {                      // controller: the internet answered on this computer
      if (ev.type === "opened") dnSend({ t: "r", id: ev.id, ok: !!ev.ok, err: ev.err || "" });
      else if (ev.type === "data") dnSend({ t: "d", id: ev.id, d: ev.data });
      else if (ev.type === "close") dnSend({ t: "x", id: ev.id });
    });
  }
  async function dnHostState(error, extra) {          // owner -> controller
    let st = null;
    try { st = desk()?.net ? await desk().net.state() : null; } catch {}
    DN.mode = st && st.mode === "participant" ? "participant" : "owner";
    DN.systemProxy = !!(st && st.systemProxy);
    DN.supported = !!(st && st.systemProxySupported);
    dnSend({ t: "ns", mode: DN.mode, paused: RD.paused, systemProxy: DN.systemProxy, supported: DN.supported, ...ownerIpFields(), error: error || "", ...(extra || {}) });
    renderDesktopHostBar();
  }
  function onDesktopNetMessage(ev) {
    if (typeof ev.data !== "string" || ev.data.length > 200000) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== "object") return;
    const id = typeof m.id === "string" ? m.id.slice(0, 40) : "";
    if (RD.hosting && RD.grantedPeer && remotePeerId === RD.grantedPeer && desk()?.net) {
      if (m.t === "ipq") { ownerIpRefresh(() => { renderDesktopHostBar(); dnHostState(); }); return; }
      if (m.t === "nsq") { dnHostState(); return; }   // the controller asks for the current network state (no new lookup)
      if (m.t === "mode") {
        const want = m.mode === "participant" ? "participant" : "owner";
        (async () => {
          let error = "";
          if (want === "participant") {                // 2.6.0: Premium feature, checked with the server
            const chk = await myIpAllowed(RD.sessionId);
            if (!chk.allowed) {
              toast(`${RD.requesterName || "The participant"} asked to use their own IP. ${chk.text}`, "info");
              dnHostState(chk.text, { locked: true });
              return;
            }
          }
          try { const st = await desk().net.setMode(want);if (st && st.error) error = st.error; } catch (err) { error = String(err.message || err); }
          if (!error && want === "participant") toast(`${RD.requesterName || "The participant"} chose their own IP: this computer now goes online through their connection`, "info");
          if (!error && want === "owner") toast("This computer uses its own internet connection (your IP) again", "info");
          dnHostState(error);
        })();
      } else if (m.t === "r" && id) desk().net.opened(id, !!m.ok, String(m.err || "").slice(0, 200));
      else if (m.t === "d" && id && typeof m.d === "string") desk().net.data(id, m.d);
      else if (m.t === "x" && id) desk().net.close(id);
      return;
    }
    if (RD.controlling) {
      if (m.t === "ns") {
        DN.mode = m.mode === "participant" ? "participant" : "owner";
        DN.paused = !!m.paused; DN.systemProxy = !!m.systemProxy; DN.supported = !!m.supported;
        const pips = peerIps(m); if (pips) DN.ownerIps = pips;
        if (DN.busy && (DN.mode === DN.want || m.error)) {
          DN.busy = false; clearTimeout(DN.timer);
          if (m.locked) { DN.want = DN.mode; if (DN.mode !== "participant") desk()?.tunnel?.enable(false).catch?.(() => {}); window.CloudDeskPremium?.showUpgrade(); }
          else if (m.error) toast("The network route could not be changed: " + String(m.error).slice(0, 200), "warn");
          else toast(DN.mode === "participant" ? "The other computer now goes online with YOUR IP address" : "The other computer uses its own IP address again", "success");
        }
        if (DN.mode === "owner" && !DN.busy) desk()?.tunnel?.enable(false).catch?.(() => {});
        renderDesktopNet();
      } else if (m.t === "o" && id) {
        if (!desk()?.tunnel || (DN.mode !== "participant" && DN.want !== "participant")) { dnSend({ t: "r", id, ok: false, err: "\"My IP\" is off." }); return; }
        desk().tunnel.open(id, String(m.host || "").slice(0, 255), Number(m.port));
      } else if (m.t === "d" && id && typeof m.d === "string") desk()?.tunnel?.data(id, m.d);
      else if (m.t === "x" && id) desk()?.tunnel?.close(id);
    }
  }
  function renderDesktopNet() {
    const box = $("#rdNet");
    if (!box) return;
    const who = escapeHtml(RD.peerName || "the owner");
    box.dataset.mode = DN.busy ? DN.want : DN.mode;
    const appHere = !!(desk() && desk().tunnel);
    $$('[data-action="rd-net"]', box).forEach(b => {
      b.setAttribute("aria-pressed", String(b.dataset.mode === (DN.busy ? DN.want : DN.mode)));
      b.disabled = DN.busy || (b.dataset.mode === "participant" && (!appHere || !DN.supported));
    });
    const info = $("#rdNetInfo");
    if (!info) return;
    if (!appHere) info.innerHTML = `${who}'s computer uses its own IP: ${ipsLabel(DN.ownerIps)}. <b>My IP</b> for Desktop Access needs the CloudDesk app on your computer too.`;
    else if (!DN.supported) info.innerHTML = `${who}'s computer uses its own IP: ${ipsLabel(DN.ownerIps)} (<b>My IP</b> is available when the shared computer runs Windows).`;
    else if (DN.busy) info.innerHTML = "Switching the network…";
    else if (DN.mode === "participant") info.innerHTML = DN.paused ? `<b>My IP</b> is chosen — paused while ${who} has control.` : `${who}'s computer goes online through <b>your</b> connection: ${ipsLabel(IPS)}. Websites see your IP.`;
    else info.innerHTML = `${who}'s computer uses its own IP: ${ipsLabel(DN.ownerIps)}.`;
  }
  async function setDesktopNet(mode) {
    if (!RD.controlling || DN.busy || (mode !== "owner" && mode !== "participant") || mode === DN.mode) return;
    if (mode === "participant" && await myIpUpsell()) return;            // 2.6.0: Premium feature
    if (mode === "participant") {
      if (!desk() || !desk().tunnel) { toast("My IP for Desktop Access needs the CloudDesk app on your computer too.", "warn"); return; }
      try { await desk().tunnel.enable(true); } catch (err) { toast("Your CloudDesk app could not switch on \"My IP\": " + err.message, "error"); return; }
      lookupIps().then(() => renderDesktopNet());
    }
    DN.want = mode; DN.busy = true;
    renderDesktopNet();
    dnSend({ t: "mode", mode });
    clearTimeout(DN.timer);
    DN.timer = setTimeout(() => {
      if (!DN.busy) return;
      DN.busy = false; DN.want = DN.mode;
      if (DN.mode !== "participant") desk()?.tunnel?.enable(false).catch?.(() => {});
      renderDesktopNet();
      toast("The other computer did not answer. Try again.", "warn");
    }, 20000);
  }
  function resetDesktopNet() {
    clearTimeout(DN.timer);
    DN.mode = "owner"; DN.want = "owner"; DN.busy = false; DN.paused = false; DN.systemProxy = false; DN.ownerIps = null;
    if (DN.flowPaused) dnFlow(true);
    desk()?.tunnel?.enable(false).catch?.(() => {});
    renderDesktopNet();
  }
  const rdSendCtl = obj => { try { if (RD.ctl?.readyState === "open") RD.ctl.send(JSON.stringify(obj)); } catch {} };
  const desktopHostSay = () => rdSendCtl({ k: "st", s: RD.paused ? "paused" : "live" });

  function onDesktopMessage(ev, ch) {
    if (typeof ev.data !== "string" || ev.data.length > 4096) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== "object") return;
    // Host side: only the participant whose request was accepted, on the channels of this connection.
    if (RD.hosting && RD.grantedPeer && remotePeerId === RD.grantedPeer && (ch === RD.ctl || ch === RD.move)) {
      if (m.k === "st") return;
      if (m.k === "au") { if (ch === RD.ctl) { if (m.on) startDesktopAudio(); else stopDesktopAudio(""); } return; }   // Share audio (also while paused)
      if (RD.paused) return;
      const sec = Math.floor(Date.now() / 1000);                                  // flood guard (the app limits again)
      if (RD.rate.sec !== sec) { RD.rate.sec = sec; RD.rate.n = 0; }
      if (++RD.rate.n > 1500) return;
      if (m.k === "m") {                                                          // the unreliable channel can reorder: older moves are dropped
        if (!Number.isInteger(m.q) || m.q <= RD.lastQ) return;
        RD.lastQ = m.q;
      } else if (Number.isInteger(m.q)) RD.lastQ = Math.max(RD.lastQ, m.q);
      arDesktopInput(m);                                     // 2.2.1 activity report
      desk()?.input(m);
      return;
    }
    if (RD.controlling && ch === RD.ctl && m.k === "st") {
      RD.lastHostMsg = Date.now();
      if (m.s === "audio") { RDS.on = !!m.on; RDS.busy = !!m.busy; renderDesktopAudio(String(m.text || "").slice(0, 200)); return; }
      if (m.s === "paused") setDesktopViewerState("paused");
      else if (m.s === "live") { setDesktopViewerState(RD.ready ? "ready" : "connecting"); if (!DN.ownerIps) dnSend({ t: "nsq" }); }   // ask for the owner's network state once it is live
      else if (m.s === "ended") endDesktopControlling(false, "revoked", String(m.text || "").slice(0, 200));
    }
  }

  /* --- Desktop Access "Share audio" (2.1.1) ---
     The person in control presses Share audio; the shared computer's app captures that computer's WHOLE system
     sound (Windows loopback: every program, video, browser and meeting) and sends it in the meeting's audio, mixed
     with the owner's microphone exactly like the existing screen-share sound. Off stops the capture at once;
     Desktop Access itself continues. The owner sees it in the red bar and can stop it there. */
  const RDA = { busy: false };
  const RDS = { on: false, busy: false, timer: null, duck: null };
  async function setAudioBitrate(high) {           // music needs more than a voice
    const sd = peerConnection && getSender(peerConnection, "audio");
    if (!sd) return;
    try {
      const p = sd.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      if (high) p.encodings[0].maxBitrate = 128000; else delete p.encodings[0].maxBitrate;
      await sd.setParameters(p);
    } catch {}
  }
  const desktopAudioSay = text => rdSendCtl({ k: "st", s: "audio", on: !!desktopAudioStream, busy: RDA.busy, text: String(text || "").slice(0, 200) });
  async function startDesktopAudio() {
    if (!RD.hosting) return;
    if (desktopAudioStream || RDA.busy) { desktopAudioSay(""); return; }
    const d = desk();
    if (!d || !d.systemAudioSource) { desktopAudioSay("The other computer's CloudDesk app cannot share sound. It needs CloudDesk 2.1.1 or newer."); return; }
    RDA.busy = true; desktopAudioSay("");
    let stream = null;
    try {
      const src = await d.systemAudioSource();
      if (!src || !src.ok) throw new Error((src && src.message) || "Sound sharing is not available on that computer.");
      // Electron's desktop capture: the system sound (loopback) comes together with a picture of the screen; the
      // picture of this second capture is tiny and stopped at once, only the sound is kept.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "desktop" } },
        video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: src.sourceId, maxWidth: 64, maxHeight: 64, maxFrameRate: 1 } }
      });
      stream.getVideoTracks().forEach(t => t.stop());
      const a = stream.getAudioTracks()[0];
      if (!a) throw Object.assign(new Error("no audio track"), { name: "NotFoundError" });
      if (!RD.hosting) { a.stop(); RDA.busy = false; return; }
      desktopAudioStream = new MediaStream([a]);
      a.onended = () => { if (desktopAudioStream && desktopAudioStream.getAudioTracks()[0] === a) stopDesktopAudio("The sound device of that computer stopped (unplugged or changed). Press Share audio again."); };
      RDA.busy = false;
      await syncAudioSender();
      await setAudioBitrate(true);
      renderDesktopHostBar();
      desktopAudioSay("");
      toast(`${RD.requesterName || "The other participant"} now hears your computer's sound. Stop it in the red bar.`, "warn");
    } catch (err) {
      stream?.getTracks().forEach(t => t.stop());
      RDA.busy = false;
      const n = err && err.name;
      const text = n === "NotFoundError" || n === "NotReadableError" || n === "AbortError"
        ? "No sound could be captured on that computer: it has no active speaker or headphone device, or the device is in use exclusively by another program."
        : n === "NotAllowedError" ? "That computer did not allow its sound to be captured."
        : (err && err.message) || "Sound sharing could not start.";
      desktopAudioSay(text);
    }
  }
  async function stopDesktopAudio(text) {
    if (!desktopAudioStream) { if (RD.hosting) desktopAudioSay(text); return; }
    desktopAudioStream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    desktopAudioStream = null;
    await syncAudioSender();
    await setAudioBitrate(false);
    renderDesktopHostBar();
    desktopAudioSay(text);
  }
  // controller side
  function renderDesktopAudio(text) {
    const b = $('[data-action="rd-audio"]');
    if (b) {
      b.setAttribute("aria-pressed", RDS.on ? "true" : "false");
      b.textContent = RDS.busy ? "🔊 Starting sound…" : RDS.on ? "🔇 Stop audio" : "🔊 Share audio";
      b.disabled = RDS.busy;
    }
    const el = $("#rdAudioState");
    if (el) {
      const msg = text || (RDS.on ? `🔊 You hear the sound of ${RD.peerName || "the other"}'s computer.` : "");
      el.hidden = !msg; el.textContent = msg; el.dataset.error = text && !RDS.on ? "1" : "0";
    }
    if (!RDS.busy) clearTimeout(RDS.timer);
    echoGuard(RDS.on && RD.controlling);
  }
  function toggleDesktopAudio() {
    if (!RD.controlling || RDS.busy) return;
    if ($("#remoteDesktopCard")?.dataset.state === "connecting") { renderDesktopAudio("Wait until the desktop is connected."); return; }
    const want = !RDS.on;
    RDS.busy = want;
    rdSendCtl({ k: "au", on: want, q: ++RD.seq });
    if (!want) { RDS.on = false; }               // stopping is immediate on this side; the owner confirms
    renderDesktopAudio("");
    clearTimeout(RDS.timer);
    if (want) RDS.timer = setTimeout(() => { if (RDS.busy) { RDS.busy = false; renderDesktopAudio("No answer from the other computer's CloudDesk app. Try again."); } }, 15000);
  }
  function resetDesktopAudio() { RDS.on = false; RDS.busy = false; clearTimeout(RDS.timer); renderDesktopAudio(""); }
  // Echo guard: the shared computer's sound also contains what IT plays - including this person's own voice from
  // the meeting. While this person is talking (and shortly after, the echo comes back delayed) the other side's
  // sound is turned down, so they do not hear themselves loudly. Only while Share audio is on.
  function echoGuard(on) {
    const a = $("#remoteAudio");
    if (!on) { if (RDS.duck) { clearInterval(RDS.duck.timer); try { RDS.duck.ctx.close(); } catch {} RDS.duck = null; } if (a) a.volume = 1; return; }
    if (RDS.duck) return;
    const ctx = window.AudioContext ? new AudioContext() : null;
    if (!ctx) return;
    const an = ctx.createAnalyser(); an.fftSize = 512;
    const buf = new Float32Array(an.fftSize);
    let src = null, srcTrack = null, until = 0;
    const timer = setInterval(() => {
      const t = micStream?.getAudioTracks().find(x => x.readyState === "live" && x.enabled) || null;
      if (t !== srcTrack) { try { src?.disconnect(); } catch {} src = null; srcTrack = t; if (t) { src = ctx.createMediaStreamSource(new MediaStream([t])); src.connect(an); } }
      let peak = 0;
      if (src) { an.getFloatTimeDomainData(buf); for (const x of buf) peak = Math.max(peak, Math.abs(x)); }
      if (peak > 0.06) until = performance.now() + 700;
      const el = $("#remoteAudio");
      if (el) el.volume = performance.now() < until ? 0.25 : 1;
    }, 50);
    ctx.resume().catch(() => {});
    RDS.duck = { ctx, timer };
  }

  /* --- host --- */
  function say(msg) {
    const hint = $("#accessExtHint");
    if (hint) { hint.hidden = !msg; hint.textContent = msg || ""; }
    if (msg) toast(msg, "error");
  }
  async function tuneDesktopSender() {
    const t = videoTransceivers(peerConnection)[1];
    if (!t || !RD.hosting) return;
    try {
      const p = t.sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = 15000000;
      p.encodings[0].maxFramerate = 60;
      try { p.degradationPreference = "maintain-resolution"; } catch {}          // text stays sharp; measured 1920 wide at 60 fps
      await t.sender.setParameters(p);
    } catch {}
  }
  function renderDesktopHostBar() {
    const bar = $("#rdHostBar");
    if (!bar) return;
    bar.hidden = !RD.hosting;
    bar.dataset.state = RD.paused ? "paused" : "live";
    if (!RD.hosting) return;
    const who = escapeHtml(RD.requesterName || "A participant");
    $("#rdHostBarText").innerHTML = (RD.paused ? `Paused. <b>${who}</b> can only watch your desktop now.` : `<b>${who}</b> is controlling your entire desktop.`) +
      (desktopAudioStream ? ` <b>🔊 Your computer's sound is shared with ${who}.</b>` : "");
    const sb = bar.querySelector('[data-action="rd-audio-stop"]');
    if (sb) sb.hidden = !desktopAudioStream;
    const pill = bar.querySelector(".pill");
    if (pill) pill.textContent = RD.paused ? "⏸ PAUSED" : "LIVE";
    const b = bar.querySelector('[data-action="rd-pause"]');
    if (b) b.textContent = RD.paused ? "Give control back" : "Take back control";
    const n = $("#rdHostNet");
    if (n) n.innerHTML = DN.mode === "participant"
      ? (RD.paused ? "🌎 Network: your own IP while you have control" : `🌎 Network: <b>${who}'s IP</b> — this computer goes online through their connection${DN.systemProxy ? " (restored when access ends)" : ""}`)
      : `🌐 Network: <b>your IP</b> (${ipsLabel(IPS)})${localIpsLabel()}`;
  }
  function stopDesktopStream() {
    RD.stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
    RD.stream = null;
  }
  async function acceptDesktop() {
    const s = CA.incoming;
    if (!s || s.state !== "pending" || CA.busy || RD.hosting || RD.starting) return;
    if (!desk()) return say("Desktop Access can only be accepted in the CloudDesk desktop app.");
    if (RB.hosting || RB.starting) return say("Your Chrome is being shared right now. End that first.");
    if (RB.controlling || RD.controlling) return say("You are controlling the other person's computer right now. End that first.");
    if (state.sharing) return say("Stop your screen share first, then press Accept.");
    if (!(await waitForPeerConnection())) return say("Meeting connection is not ready yet. Wait until the meeting says Connected, then press Accept again.");
    if (remotePeerId !== s.requesterPid) return say("The person who asked is no longer connected to you.");

    CA.busy = true; RD.starting = true; say("");
    renderAccessCard();
    const fail = msg => { CA.busy = false; RD.starting = false; stopDesktopStream(); renderAccessCard(); if (msg) say(msg); };
    // 1) the app itself asks the owner (a native window that this web page cannot press) and checks OS permissions
    let prep;
    try { prep = await desk().prepareHost({ requesterName: s.requesterName || "", requesterEmail: s.requesterEmail || "" }); }
    catch (err) { return fail("The desktop app could not start: " + err.message); }
    if (!prep || !prep.ok) {
      fail(prep && prep.denied ? "" : (prep && prep.message) || "Desktop Access could not start.");
      if (prep && prep.denied) await rejectAccess();
      return;
    }
    // 2) capture the chosen screen
    try {
      RD.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
        chromeMediaSource: "desktop", chromeMediaSourceId: prep.sourceId, maxWidth: prep.maxWidth, maxHeight: prep.maxHeight, maxFrameRate: 60 } } });
    } catch (err) {
      desk().cancelPrepare?.();
      return fail("Your screen could not be captured (" + (err.name || "error") + "). Check the screen recording permission and try again.");
    }
    const track = RD.stream.getVideoTracks()[0];
    try { track.contentHint = "detail"; } catch {}
    // 3) the server records the approval; 4) the app activates it directly with the server and starts allowing input
    const d = await caApi("POST", `/${encodeURIComponent(s.id)}/decision`, { accept: true, desktopApp: true });
    if (!d.ok || !d.token) {
      desk().cancelPrepare?.();
      fail(d.message || "The request could not be accepted.");
      if (d.session) incomingChanged(d.session);
      return;
    }
    CA.hostSession = s.id;
    incomingChanged(d.session);
    const started = await desk().startHost({ sid: s.id, token: d.token, requesterName: s.requesterName || "" }).catch(err => ({ ok: false, message: err.message }));
    if (!started || !started.ok) {
      CA.hostSession = null;
      caApi("POST", `/${encodeURIComponent(s.id)}/end`, { reason: "The desktop app could not start" });
      return fail((started && started.message) || "The desktop app could not start the session.");
    }
    CA.busy = false; RD.starting = false;
    RD.hosting = true; RD.sessionId = s.id;
    arStart(s.id, "desktop");                                // 2.2.1: record the session for its activity report
    RD.grantedPeer = s.requesterPid; RD.requesterName = s.requesterName || "Participant"; RD.paused = false; RD.lastQ = 0;
    track.onended = () => { if (RD.hosting) endDesktopHosting(true, "Screen capture stopped."); };
    await syncScreenSender();
    await tuneDesktopSender();
    DN.mode = "owner";
    dnWire();
    renderDesktopHostBar();
    renderMyAccess();
    desktopHostSay();
    dnHostState();
    lookupIps().then(() => { if (RD.hosting) dnHostState(); });
    toast(`${RD.requesterName} now controls your desktop. Press Ctrl+Alt+Shift+X at any time to stop.`, "success");
  }
  async function endDesktopHosting(notifyServer, reason) {
    if (!RD.hosting && !RD.starting) return;
    arStop(reason);
    const id = CA.hostSession;
    await stopDesktopAudio("");
    rdSendCtl({ k: "st", s: "ended", text: String(reason || "").slice(0, 200) });
    RD.hosting = false; RD.starting = false; RD.grantedPeer = ""; RD.sessionId = ""; RD.paused = false;
    CA.hostSession = null; CA.busy = false;
    DN.mode = "owner"; DN.systemProxy = false;
    desk()?.net?.setMode("owner").catch?.(() => {});
    stopDesktopStream();
    await syncScreenSender();
    renderDesktopHostBar();
    renderMyAccess();
    desk()?.stopHost({ reason: String(reason || "").slice(0, 200), notify: false }).catch?.(() => {});
    if (notifyServer && id) await caApi("POST", `/${encodeURIComponent(id)}/end`, { reason: String(reason || "Access revoked").slice(0, 200) });
  }
  function onDesktopAppEvent(e) {                     // from the app: the always-on-top bar, the hotkey, or the server's "no"
    if (!e || !RD.hosting) return;
    if (e.type === "paused") { if (!!e.paused !== !!RD.paused) arEvent(e.paused ? "pause" : "resume"); RD.paused = !!e.paused; renderDesktopHostBar(); desktopHostSay(); dnHostState(); }
    if (e.type === "stopped") { toast("Desktop Access ended: " + (e.reason || "stopped"), "warn"); endDesktopHosting(true, e.reason || "Desktop Access ended"); }
  }

  /* --- controller --- */
  function setDesktopViewerState(st, detail) {
    const card = $("#remoteDesktopCard");
    if (card) card.dataset.state = st;
    const who = escapeHtml(RD.peerName || "Participant");
    const d = detail ? " — " + escapeHtml(String(detail).slice(0, 200)) : "";
    const map = {
      connecting: `<span class="pill">Connecting…</span> <b>Connecting to the desktop</b> of <b>${who}</b>`,
      ready: `<span class="pill live" style="margin-right:6px">LIVE</span><b>Connected</b> — you control the desktop of <b>${who}</b>`,
      paused: `<span class="pill scheduled">Paused</span> <b>${who} took back control</b> — view only until they give it back`,
      reconnecting: `<span class="pill scheduled">Reconnecting…</span> <b>Connection interrupted</b>${d}`,
      failed: `<span class="pill ended">Failed</span> <b>Connection failed</b>${d}`,
      revoked: `<span class="pill ended">Ended</span> <b>Desktop Access ended</b>${d}`
    };
    const sub = $("#rdControllerText");
    if (sub) sub.innerHTML = map[st] || "";
    const overlay = $("#rdWaiting");
    if (overlay) {
      const txt = { connecting: "Connecting to the desktop…", reconnecting: "Reconnecting…", failed: "Connection failed." + (detail ? " " + detail : ""), revoked: "Desktop Access ended." + (detail ? " " + detail : "") }[st];
      overlay.hidden = !txt;
      if (txt) overlay.textContent = txt;
    }
    const v = $("#rdVideo");
    if (v) v.classList.toggle("rb-locked", st !== "ready");
  }
  function openDesktopViewer(ownerName) {
    const card = $("#remoteDesktopCard"), v = $("#rdVideo");
    if (!card || !v) return;
    clearTimeout(RD.closeTimer);
    RD.controlling = true; RD.ready = false; RD.seq = 0; RD.peerName = ownerName; RD.lastHostMsg = Date.now();
    resetDesktopAudio();
    const rx = videoTransceivers(peerConnection)[1]?.receiver;
    try { if (rx) { rx.playoutDelayHint = 0; rx.jitterBufferTarget = 0; } } catch {}
    v.srcObject = remoteScreenStream;
    v.play().catch(() => {});
    card.hidden = false;
    document.body.classList.add("rb-full");
    dnWire(); resetDesktopNet();
    dnSend({ t: "nsq" });   // the owner's state may have arrived before this viewer opened (it was ignored then): ask again
    setDesktopViewerState("connecting");
    v.focus();
    clearInterval(RD.frameTimer);
    RD.frameTimer = setInterval(() => {
      if (!RD.controlling) return clearInterval(RD.frameTimer);
      if (v.videoWidth > 0 && v.readyState >= 2 && !RD.ready) {
        RD.ready = true;
        if ($("#remoteDesktopCard")?.dataset.state === "connecting") setDesktopViewerState("ready");
      }
    }, 200);
  }
  function endDesktopControlling(notify, finalState = "", detail = "") {
    if (!RD.controlling) return;
    if (notify) {
      rdSendCtl({ k: "r", q: ++RD.seq });
      if (CA.mine && isDesktopSession(CA.mine) && ["approved", "active"].includes(CA.mine.state)) {
        caApi("POST", `/${encodeURIComponent(CA.mine.id)}/end`, { reason: "Ended by " + (state.user || "the person in control") }).then(r => { if (r.session) myAccessChanged(r.session); });
      }
    }
    RD.controlling = false; RD.ready = false;
    resetDesktopAudio();
    resetDesktopNet();
    clearInterval(RD.frameTimer); RD.frameTimer = null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    const close = () => {
      const card = $("#remoteDesktopCard"), v = $("#rdVideo");
      if (card) card.hidden = true;
      if (v) v.srcObject = null;
      document.body.classList.remove("rb-full");
    };
    clearTimeout(RD.closeTimer);
    if (finalState) { setDesktopViewerState(finalState, detail); RD.closeTimer = setTimeout(close, 2500); } else close();
  }
  function rdTeardown(hard) {
    RD.ctl = null; RD.move = null; RD.net = null;
    if (hard) {
      if (RD.hosting || RD.starting) endDesktopHosting(true, "The other participant left the meeting.");
      if (RD.controlling) endDesktopControlling(false, "failed", "The other participant left the meeting.");
    } else if (RD.controlling) setDesktopViewerState("reconnecting", "the meeting connection is being restored");
  }

  /* "My pointer" (2.1.1): the person in control sees their OWN mouse pointer over the remote picture, drawn by their
     computer at once - like Chrome Remote Desktop. The owner's real pointer is inside the video and can only follow
     after capture + encoding + network + decoding (about 0.1 - 0.3 s); showing only that one is what made the mouse
     feel slow and heavy. Off = only the owner's pointer in the picture (the 2.0 behaviour). Remembered per browser. */
  let rdPointerMem = null;                    // 2.3.1: the choice for this page when it may not be remembered (no functional consent)
  function localPointerOn() { if (rdPointerMem !== null) return rdPointerMem; try { return localStorage.getItem("clouddesk-rd-pointer") !== "picture"; } catch { return true; } }
  function setLocalPointer(on) {
    rdPointerMem = !!on;
    try { if (window.CloudXConsent && CloudXConsent.allows("functional")) localStorage.setItem("clouddesk-rd-pointer", on ? "local" : "picture"); } catch {}   // 2.3.1: remembered only with functional consent
    const card = $("#remoteDesktopCard");
    if (card) card.dataset.pointer = on ? "local" : "picture";
    const b = $('[data-action="rd-pointer"]');
    if (b) { b.setAttribute("aria-pressed", on ? "true" : "false"); b.title = on ? "Your own pointer is shown (instant). Click to show only the other computer's pointer." : "Only the other computer's pointer is shown (follows with a short delay). Click to show your own pointer too."; }
  }

  function initDesktopInput() {
    const v = $("#rdVideo");
    if (!v) return;
    setLocalPointer(localPointerOn());
    const live = () => RD.controlling && RD.ready && $("#remoteDesktopCard")?.dataset.state === "ready";
    const pos = e => {                                        // position inside the real picture (ignores letterbox bars)
      const r = v.getBoundingClientRect();
      const vw = v.videoWidth || r.width, vh = v.videoHeight || r.height;
      const scale = Math.min(r.width / vw, r.height / vh);
      const cw = vw * scale, ch = vh * scale;
      const clamp = n => Math.min(Math.max(n, 0), 1);
      return { x: clamp((e.clientX - (r.left + (r.width - cw) / 2)) / cw), y: clamp((e.clientY - (r.top + (r.height - ch) / 2)) / ch) };
    };
    const ctl = m => { if (live()) rdSendCtl({ ...m, q: ++RD.seq }); };
    // 2.1.1: moves leave the moment the mouse reports them ("pointerrawupdate", not once per screen frame like
    // "pointermove"), at most one every 4 ms (a 1000 Hz mouse would otherwise flood the owner's app); the newest
    // position is always sent, a skipped one is replaced by a newer one 4 ms later at the latest.
    const MOVE_GAP_MS = 4;
    let lastMoveAt = 0, pendingMove = null, moveTimer = null;
    const sendNow = p => {
      if (!live() || RD.move?.readyState !== "open" || RD.move.bufferedAmount > 16384) return;   // a backlog is dropped, never queued
      lastMoveAt = performance.now();
      try { RD.move.send(JSON.stringify({ k: "m", ...p, q: ++RD.seq })); } catch {}
    };
    const sendMove = e => {
      pendingMove = pos(e);
      const wait = MOVE_GAP_MS - (performance.now() - lastMoveAt);
      if (wait <= 0) { clearTimeout(moveTimer); moveTimer = null; const p = pendingMove; pendingMove = null; sendNow(p); }
      else if (!moveTimer) moveTimer = setTimeout(() => { moveTimer = null; if (pendingMove) { const p = pendingMove; pendingMove = null; sendNow(p); } }, wait);
    };
    // both are listened to: "pointermove" is used only while no raw updates come (browsers / pages where
    // pointerrawupdate is not available, e.g. not a secure context, or events created by other code)
    let rawAt = -1e9;
    v.addEventListener("pointerrawupdate", e => { rawAt = performance.now(); sendMove(e); });
    v.addEventListener("pointermove", e => { if (performance.now() - rawAt > 250) sendMove(e); });
    v.addEventListener("pointerdown", e => {
      e.preventDefault(); v.focus();
      try { v.setPointerCapture(e.pointerId); } catch {}
      clearTimeout(moveTimer); moveTimer = null; pendingMove = null;
      ctl({ k: "d", b: e.button, ...pos(e) });
    });
    const up = e => { e.preventDefault(); ctl({ k: "u", b: e.button, ...pos(e) }); };
    v.addEventListener("pointerup", up);
    v.addEventListener("pointercancel", up);
    v.addEventListener("contextmenu", e => e.preventDefault());
    let wheel = null, wheelTimer = null;
    v.addEventListener("wheel", e => {
      e.preventDefault();
      const f = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      wheel = wheel || { dx: 0, dy: 0 };
      wheel.dx += e.deltaX * f; wheel.dy += e.deltaY * f;
      if (!wheelTimer) wheelTimer = setTimeout(() => { wheelTimer = null; const w = wheel; wheel = null; if (w) ctl({ k: "w", dx: Math.round(w.dx), dy: Math.round(w.dy) }); }, 16);
    }, { passive: false });
    v.addEventListener("keydown", e => { if (e.isComposing || !e.code) return; e.preventDefault(); ctl({ k: "kd", c: e.code }); });
    v.addEventListener("keyup", e => { if (e.isComposing || !e.code) return; e.preventDefault(); ctl({ k: "ku", c: e.code }); });
    v.addEventListener("blur", () => { if (RD.controlling) ctl({ k: "r" }); });     // never leave Ctrl / Shift stuck on the host
    $("#rdTextForm")?.addEventListener("submit", e => {                             // phones and tablets, or pasting local text
      e.preventDefault();
      const box = $("#rdText");
      if (box?.value) { ctl({ k: "t", text: box.value.slice(0, 2000) }); box.value = ""; }
    });
  }
  async function toggleDesktopFullscreen() {
    const card = $("#remoteDesktopCard");
    if (!card) return;
    if (document.fullscreenElement) { await document.exitFullscreen().catch(() => {}); return; }
    await card.requestFullscreen?.().catch(() => {});
    navigator.keyboard?.lock?.().catch(() => {});                                   // Windows key, Alt+Tab go to the remote computer
    $("#rdVideo")?.focus();
  }
  function sendDesktopCombo(keys) { if (RD.controlling && RD.ready) { rdSendCtl({ k: "c", keys, q: ++RD.seq }); $("#rdVideo")?.focus(); } }

  /* --- Chrome Access: one request flow, decided and enforced by the server (/api/access) ---
     Either participant presses "Request Chrome Access". The OTHER participant (the owner of the Chrome that would be
     shared) sees who asks (their CloudDesk account) and answers Accept or Reject. Every step is a server call; the
     server tells both pages about each state change ("access-state"). On Accept the owner's page receives a grant
     signed by the server and gives it to the owner's extension, which checks the signature and asks the server
     before it controls anything, and keeps checking every 3 s. */
  const CA_TEXT = {
    none: "",
    pending: "Pending — waiting for {owner} to answer your request…",
    approved: "Approved — {owner}'s Chrome is starting the session…",
    active: "Active — you control {owner}'s Chrome window.",
    rejected: "Rejected — {owner} declined your request.",
    revoked: "Revoked — {reason}",
    expired: "Expired — {reason}",
    disconnected: "Disconnected — {reason}"
  };
  const CA = { mine: null, incoming: null, ext: null, extTimer: null, busy: false, syncTimer: null, hostSession: null, lastStates: new Map(), handoffTimer: null, acceptHint: "" };
  try { CA.acceptHint = sessionStorage.getItem("clouddesk-accept-hint") || ""; sessionStorage.removeItem("clouddesk-accept-hint"); } catch {}
  const caApi = async (method, path, body) => {
    const q = method === "GET" ? (path.includes("?") ? "&" : "?") + new URLSearchParams({ code: roomCode || "", me: localParticipantId }) : "";
    try {
      const r = await fetch(`${API_URL}/api/access${path}${q}`, {
        method,
        headers: signalHeaders(method === "GET" ? {} : { "Content-Type": "application/json" }),
        body: method === "GET" ? undefined : JSON.stringify({ code: roomCode, me: localParticipantId, ...(body || {}) })
      });
      const j = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, ...j };
    } catch {
      return { ok: false, status: 0, message: "Network error - check the connection to the CloudDesk server" };
    }
  };
  window.__clouddeskAccess = { state: () => ({ mine: CA.mine, incoming: CA.incoming, hosting: RB.hosting, controlling: RB.controlling, desktopHosting: RD.hosting, desktopControlling: RD.controlling, desktopReady: RD.ready }) };   // read by the automated tests

  // Requester side: the one status line under the button. data-state carries the server state.
  function renderMyAccess() {
    const s = CA.mine;
    const st = s ? s.state : "none";
    const text = s ? ((isDesktopSession(s) ? DA_TEXT[st] : CA_TEXT[st]) || "").replace("{owner}", s.ownerName || "the other participant").replace("{reason}", s.endReason || st) : "";
    renderRequestStatus(text, st);
    const btn = $('[data-action="request-access"]');
    if (btn) {
      const busy = st === "pending" || st === "approved" || st === "active";
      btn.disabled = busy || RB.hosting || RD.hosting;
      btn.querySelector("span.lbl") && (btn.querySelector("span.lbl").textContent = st === "pending" && !isDesktopSession(s) ? "Request pending…" : "Request Chrome Access");
    }
    const dbtn = $('[data-action="request-desktop"]');
    if (dbtn) {
      dbtn.disabled = st === "pending" || st === "approved" || st === "active" || RB.hosting || RD.hosting;
      dbtn.querySelector("span.lbl") && (dbtn.querySelector("span.lbl").textContent = st === "pending" && isDesktopSession(s) ? "Request pending…" : "Request Desktop Access");
    }
  }
  function myAccessChanged(s) {
    const prev = CA.mine && CA.mine.id === s.id ? CA.mine.state : "";
    CA.mine = s;
    renderMyAccess();
    if (prev === s.state) return;
    if (isDesktopSession(s)) {
      if (s.state === "active") { if (!RD.controlling) openDesktopViewer(s.ownerName || "Participant"); toast("Desktop Access is active", "success"); }
      else if (s.state === "approved") toast(`${s.ownerName || "The other participant"} accepted — starting their desktop…`, "success");
      else if (s.state === "rejected") toast("Your Desktop Access request was declined", "warn");
      else if (["revoked", "expired", "disconnected"].includes(s.state)) {
        if (RD.controlling) endDesktopControlling(false, s.state === "revoked" ? "revoked" : "failed", s.endReason || "");
        if (s.endedBy !== "requester") toast(`Desktop Access ${s.state}: ${s.endReason || ""}`, "warn");
      }
      return;
    }
    if (s.state === "active") {
      RB.peerName = s.ownerName || "Participant";
      if (!RB.controlling) openRemoteBrowserWorkspace(RB.peerName);
      toast("Chrome Access is active", "success");
    } else if (s.state === "approved") {
      toast(`${s.ownerName || "The other participant"} accepted — starting their Chrome…`, "success");
    } else if (s.state === "rejected") {
      toast("Your Chrome Access request was declined", "warn");
    } else if (["revoked", "expired", "disconnected"].includes(s.state)) {
      if (RB.controlling) endControlling(false, s.state === "revoked" ? "revoked" : "failed", s.endReason || "");
      if (s.endedBy !== "requester") toast(`Chrome Access ${s.state}: ${s.endReason || ""}`, "warn");
    }
  }

  // Owner side: the request card (identity, scope, warning, extension state, Accept / Reject).
  async function refreshCardExtension() {
    clearTimeout(CA.extTimer); CA.extTimer = null;
    if (!CA.incoming || CA.incoming.state !== "pending" || isDesktopSession(CA.incoming)) return;
    CA.ext = ext() ? await refreshExtensionStatus(true) : null;
    renderAccessCard();
    if (!CA.ext || !CA.ext.ready) CA.extTimer = setTimeout(refreshCardExtension, 3000);   // notices an install / fix by itself
  }
  function renderAccessCard() {
    const card = $("#accessCard");
    if (!card) return;
    const s = CA.incoming;
    const open = !!s && s.state === "pending";
    card.hidden = !open;
    if (!open) return;
    const who = $("#accessWho");
    if (who) who.innerHTML = `<b>${escapeHtml(s.requesterName || "A participant")}</b>${s.requesterEmail ? ` <span class="muted">(${escapeHtml(s.requesterEmail)})</span>` : ""}`;
    // 2.2.0: which client the request came from (the requester's badge in the participant list)
    const from = $("#accessFrom");
    const rc = participantRoster.get(s.requesterPid)?.client;
    if (from) { from.innerHTML = rc ? "Sent from " + clientBadge(rc) : ""; from.hidden = !rc; }
    const wantsDesktop = isDesktopSession(s);
    card.dataset.mode = wantsDesktop ? "desktop" : "chrome";
    if ($("#accessTitle")) $("#accessTitle").textContent = wantsDesktop ? "Desktop Access Request" : "Chrome Access Request";
    if ($("#accessAsks")) $("#accessAsks").textContent = wantsDesktop ? " asks to control your entire desktop." : " asks to control your Chrome.";
    $$("[data-access-mode]", card).forEach(el => { el.hidden = el.dataset.accessMode !== (wantsDesktop ? "desktop" : "chrome"); });
    if (wantsDesktop) {
      const status = $("#accessStatus");
      // In Chrome: "Accept in the CloudDesk app" opens THIS meeting in the CloudDesk desktop app (clouddesk:// link,
      // the running app is reused), already logged in; the request moves there and is confirmed in the app.
      const msg = desk() ? (CA.busy ? "Starting Desktop Access… check the CloudDesk window that asks for your confirmation."
          : CA.acceptHint && s.id === CA.acceptHint ? "You chose Accept in Chrome. Press Accept here to confirm Desktop Access in the CloudDesk app." : "")
        : IS_IOS ? "This device cannot be shared. Reject this request, or open the meeting in the CloudDesk app on a Windows computer."
        : CA.busy ? "Opening the CloudDesk app… If your browser asks \"Open CloudDesk?\", choose Open. Then confirm the request in the app."
        : "Desktop Access shares your whole computer through the CloudDesk desktop app. Press Accept in the app: CloudDesk opens this meeting in the app (already logged in) and you confirm there. Not installed yet? Get it on the Desktop App page.";
      card.dataset.discovery = desk() || !IS_IOS ? "ready" : "ext-missing";
      if (status) { status.textContent = msg; status.hidden = !msg; status.dataset.kind = desk() || !IS_IOS ? "ready" : "ext-missing"; }
      card.classList.toggle("access-attention", !!(desk() && CA.acceptHint && s.id === CA.acceptHint));
      const left = $("#accessExpires");
      if (left && s.requestExpiresAt) left.textContent = "This request expires at " + new Date(localTime(s, s.requestExpiresAt)).toLocaleTimeString() + ".";
      const ok = card.querySelector('[data-action="accept"]');
      if (ok) { ok.disabled = CA.busy || IS_IOS; ok.textContent = desk() ? "Accept" : "Accept in the CloudDesk app"; }
      const no = card.querySelector('[data-action="reject"]');
      if (no) no.disabled = CA.busy;
      return;
    }
    const r = CA.ext;
    let msg = "", kind = "ready";
    if (!ext()) { kind = "ext-missing"; msg = EXT_TEXT["not-installed"][1]; }
    else if (!r) { kind = "checking"; msg = "Checking the CloudDesk Browser Control extension…"; }
    else if (!r.ready) { kind = "ext-" + r.state; msg = (EXT_TEXT[r.state] || EXT_TEXT["not-installed"])[1]; }
    else if (CA.busy) { kind = "starting"; msg = "Starting Chrome Access…"; }
    if (desk()) {
      // In the app: Chrome Access is confirmed in Google Chrome. "Accept in Chrome" opens this meeting there
      // (already logged in) and the request moves with it.
      kind = CA.busy ? "starting" : "ready";
      msg = CA.busy ? "Opening Google Chrome… confirm the request in the Chrome tab that opens (it needs the CloudDesk extension)."
        : "Chrome Access shares Google Chrome. Press Accept in Chrome: CloudDesk opens this meeting in your Google Chrome, already logged in, and you confirm there.";
    }
    card.dataset.discovery = kind;
    const status = $("#accessStatus");
    if (status) { status.textContent = msg; status.hidden = !msg; status.dataset.kind = kind; }
    const left = $("#accessExpires");
    if (left && s.requestExpiresAt) left.textContent = "This request expires at " + new Date(localTime(s, s.requestExpiresAt)).toLocaleTimeString() + ".";
    const accept = card.querySelector('[data-action="accept"]');
    if (accept) {
      accept.disabled = CA.busy || (!desk() && !(r && r.ready));
      accept.textContent = desk() ? "Accept in Chrome" : "Accept";
    }
    if (!desk() && CA.acceptHint && s.id === CA.acceptHint) {
      card.classList.add("access-attention");
      if (!msg) { msg = "You chose Accept in the CloudDesk app. Press Accept here to confirm Chrome Access in this Chrome window."; if (status) { status.textContent = msg; status.hidden = false; } }
    }
    const reject = card.querySelector('[data-action="reject"]');
    if (reject) reject.disabled = CA.busy;
  }
  function incomingChanged(s) {
    const prev = CA.incoming && CA.incoming.id === s.id ? CA.incoming.state : "";
    CA.incoming = s;
    if (s.state === "pending" && prev !== "pending") { CA.ext = null; renderAccessCard(); refreshCardExtension(); toast(`${s.requesterName || "A participant"} requests ${accessName(s)}`, "info"); return; }
    renderAccessCard();
    if (prev === s.state) return;
    if (s.state === "expired" && prev === "pending") toast(`The ${accessName(s)} request expired`, "warn");
    if (isDesktopSession(s)) {
      if (["revoked", "expired", "disconnected"].includes(s.state) && (RD.hosting || RD.starting) && CA.hostSession === s.id) {
        endDesktopHosting(false, s.endReason || s.state);
        if (s.endedBy === "requester") toast(`${s.requesterName || "The other participant"} stopped controlling your desktop`, "warn");
        else if (s.endedBy !== "owner") toast(`Desktop Access ${s.state}: ${s.endReason || ""}`, "warn");
      }
      return;
    }
    if (["revoked", "expired", "disconnected"].includes(s.state) && (RB.hosting || RB.starting) && CA.hostSession === s.id) {
      endHosting(false, s.endReason || s.state, s.state === "revoked" ? "revoked" : "failed");
      if (s.endedBy === "requester") toast(`${s.requesterName || "The other participant"} stopped controlling your Chrome`, "warn");
      else if (s.endedBy !== "owner") toast(`Chrome Access ${s.state}: ${s.endReason || ""}`, "warn");
    }
  }

  // Every access-state message from the server lands here (and the periodic sync, in case one was missed).
  function onAccessState(s) {
    if (s && typeof s === "object" && typeof s.serverNow === "number") s.__rx = Date.now();   // when it arrived here (see localTime)
    if (!s || !s.id) return;
    if (s.role === "requester") myAccessChanged(s);
    else if (s.role === "owner") incomingChanged(s);
    const open = (CA.mine && ["pending", "approved", "active"].includes(CA.mine.state)) || (CA.incoming && ["pending", "approved", "active"].includes(CA.incoming.state));
    if (open && !CA.syncTimer) CA.syncTimer = setInterval(syncAccess, 5000);
    if (!open && CA.syncTimer) { clearInterval(CA.syncTimer); CA.syncTimer = null; }
  }
  async function syncAccess() {
    const r = await caApi("GET", "/current");
    if (!r.ok || !Array.isArray(r.sessions)) return;
    for (const s of r.sessions) {
      const known = s.role === "requester" ? CA.mine : CA.incoming;
      if (known && known.id === s.id && known.state !== s.state) onAccessState(s);
    }
  }

  async function requestChromeAccess(mode = "chrome") {
    const name = mode === "desktop" ? "Desktop Access" : "Chrome Access";
    if (RB.controlling || RD.controlling) { toast("You are already controlling the other person's computer. End that first.", "info"); return; }
    if (RB.hosting || RD.hosting) { toast("Your computer is being shared right now. End that first.", "info"); return; }
    if (!peerConnection || peerConnection.connectionState !== "connected" || !remotePeerId) { toast("Meeting connection is not ready yet", "error"); return; }
    const r = await caApi("POST", "/request", { to: remotePeerId, mode });
    if (r.status === 201 && r.session) { myAccessChanged(r.session); onAccessState(r.session); toast(name + " requested — waiting for an answer", "success"); return; }
    if (r.code === "ALREADY_PENDING" && r.session) { myAccessChanged(r.session); toast("Your request is already waiting for an answer", "info"); return; }
    toast(r.message || "Could not send the request", "error");
  }

  async function waitForPeerConnection(timeout = 7000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const pc = peerConnection;
      if (pc && pc.connectionState === "connected") return pc;
      if (pc && ["failed", "closed"].includes(pc.connectionState)) break;
      await new Promise(r => setTimeout(r, 150));
    }
    return null;
  }

  async function acceptInChrome() {
    const s = CA.incoming;
    if (!s || s.state !== "pending" || CA.busy) return;
    if (RB.controlling || RD.controlling) return toast("You are controlling the other person's computer right now. End that first.", "warn");
    if (RD.hosting || RD.starting) return toast("Your desktop is being shared right now. End that first.", "warn");
    const hint = $("#accessExtHint");
    const say = msg => { if (hint) { hint.hidden = !msg; hint.textContent = msg || ""; } if (msg) toast(msg, "error"); };
    CA.busy = true; say(""); renderAccessCard();
    try {
      const r = await fetch(`${API_URL}/api/auth/handoff`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + (store.get("clouddesk-token") || "") }, body: JSON.stringify({ remember: authStore.remembered() }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok || !b.code) throw new Error(b.message || "Could not prepare the Chrome link. Try again.");
      const u = new URL(location.origin + "/meeting.html");
      u.search = new URLSearchParams({ room: roomCode || "", role: roomRole, name: store.get("clouddesk-room-name") || "", handoff: b.code, takeover: localParticipantId, accept: s.id }).toString();
      const o = await desk().openInChrome(u.href);
      if (!o || !o.ok) throw new Error((o && o.message) || "Google Chrome could not be opened.");
      toast("Google Chrome is opening this meeting. Confirm the request there.", "info");
      clearTimeout(CA.handoffTimer);
      CA.handoffTimer = setTimeout(() => {                // Chrome never took the meeting over
        if (movedAway || !CA.busy) return;
        CA.busy = false; renderAccessCard();
        say("Google Chrome did not open the meeting. Check that Chrome is installed and open, then press Accept in Chrome again (or Reject).");
      }, 45000);
    } catch (err) {
      CA.busy = false; renderAccessCard(); say(err.message);
    }
  }

  // The other direction of acceptInChrome: from Chrome into the CloudDesk desktop app (Desktop Access is confirmed
  // there). The app registers the clouddesk:// link when it is installed; a running app is reused (one instance).
  window.CloudDeskLaunchApp = window.CloudDeskLaunchApp || (url => { location.href = url; });
  async function acceptInApp() {
    const s = CA.incoming;
    if (!s || s.state !== "pending" || CA.busy) return;
    if (RB.controlling || RD.controlling) return toast("You are controlling the other person's computer right now. End that first.", "warn");
    if (RB.hosting || RB.starting) return toast("Your Chrome is being shared right now. End that first.", "warn");
    const hint = $("#accessExtHint");
    const say = (msg, html) => { if (hint) { hint.hidden = !msg; if (html) hint.innerHTML = html; else hint.textContent = msg || ""; } if (msg) toast(msg, "error"); };
    CA.busy = true; say(""); renderAccessCard();
    try {
      const r = await fetch(`${API_URL}/api/auth/handoff`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + (store.get("clouddesk-token") || "") }, body: JSON.stringify({ remember: authStore.remembered() }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok || !b.code) throw new Error(b.message || "Could not prepare the app link. Try again.");
      const u = new URL(location.origin + "/meeting.html");
      u.search = new URLSearchParams({ room: roomCode || "", role: roomRole, name: store.get("clouddesk-room-name") || "", handoff: b.code, takeover: localParticipantId, accept: s.id }).toString();
      window.CloudDeskLaunchApp("clouddesk://open?url=" + encodeURIComponent(u.href));
      clearTimeout(CA.handoffTimer);
      CA.handoffTimer = setTimeout(() => {                // the app never took the meeting over
        if (movedAway || !CA.busy) return;
        CA.busy = false; renderAccessCard();
        say("The CloudDesk app did not open the meeting. Install it from the Desktop App page (or open it once), then press Accept in the CloudDesk app again — or Reject.",
          'The CloudDesk app did not open the meeting. <a href="desktop-app.html" target="_blank" rel="noopener">Install the CloudDesk app</a> (or open it once), then press <b>Accept in the CloudDesk app</b> again — or Reject.');
      }, 40000);
    } catch (err) {
      CA.busy = false; renderAccessCard(); say(err.message);
    }
  }

  async function acceptAccess() {
    const s = CA.incoming;
    if (isDesktopSession(s)) return desk() ? acceptDesktop() : acceptInApp();
    if (desk()) return acceptInChrome();
    if (!s || s.state !== "pending" || CA.busy || RB.hosting || RB.starting) return;
    if (RD.hosting || RD.starting) return toast("Your desktop is being shared right now. End that first.", "warn");
    const hint = $("#accessExtHint");
    const say = msg => { if (hint) { hint.hidden = !msg; hint.textContent = msg || ""; } if (msg) toast(msg, "error"); };
    if (RB.controlling) return say("You are controlling the other person's Chrome right now. End that first, then press Accept.");
    if (location.protocol === "file:") return say("This page was opened from a file. Open CloudDesk through http://localhost:3000 instead.");
    const check = await refreshExtensionStatus(true);
    CA.ext = check;
    if (!check || !check.ready) { renderAccessCard(); return say((EXT_TEXT[check ? check.state : "not-installed"] || EXT_TEXT["not-installed"])[1]); }
    if (!(await waitForPeerConnection()) || !(await waitForRemoteControlChannel(5000))) return say("Meeting connection is not ready yet. Wait until the meeting says Connected, then press Accept again.");
    if (remotePeerId !== s.requesterPid) return say("The person who asked is no longer connected to you.");

    CA.busy = true; RB.starting = true; say("");
    renderAccessCard();
    // 1) the server records the approval and hands THIS page a signed grant + session token
    const d = await caApi("POST", `/${encodeURIComponent(s.id)}/decision`, { accept: true, extensionProof: ext().proofOf(check) });
    if (!d.ok || !d.grant || !d.token) {
      CA.busy = false; RB.starting = false; renderAccessCard();
      if (d.session) incomingChanged(d.session);
      return say(d.message || "The request could not be accepted.");
    }
    CA.hostSession = s.id;
    incomingChanged(d.session);
    // 2) the extension verifies the grant, asks the server to activate it, and starts on the shared window
    let started;
    try {
      started = await ext().call("startSession", { grant: d.grant, token: d.token, level: RBF.level, server: ext().apiBase() }, 40000);
    } catch (err) {
      CA.busy = false; RB.starting = false; CA.hostSession = null;
      caApi("POST", `/${encodeURIComponent(s.id)}/end`, { reason: "Chrome could not start: " + String(err.message || "").slice(0, 150) });
      if (/already active/i.test(err.message)) return say("Chrome Access is already running for another meeting in this Chrome profile. One Chrome profile can share one meeting at a time: open each meeting in its own Chrome profile (see README, \"Several meetings on one laptop\").");
      return say("Could not start Chrome Access: " + err.message);
    }
    CA.busy = false;
    RBX.sessionId = started.sessionId;
    RBX.tabId = started.tabId;
    RBX.tabTitle = started.tabTitle || "";
    RBX.live = false; RBX.extState = started.state || "starting"; RBX.lastInSeq = 0; RBX.paused = false;
    RB.grantedPeer = s.requesterPid; RB.requesterName = s.requesterName || "Participant"; RB.suspended = false;
    RB.hosting = true; RB.starting = false;
    arStart(s.id, "chrome");                                 // 2.2.1: record the session for its activity report
    resetHostNet();
    lookupIps().then(s => { NETH.ip = s.list[0] || null; if (RB.hosting) { renderHostBar(); hostNetSend(); } });
    resetFrameFlow();
    showHostView(true);
    startRbHeartbeat();
    startFrameAdaptation();
    const bar = $("#rbHostBar");
    if (bar) bar.hidden = false;
    renderHostBar();
    rbSend({ t: "state", s: "connecting" });
    hostNetSend();
    ext().call("refresh", { sessionId: RBX.sessionId }, 3000).then(r => sendTabs(r)).catch(() => {});
    toast(`${RB.requesterName} now controls the tabs of this Chrome window. To let them hear the tab, press "Share tab sound".`, "success");
  }

  async function rejectAccess() {
    const s = CA.incoming;
    if (!s || s.state !== "pending") return;
    const r = await caApi("POST", `/${encodeURIComponent(s.id)}/decision`, { accept: false });
    if (r.session) incomingChanged(r.session);
    toast(r.ok ? "Request rejected" : (r.message || "Could not answer the request"), r.ok ? "warn" : "error");
  }

  // Owner: revoke. The server is told first (it is the authority), then the local extension stops at once.
  async function revokeAccess(reason) {
    const id = CA.hostSession;
    await endHosting(false, reason || "Access revoked", "revoked");
    if (id) await caApi("POST", `/${encodeURIComponent(id)}/end`, { reason: reason || "Access revoked by the owner" });
    toast("Chrome Access revoked", "warn");
  }

  // Owner: the SOUND of the shared tab. Chrome Access streams pictures only (Chrome extensions cannot capture a
  // tab's audio without an extra click on the extension icon), so the owner shares the sound with Chrome's own tab
  // picker: choose the tab, keep "Also share tab audio" on. Only the audio is kept (the picture comes from Chrome
  // Access) and it is mixed into the existing microphone sender. The owner keeps hearing the tab locally.
  async function toggleTabSound() {
    if (tabAudioStream) { stopTabSound(); toast("Tab sound stopped"); return; }
    if (!RB.hosting) return;
    if (!navigator.mediaDevices?.getDisplayMedia) { toast("This browser cannot share tab sound", "error"); return; }
    let s;
    try {
      s = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 1, width: 320 }, audio: { suppressLocalAudioPlayback: false },
        preferCurrentTab: false, selfBrowserSurface: "exclude", surfaceSwitching: "include", systemAudio: "exclude", monitorTypeSurfaces: "exclude"
      });
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "Tab sound was not shared (the picker was cancelled)." : "Tab sound could not be shared: " + (err.message || err.name), "warn");
      return;
    }
    s.getVideoTracks().forEach(t => t.stop());               // the picture already comes from Chrome Access
    const a = s.getAudioTracks()[0];
    if (!a) { toast("No sound was shared. Press Share tab sound again, choose the Chrome TAB (not a window or screen) and keep \"Also share tab audio\" on.", "warn"); return; }
    if (!RB.hosting) { a.stop(); return; }
    tabAudioStream = new MediaStream([a]);
    a.onended = () => { if (tabAudioStream && tabAudioStream.getAudioTracks()[0] === a) { stopTabSound(); toast("Tab sound stopped"); } };   // Chrome's own "Stop sharing"
    await syncAudioSender();
    renderHostBar();
    rbSend({ t: "sound", on: true });
    toast("Tab sound is shared. To switch tabs, use \"Share this tab instead\" in Chrome's sharing bar.", "success");
  }
  function stopTabSound() {
    if (!tabAudioStream) return;
    tabAudioStream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    tabAudioStream = null;
    syncAudioSender();
    renderHostBar();
    rbSend({ t: "sound", on: false });
  }
  // Controller side: shows whether the owner shares the tab's sound.
  function setControllerSound(on) {
    const el = $("#rbSoundState");
    if (el) el.textContent = on ? "🔊 Tab sound: on" : "🔇 Tab sound: off — the owner can press \"Share tab sound\"";
    if (el) el.dataset.on = on ? "1" : "0";
  }

  // Owner: take back control (remote input paused, picture keeps flowing) / give it back.
  async function setHostPaused(paused) {
    if (!RB.hosting || !RBX.sessionId) return;
    try { await ext().call("pause", { sessionId: RBX.sessionId, paused }, 4000); } catch (err) { toast(err.message, "error"); }
  }
  function onHostPaused(paused) {
    if (!!paused !== !!RBX.paused) arEvent(paused ? "pause" : "resume");
    RBX.paused = paused;
    if (paused) rbQueue = [];
    renderHostBar();
    rbSend({ t: "paused", on: paused });
    hostNetSend();
  }

  // kind: "revoked" (ended on purpose) or "failed" (the connection could not be kept)
  async function endHosting(notifyServer, reason, kind = "revoked") {
    if (!RB.hosting && !RB.starting) return;
    arStop(reason);
    const id = CA.hostSession;
    RB.hosting = false; RB.starting = false; RB.grantedPeer = ""; RB.suspended = false;
    CA.hostSession = null;
    clearTimeout(RBX.suspendTimer); RBX.suspendTimer = null;
    stopRbHeartbeat();
    clearInterval(RBF.adaptTimer); RBF.adaptTimer = null;
    rbQueue = [];
    resetFrameFlow();
    const sid = RBX.sessionId;
    RBX.sessionId = ""; RBX.tabId = null; RBX.live = false; RBX.extState = ""; RBX.paused = false;
    resetHostNet();
    if ($("#rbHostNet")) $("#rbHostNet").hidden = true;
    stopTabSound();
    if (sid && ext()) ext().call("stop", { sessionId: sid, reason: reason || "Chrome Access ended.", kind: notifyServer ? "revoked" : "server" }, 4000).catch(() => {});
    if ($("#rbHostBar")) $("#rbHostBar").hidden = true;
    showHostView(false);
    rbSend({ t: "state", s: kind === "failed" ? "failed" : "revoked", text: String(reason || "").slice(0, 200) });
    if (notifyServer && id) await caApi("POST", `/${encodeURIComponent(id)}/end`, { reason: String(reason || "").slice(0, 200) });
  }

  // The meeting connection dropped for a moment: keep the session for a short time and continue on the next
  // connection to the same participant. (The server ends it if they really left.)
  function suspendHosting() {
    if (!RB.hosting || RB.suspended) return;
    RB.suspended = true;
    rbQueue = [];
    resetFrameFlow();
    renderHostBar();
    clearTimeout(RBX.suspendTimer);
    RBX.suspendTimer = setTimeout(() => { if (RB.hosting && RB.suspended) endHosting(true, "The participant's connection was lost.", "failed"); }, 25000);
  }
  function resumeHosting() {
    if (!RB.hosting) return;
    RB.suspended = false;
    clearTimeout(RBX.suspendTimer); RBX.suspendTimer = null;
    resetFrameFlow();
    renderHostBar();
    rbSend({ t: "state", s: hostStreamState() });
    rbSend({ t: "paused", on: !!RBX.paused });
    rbSend({ t: "sound", on: !!tabAudioStream });
    hostNetSend();
    ext().call("refresh", { sessionId: RBX.sessionId }, 5000).then(r => sendTabs(r)).catch(() => {});
  }
  function sendTabs(r) {
    if (!r) return;
    arTabs(r);
    if (typeof r.title === "string") RBX.tabTitle = r.title;
    rbSend({ t: "tabs", tabs: r.tabs, activeId: r.activeId });
    renderHostBar();
  }

  /* --- controller side: the participant sees the chosen tab and sends input back --- */
  function setRbFullWindow(on) {
    const card = $("#remoteBrowserCard");
    if (!card) return;
    card.classList.toggle("fullscreen", on);
    document.body.classList.toggle("rb-full", on);
    const b = $('[data-action="rb-fullscreen"]');
    if (b) b.textContent = on ? "⤡ Exit full window" : "⤢ Full window";
  }

  // Participant states: waiting (request sent) -> connecting -> ready <-> reconnecting -> failed / revoked
  function renderRequestStatus(text, kind) {
    const el = $("#rbRequestStatus");
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || "";
    el.dataset.state = kind || "";
  }
  function setParticipantState(st, detail) {
    RB.pState = st;
    const card = $("#remoteBrowserCard");
    if (card) card.dataset.state = st;
    const sub = $("#remoteBrowserControllerText");
    const who = escapeHtml(RB.peerName || "Participant");
    const d = detail ? " — " + escapeHtml(String(detail).slice(0, 200)) : "";
    const map = {
      connecting: `<span class="pill">Connecting…</span> <b>Connecting to the Chrome window</b> of <b>${who}</b>`,
      ready: `<span class="pill live" style="margin-right:6px">LIVE</span><b>Connected</b> — you control the Chrome window of <b>${who}</b>`,
      paused: `<span class="pill scheduled">Paused</span> <b>${who} took back control</b> — view only until they give it back`,
      idle: `<span class="pill scheduled">No tab</span> <b>Pick a tab</b> above or open a new one${d}`,
      reconnecting: `<span class="pill scheduled">Reconnecting…</span> <b>Connection interrupted</b>, trying again${d}`,
      failed: `<span class="pill ended">Failed</span> <b>Connection failed</b>${d}`,
      revoked: `<span class="pill ended">Ended</span> <b>Access revoked</b> by <b>${who}</b>${d}`
    };
    if (sub) sub.innerHTML = map[st] || "";
    const overlay = $("#rbWaiting");
    if (overlay) {
      const txt = {
        connecting: "Connecting to the Chrome window…",
        idle: "No tab of the shared window is selected." + (detail ? " " + String(detail).slice(0, 200) : "") + " Pick a tab above or press ＋.",
        reconnecting: "Reconnecting… Control is paused until the picture is live again.",
        failed: "Connection failed." + (detail ? " " + String(detail).slice(0, 200) : ""),
        revoked: "Access revoked." + (detail ? " " + String(detail).slice(0, 200) : "")
      }[st];
      overlay.hidden = !txt;
      if (txt) overlay.textContent = txt;
    }
    setRbControlsEnabled(st === "ready", st === "idle");
  }
  // idle = no controlled tab: only the tab strip (pick / new tab) and the address bar (opens a new tab) work.
  function setRbControlsEnabled(on, idle = false) {
    $$("#remoteBrowserCard .rb-nav button").forEach(el => { el.disabled = !on; });
    $$("#rbUrl, #rbUrlForm button").forEach(el => { el.disabled = !(on || idle); });
    const tabs = $("#rbTabs"); if (tabs) tabs.classList.toggle("rb-locked", !(on || idle));
    const c = $("#rbScreen"); if (c) c.classList.toggle("rb-locked", !on);
  }
  function onHostState(s, text) {
    if (!RB.controlling) return;
    RB.hostState = s;
    if (s === "revoked" || s === "failed") { endControlling(false, s, text); return; }
    if (RB.paused) return;
    if (s === "idle") { RB.frameReady = false; setParticipantState("idle", text); }
    else if (s === "reconnecting" && RB.pState !== "reconnecting") setParticipantState("reconnecting", text || "the owner's Chrome is reconnecting to the tab");
    else if (s === "live" && (RB.pState === "reconnecting" || RB.pState === "idle") && RB.frameReady) setParticipantState("ready");
  }
  function setControllerPaused(on) {
    if (!RB.controlling || RB.paused === on) return;
    RB.paused = on;
    if (on) { setParticipantState("paused"); toast(`${RB.peerName || "The owner"} took back control (view only)`, "warn"); }
    else { setParticipantState(RB.frameReady ? "ready" : "connecting"); toast("Control given back to you", "success"); }
  }
  // Participant-side watchdog: notices a silent host (network trouble) and gives up after a bounded time.
  function startControllerWatch() {
    clearInterval(RB.watchTimer);
    RB.watchTimer = setInterval(() => {
      if (!RB.controlling) { clearInterval(RB.watchTimer); return; }
      const quiet = Date.now() - (RB.lastHostMsg || 0);
      if (quiet > 45000) { endControlling(false, "failed", "The connection to the host was lost."); toast("Browser access ended: the connection to the host was lost", "error"); }
      else if (quiet > 7000 && RB.pState !== "reconnecting") setParticipantState("reconnecting", "no answer from the host for a few seconds");
      else if (quiet > 15000 && RB.channel?.readyState === "open") rbSend({ t: "resume" });
    }, 1000);
  }

  function openRemoteBrowserWorkspace() {
    const card = $("#remoteBrowserCard");
    if (!card) return;
    clearTimeout(RB.closeTimer);
    RB.controlling = true;
    RB.paused = false;
    setControllerSound(false);
    RB.frameReady = false;
    RB.inSeq = 0;
    RB.hostState = "connecting";
    RB.lastHostMsg = Date.now();
    resetNet();
    renderNet();
    card.hidden = false;
    setParticipantState("connecting");
    setRbFullWindow(true);
    RBF.rx = null;
    const c = $("#rbScreen");
    if (c) { const g = c.getContext("2d"); g.fillStyle = "#111"; g.fillRect(0, 0, c.width, c.height); c.focus(); }
    startControllerWatch();
    // ask for a picture right away (and again shortly after, in case the channel was still opening)
    rbCmd({ op: "refresh" });
    setTimeout(() => { if (RB.controlling && !RB.frameReady) rbCmd({ op: "refresh" }); }, 1200);
  }

  /* --- controller: address bar and back / forward / reload, sent to the host's chosen tab --- */
  const rbCmd = cmd => rbSend({ t: "cmd", cmd });
  const rbReady = () => RB.controlling && RB.pState === "ready";
  const rbIdle = () => RB.controlling && RB.pState === "idle";
  function initRbToolbar() {
    $("#rbUrlForm")?.addEventListener("submit", e => {
      e.preventDefault();
      if (!rbReady() && !rbIdle()) return;
      const q = $("#rbUrl")?.value.trim();
      if (q) { rbCmd(rbIdle() ? { op: "newTab", q } : { op: "go", q }); $("#rbScreen")?.focus(); }
    });
  }

  function renderRbTabs(tabs, activeId) {
    const bar = $("#rbTabs");
    if (!bar || !Array.isArray(tabs)) return;
    bar.innerHTML = tabs.slice(0, 30).map(t => `<div class="rb-tab${t.id === activeId ? " active" : ""}${t.restricted ? " restricted" : ""}" data-rb-tab="${Number(t.id)}"${t.restricted ? ' title="Chrome does not allow this page to be controlled"' : ""}><span class="rb-tab-title">${t.restricted ? "🔒 " : ""}${escapeHtml(String(t.title || "New tab"))}</span>${tabs.length > 1 && !t.restricted ? `<button class="rb-tab-x" data-rb-close="${Number(t.id)}" title="Close tab">×</button>` : ""}</div>`).join("") + '<button class="rb-tab-new" data-rb-new title="New tab">＋</button>';
    const active = tabs.find(t => t.id === activeId);
    const input = $("#rbUrl");
    if (input && active && document.activeElement !== input) input.value = active.url && active.url !== "about:blank" ? active.url : "";
  }
  document.addEventListener("click", e => {
    if (!e.target.closest("#rbTabs")) return;
    if (!rbReady() && !rbIdle()) return;
    const close = e.target.closest("[data-rb-close]");
    if (close) { rbCmd({ op: "closeTab", tabId: Number(close.dataset.rbClose) }); return; }
    if (e.target.closest("[data-rb-new]")) { rbCmd({ op: "newTab" }); $("#rbUrl")?.focus(); return; }
    const tab = e.target.closest("[data-rb-tab]");
    if (tab && tab.classList.contains("restricted")) { toast("Chrome does not allow this page (Chrome settings, New Tab, Web Store, extensions) to be controlled", "warn"); return; }
    if (tab) rbCmd({ op: "switchTab", tabId: Number(tab.dataset.rbTab) });
  });

  // finalState: "" closes at once; "revoked" / "failed" shows that state for a moment, then closes
  function endControlling(notifyPeer, finalState = "", detail = "") {
    if (notifyPeer && RB.controlling) {
      rbSend({ t: "in", ev: { k: "release" }, q: ++RB.inSeq });
      if (CA.mine && ["approved", "active"].includes(CA.mine.state)) {
        caApi("POST", `/${encodeURIComponent(CA.mine.id)}/end`, { reason: "Ended by " + (state.user || "the person in control") }).then(r => { if (r.session) myAccessChanged(r.session); });
      }
    }
    const wasControlling = RB.controlling;
    RB.controlling = false;
    RB.frameReady = false;
    if (wasControlling && (NET.mode === "participant" || NET.want === "participant")) relayOff();
    resetNet();
    renderNet();
    clearInterval(RB.watchTimer); RB.watchTimer = null;
    RBF.rx = null; RBF.rxNext = null;
    if ($("#rbTabs")) $("#rbTabs").innerHTML = "";
    const close = () => {
      setRbFullWindow(false);
      const card = $("#remoteBrowserCard");
      if (card) card.hidden = true;
    };
    clearTimeout(RB.closeTimer);
    if (finalState && wasControlling) {
      setParticipantState(finalState, detail);
      RB.closeTimer = setTimeout(close, 2500);
    } else close();
  }

  // peer connection went away. hard = the other person left for good; otherwise give the connection a chance.
  function rbTeardown(hard) {
    RB.channel = null;
    if (hard) {
      if (RB.hosting || RB.starting) endHosting(false);
      if (RB.controlling) endControlling(false, "failed", "The other participant left the meeting.");
      return;
    }
    if (RB.starting && !RB.hosting) endHosting(false);
    if (RB.hosting) suspendHosting();
    if (RB.controlling) setParticipantState("reconnecting", "the meeting connection is being restored");
  }

  // mouse / wheel / keyboard on the remote screen -> host
  function initRbInput() {
    const v = $("#rbScreen");
    if (!v) return;

    // position inside the real picture (ignores letterbox bars)
    const pos = e => {
      const r = v.getBoundingClientRect();
      const vw = v.width || r.width, vh = v.height || r.height;
      const scale = Math.min(r.width / vw, r.height / vh);
      const cw = vw * scale, ch = vh * scale;
      const x = (e.clientX - (r.left + (r.width - cw) / 2)) / cw;
      const y = (e.clientY - (r.top + (r.height - ch) / 2)) / ch;
      return { x: Math.min(Math.max(x, 0), 1), y: Math.min(Math.max(y, 0), 1) };
    };
    const btn = e => ["left", "middle", "right"][e.button] || "none";
    const mods = e => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    const sendIn = ev => { if (rbReady()) rbSend({ t: "in", ev, q: ++RB.inSeq }); };   // input waits until the session is ready
    const isPaste = e => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v";

    // Mouse moves: at most one every 16 ms, but the LAST position is always sent (hover menus land correctly).
    let lastMove = 0, moveTimer = null, pendingMove = null;
    const flushMove = () => { moveTimer = null; if (pendingMove) { lastMove = performance.now(); sendIn(pendingMove); pendingMove = null; } };
    // Wheel: deltas inside 16 ms are added up into one event (smooth, far fewer messages).
    let wheel = null, wheelTimer = null;
    const flushWheel = () => { wheelTimer = null; if (wheel) { sendIn(wheel); wheel = null; } };

    v.addEventListener("mousemove", e => {
      pendingMove = { k: "mouse", type: "move", ...pos(e), mods: mods(e) };
      const wait = 16 - (performance.now() - lastMove);
      if (wait <= 0) flushMove();
      else if (!moveTimer) moveTimer = setTimeout(flushMove, wait);
    });
    v.addEventListener("mousedown", e => {
      e.preventDefault(); v.focus();
      clearTimeout(moveTimer); flushMove();                    // the pointer must be where the click is
      sendIn({ k: "mouse", type: "down", ...pos(e), button: btn(e), mods: mods(e) });
    });
    v.addEventListener("mouseup", e => { e.preventDefault(); clearTimeout(moveTimer); flushMove(); sendIn({ k: "mouse", type: "up", ...pos(e), button: btn(e), mods: mods(e) }); });
    v.addEventListener("wheel", e => {
      e.preventDefault();
      const f = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      if (wheel) { wheel.dx += e.deltaX * f; wheel.dy += e.deltaY * f; Object.assign(wheel, pos(e)); }
      else wheel = { k: "mouse", type: "wheel", ...pos(e), dx: e.deltaX * f, dy: e.deltaY * f, mods: mods(e) };
      if (!wheelTimer) wheelTimer = setTimeout(flushWheel, 16);
    }, { passive: false });
    v.addEventListener("contextmenu", e => e.preventDefault());
    v.addEventListener("keydown", e => {
      if (isPaste(e)) return;                                // "paste" event below sends the text
      if (e.isComposing || e.key === "Process") return;      // IME composition: the result arrives as text below
      e.preventDefault();
      sendIn({ k: "key", type: "down", keyCode: e.keyCode, code: e.code, key: e.key, mods: mods(e), repeat: e.repeat });
    });
    v.addEventListener("keyup", e => {
      if (isPaste(e)) return;
      if (e.isComposing || e.key === "Process") return;
      e.preventDefault();
      sendIn({ k: "key", type: "up", keyCode: e.keyCode, code: e.code, key: e.key, mods: mods(e) });
    });
    v.addEventListener("paste", e => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text");
      if (text) sendIn({ k: "text", text: text.slice(0, 2000) });
    });
    v.addEventListener("blur", () => sendIn({ k: "release" }));   // never leave Ctrl/Shift stuck on the host
  }

  let polling = false;
  let rtcFailWarned = false;
  let meetingEndedByHost = false;

  // Kya room me pehle se MAX_PARTICIPANTS log hain?
  // Stale/disconnected entry ko full nahi maante — warna host reconnect nahi kar sakta
  function isRoomFull(newcomerId) {
    const others = [...participantRoster.keys()].filter(id => id !== newcomerId);
    if (others.length < MAX_PARTICIPANTS - 1) return false;
    const s = peerConnection?.connectionState;
    if (peerConnection && ["failed", "closed", "disconnected"].includes(s)) {
      others.forEach(id => participantRoster.delete(id)); // purana banda chala gaya, jagah khali
      renderParticipants();
      return false;
    }
    return true;
  }

  // 2.3.0: the Super Admin ended this meeting, removed this participant, or keeps them out (server decision; the
  // host cannot override it). Leave cleanly: Chrome / Desktop Access ends, camera + microphone stop, back to the dashboard.
  let adminRemoved = false;
  // 2.6.0: also used when the SERVER ends a CloudDesk Basic meeting at its time limit (opts.plan): the same clean exit,
  // with plan wording and the "Unlock with CloudDesk Premium" dialog instead of an immediate jump to the dashboard.
  async function leaveByAdmin(message, opts = {}) {
    if (adminRemoved) return;
    adminRemoved = true;
    rejectedFull = true;                                       // no further signals are handled
    meetingEndedByHost = true;
    if (signalTimer) clearInterval(signalTimer);
    const why = opts.plan ? "The meeting reached its time limit" : "An administrator ended the session";
    try { if (RB.hosting || RB.starting) await revokeAccess(why); } catch {}
    try { if (RD.hosting || RD.starting) await endDesktopHosting(true, why); } catch {}
    try { if (RB.controlling) endControlling(true); } catch {}
    try { if (RD.controlling) endDesktopControlling(true); } catch {}
    participantRoster.clear();
    closePeer(true);
    const remote = $("#remoteVideo");
    if (remote) remote.srcObject = null;
    setStatus($("#meetStatus"), "ended", opts.plan ? "Ended: time limit" : "Ended by an administrator");
    toast(message || (opts.plan ? "This meeting reached the time limit of CloudDesk Basic." : "An administrator ended this meeting."), opts.plan ? "warn" : "error");
    try { await endMeetingSession(); } catch {}
    api.leaveMeeting();
    if (opts.plan) {
      planBanner(message || "This meeting reached the 60-minute limit of CloudDesk Basic and has ended.", true);
      const fallback = setTimeout(() => go("dashboard.html"), 60000);
      if (window.CloudDeskPremium) {
        window.CloudDeskPremium.showUpgrade({
          text: "This meeting reached the 60-minute limit of CloudDesk Basic. Upgrade for just $1/month to unlock extended sessions and advanced network controls.",
          onLater: () => { clearTimeout(fallback); go("dashboard.html"); },
        });
      }
      return;
    }
    setTimeout(() => go("dashboard.html"), 3500);
  }
  const ADMIN_REFUSALS = new Set(["ENDED_BY_ADMIN", "REMOVED_BY_ADMIN", "MEETING_LOCKED"]);
  const PLAN_REFUSAL = "PLAN_LIMIT_REACHED";

  // 2.6.0: CloudDesk Basic meeting time (60 minutes). The SERVER counts the meeting's time (it is not reset by a reload
  // or reconnect) and ends the meeting; the page shows:
  //   - once when the meeting starts: "This meeting has a 60-minute limit…" (hides itself after a few seconds)
  //   - at 58 and 59 minutes: a compact warning at the top (sent by the server; after a reload it is rebuilt from the
  //     server's counted time, not from a timer in this page)
  const INTRO_MS = 7000;
  let planBannerTimer = null;
  function planBanner(text, kind) {
    let bar = $("#planBanner");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "planBanner";
      bar.className = "plan-banner";
      bar.setAttribute("role", "status");
      bar.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-clock"/></svg><span data-plan-text></span><a class="plan-banner-link" href="subscription.html">Upgrade to Premium</a>';
      const grid = $(".meet-grid");
      if (!grid) return;
      grid.parentNode.insertBefore(bar, grid);
    }
    clearTimeout(planBannerTimer);
    bar.hidden = false;
    bar.querySelector("[data-plan-text]").textContent = text;
    bar.classList.toggle("warn", kind === "warn");
    bar.classList.toggle("is-intro", kind === "intro");
    if (kind === "intro") planBannerTimer = setTimeout(() => { if (bar.classList.contains("is-intro")) bar.hidden = true; }, INTRO_MS);
  }
  const endsIn = secondsLeft => `Your meeting will end in ${secondsLeft <= 60 ? "1 minute" : "2 minutes"}.`;
  async function loadMeetingPlan() {
    if (!roomCode) return;
    // "My IP" buttons carry a Premium chip for Basic accounts (display only: the owner's page checks with the server)
    window.CloudDeskPremium?.me().then(me => {
      if (!me || me.plan === "premium") return;
      $$('[data-action="rb-net"][data-mode="participant"],[data-action="rd-net"][data-mode="participant"]').forEach(b => {
        if (!b.querySelector(".premium-chip")) { b.append(" ", window.CloudDeskPremium.chip()); b.title = "CloudDesk Premium: " + b.title; }
      });
    });
    try {
      // the meeting's counted time from the server (a few tries: a busy moment must not lose the notice)
      let p = null;
      for (let i = 0; i < 4 && !p; i++) {
        if (i) await new Promise(res => setTimeout(res, 1500));
        try {
          const r = await fetch(`${API_URL}/api/subscription/meeting/${encodeURIComponent(roomCode)}`, { headers: { Authorization: "Bearer " + (authStore.get("clouddesk-token") || "") }, cache: "no-store" });
          if (r.ok) p = await r.json();
          else if (r.status === 401 || r.status === 404) return;
        } catch { /* try again */ }
      }
      if (!p || !p.limitSeconds || p.ended) return;          // Premium host: no CloudDesk time limit
      const left = Math.max(0, p.limitSeconds - (p.usedSeconds || 0));
      if (left <= 120) { planBanner(endsIn(left), "warn"); return; }   // reload / reconnect in the last 2 minutes
      const key = "clouddesk-plan-intro-" + roomCode;          // once per meeting (display state only, no rule)
      let shown = false;
      try { shown = sessionStorage.getItem(key) === "1"; sessionStorage.setItem(key, "1"); } catch {}
      if (!shown) planBanner(`This meeting has a ${Math.round(p.limitSeconds / 60)}-minute limit. You'll be warned before it ends.`, "intro");
    } catch { /* the banner is only information: the server enforces the limit */ }
  }
  function onPlanNotice(data) {
    if (!data || data.kind !== "meeting-limit") return;
    planBanner(data.message || endsIn(data.secondsLeft || 60), "warn");
  }

  async function leaveBecauseFull() {
    if (rejectedFull) return;
    rejectedFull = true;
    if (signalTimer) clearInterval(signalTimer);
    participantRoster.clear();
    closePeer(true);
    const remote = $("#remoteVideo");
    if (remote) remote.srcObject = null;
    setStatus($("#meetStatus"), "error", "Meeting full");
    toast("Meeting full hai. Is meeting me sirf 2 log ho sakte hain.", "error");
    try { await endMeetingSession(); } catch {}
    api.leaveMeeting();
    setTimeout(() => go("dashboard.html"), 2000);
  }

  /* ---------- ACTIVITY REPORT (2.2.1): one PDF per Chrome Access / Desktop Access session, for both people ----------
     Recorded on the OWNER's page (the computer that is controlled), from what actually reaches that computer: pages
     and tabs, clicks, typed / pasted text, key shortcuts, scrolling, pauses, and screenshots of the shared tab or
     screen. It is uploaded during the session (/api/reports); when access ends the server builds the PDF and both
     participants get it on the meeting page (side card + chat), at End Call, and on the dashboard. No live view. */
  const AR = { sid: "", mode: "", ev: [], typing: null, scroll: null, tabs: new Map(), active: null, lastFrame: "", firstFrame: false,
               shotTimer: null, shotReason: "", lastShotAt: 0, shots: 0, busy: false, flushTimer: null, tickTimer: null, activity: false,
               video: null, mods: { shift: false, ctrl: false, alt: false, meta: false, caps: false }, lastClick: null, upq: [], uploading: false };
  const AR_MAX_SHOTS = 140;
  const arAuth = () => ({ Authorization: "Bearer " + (store.get("clouddesk-token") || "") });
  function arWhere() {
    if (AR.mode !== "chrome") return "";
    const t = AR.tabs.get(AR.active);
    return t ? String(t.title || t.url || "").slice(0, 200) : String(RBX.tabTitle || "").slice(0, 200);
  }
  function arEvent(k, data = {}) {
    if (!AR.sid) return;
    AR.ev.push({ t: Date.now(), k, ...data });
    if (k !== "shot") AR.activity = true;
  }
  function arFlushTyping() {
    const ty = AR.typing; AR.typing = null;
    if (ty && ty.text) arEvent("type", { text: ty.text.slice(0, 2000), where: ty.where, enter: !!ty.enter });
  }
  function arTypeChar(ch) {
    const where = arWhere();
    if (AR.typing && AR.typing.where !== where) arFlushTyping();
    if (!AR.typing) AR.typing = { text: "", where };
    AR.typing.text += ch;
    clearTimeout(AR.typing.timer);
    AR.typing.timer = setTimeout(arFlushTyping, 5000);       // a pause in typing closes the entry
  }
  function arBackspace() { if (AR.typing && AR.typing.text) AR.typing.text = AR.typing.text.slice(0, -1); }
  function arEnter() {
    if (AR.typing && AR.typing.text) { AR.typing.enter = true; arFlushTyping(); }
    else arEvent("key", { combo: "Enter", where: arWhere() });
    arShot("After pressing Enter", 1500);
  }
  function arScroll(dx, dy) {
    const where = arWhere(), dir = Math.abs(dx) > Math.abs(dy) ? "side" : dy < 0 ? "up" : "down";
    if (AR.scroll && (AR.scroll.dir !== dir || AR.scroll.where !== where)) arFlushScroll();
    if (!AR.scroll) AR.scroll = { n: 0, dir, where, t: Date.now() };
    AR.scroll.n++;
    clearTimeout(AR.scroll.timer);
    AR.scroll.timer = setTimeout(arFlushScroll, 1500);
  }
  function arFlushScroll() {
    const s = AR.scroll; AR.scroll = null;
    if (s && AR.sid) { clearTimeout(s.timer); AR.ev.push({ t: s.t, k: "scroll", n: s.n, dir: s.dir, where: s.where }); AR.activity = true; }
  }
  function arClick(x, y, button) {
    arFlushTyping(); arFlushScroll();
    const now = Date.now(), last = AR.lastClick;
    if (last && now - last.t < 450 && Math.abs(last.x - x) < 0.02 && Math.abs(last.y - y) < 0.02 && last.e) { last.e.dbl = true; last.t = now; return; }
    arEvent("click", { x, y, button, where: arWhere() });
    AR.lastClick = { t: now, x, y, e: AR.ev[AR.ev.length - 1] };
    arShot("After a click", 1100);
  }
  function arCombo(combo, shotAfter) {
    arFlushTyping();
    arEvent("key", { combo, where: arWhere() });
    if (shotAfter) arShot("After " + combo, 1300);
  }

  // ---- Chrome Access (owner's page): input from the person in control, tab list, navigation, frames
  function arChromeInput(ev) {
    if (!AR.sid || AR.mode !== "chrome" || !ev) return;
    if (ev.k === "mouse") {
      if (ev.type === "down") arClick(Number(ev.x) || 0, Number(ev.y) || 0, ev.button || "left");
      else if (ev.type === "wheel") arScroll(Number(ev.dx) || 0, Number(ev.dy) || 0);
    } else if (ev.k === "text" && ev.text) {
      arFlushTyping();
      arEvent("paste", { text: String(ev.text).slice(0, 2000), where: arWhere() });
    } else if (ev.k === "key" && ev.type === "down") {
      const key = String(ev.key || ""), mods = Number(ev.mods) || 0;
      if (mods & 6) {                                        // Ctrl / Cmd shortcuts
        if (!["Control", "Meta", "Shift", "Alt"].includes(key)) arCombo(`${mods & 4 ? "Cmd" : "Ctrl"}+${mods & 8 ? "Shift+" : ""}${mods & 1 ? "Alt+" : ""}${key.length === 1 ? key.toUpperCase() : key}`, false);
      } else if (key.length === 1) arTypeChar(key);
      else if (key === "Backspace") arBackspace();
      else if (key === "Enter") arEnter();
      else if (key === "Tab") arFlushTyping();
      else if (key === "Escape" || key === "Delete" || /^F\d+$/.test(key)) arCombo(key, false);
    }
  }
  function arNav(cmd) {
    if (!AR.sid || AR.mode !== "chrome" || !cmd) return;
    arFlushTyping();
    if (cmd.op === "refresh" || cmd.op === "switchTab") return;   // shown by the tab list itself
    arEvent("nav", { op: cmd.op, q: cmd.q ? String(cmd.q).slice(0, 600) : "", where: arWhere() });
  }
  function arTabs(r) {
    if (!AR.sid || AR.mode !== "chrome" || !r || !Array.isArray(r.tabs)) return;
    const seen = new Set();
    let changed = false;
    for (const t of r.tabs) {
      const id = Number(t.id); seen.add(id);
      const url = String(t.url || ""), title = String(t.title || "");
      const old = AR.tabs.get(id);
      if (!old) {
        AR.tabs.set(id, { url, title });
        if (AR.started) { arEvent("tabopen", { tabId: id, url, title }); changed = true; }
        else if (id === Number(r.activeId) && url && url !== "about:blank") arEvent("page", { tabId: id, url, title });   // the page shared at the start
      } else {
        if (url && url !== old.url) { arFlushTyping(); arEvent("page", { tabId: id, url, title }); changed = true; }
        else if (title && title !== old.title && old.url === url) {   // the title arrived after the page loaded
          for (let i = AR.ev.length - 1; i >= 0 && i > AR.ev.length - 30; i--) { const e = AR.ev[i]; if ((e.k === "page" || e.k === "tabopen") && e.tabId === id && e.url === url) { e.title = title; break; } }
        }
        old.url = url || old.url; old.title = title || old.title;
      }
    }
    for (const [id, t] of AR.tabs) if (!seen.has(id)) { arEvent("tabclose", { tabId: id, url: t.url, title: t.title }); AR.tabs.delete(id); }
    const act = Number(r.activeId);
    if (Number.isFinite(act) && act !== AR.active) {
      if (AR.active != null && AR.tabs.has(act)) { const t = AR.tabs.get(act); arEvent("tabswitch", { tabId: act, url: t.url, title: t.title }); changed = true; }
      AR.active = act;
    }
    AR.started = true;
    if (changed) arShot("Page opened", 1800, true);
  }
  function arFrame(b64) {
    if (!AR.sid || AR.mode !== "chrome" || !b64) return;
    AR.lastFrame = b64;
    if (!AR.firstFrame) { AR.firstFrame = true; arShot("Session started", 600, true); }
  }

  // ---- Desktop Access (owner's app): the input messages the app applies
  const AR_KEYS = { Space: [" ", " "], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"], BracketRight: ["]", "}"], Backslash: ["\\", "|"], Semicolon: [";", ":"], Quote: ["'", "\""], Comma: [",", "<"], Period: [".", ">"], Slash: ["/", "?"], Backquote: ["`", "~"],
    Digit1: ["1", "!"], Digit2: ["2", "@"], Digit3: ["3", "#"], Digit4: ["4", "$"], Digit5: ["5", "%"], Digit6: ["6", "^"], Digit7: ["7", "&"], Digit8: ["8", "*"], Digit9: ["9", "("], Digit0: ["0", ")"],
    NumpadDivide: ["/", "/"], NumpadMultiply: ["*", "*"], NumpadSubtract: ["-", "-"], NumpadAdd: ["+", "+"], NumpadDecimal: [".", "."] };
  const AR_MOD = { ShiftLeft: "shift", ShiftRight: "shift", ControlLeft: "ctrl", ControlRight: "ctrl", AltLeft: "alt", AltRight: "alt", MetaLeft: "meta", MetaRight: "meta", OSLeft: "meta", OSRight: "meta" };
  const arKeyName = c => String(c || "").replace(/^Key/, "").replace(/^Digit/, "").replace(/Left$|Right$/, "").replace(/^Control$/, "Ctrl").replace(/^Meta$|^OS$/, "Win");
  function arDesktopInput(m) {
    if (!AR.sid || AR.mode !== "desktop" || !m) return;
    if (m.k === "d") arClick(Number(m.x) || 0, Number(m.y) || 0, Number(m.b) === 2 ? "right" : Number(m.b) === 1 ? "middle" : "left");
    else if (m.k === "w") arScroll(Number(m.dx) || 0, Number(m.dy) || 0);
    else if (m.k === "t" && m.text) { arFlushTyping(); arEvent("paste", { text: String(m.text).slice(0, 2000) }); arShot("After sending text", 1500); }
    else if (m.k === "c" && Array.isArray(m.keys)) { const combo = m.keys.map(arKeyName).join("+"); arCombo(combo, true); }
    else if (m.k === "r") { AR.mods.shift = AR.mods.ctrl = AR.mods.alt = AR.mods.meta = false; }
    else if (m.k === "ku") { const mod = AR_MOD[m.c]; if (mod) { AR.mods[mod] = false; if (mod === "meta" && AR.mods.metaAlone) { AR.mods.metaAlone = false; arCombo("Win", true); } } }
    else if (m.k === "kd") {
      const c = String(m.c || ""), mod = AR_MOD[c];
      if (mod) { AR.mods[mod] = true; if (mod === "meta") AR.mods.metaAlone = true; return; }
      AR.mods.metaAlone = false;
      if (c === "CapsLock") { AR.mods.caps = !AR.mods.caps; return; }
      if (AR.mods.ctrl || AR.mods.alt || AR.mods.meta) {
        const combo = [AR.mods.ctrl && "Ctrl", AR.mods.alt && "Alt", AR.mods.meta && "Win", AR.mods.shift && "Shift", arKeyName(c)].filter(Boolean).join("+");
        arCombo(combo, AR.mods.alt || AR.mods.meta);
        return;
      }
      if (/^Key[A-Z]$/.test(c)) { const up = AR.mods.shift !== AR.mods.caps; arTypeChar(up ? c.slice(3) : c.slice(3).toLowerCase()); }
      else if (/^Numpad\d$/.test(c)) arTypeChar(c.slice(6));
      else if (AR_KEYS[c]) arTypeChar(AR_KEYS[c][AR.mods.shift ? 1 : 0]);
      else if (c === "Backspace") arBackspace();
      else if (c === "Enter" || c === "NumpadEnter") arEnter();
      else if (c === "Tab") arFlushTyping();
      else if (c === "Escape" || c === "Delete" || /^F\d+$/.test(c)) arCombo(c, false);
    }
  }

  // ---- screenshots
  function arShot(reason, delay = 0, force = false) {
    if (!AR.sid || AR.shots >= AR_MAX_SHOTS) return;
    if (AR.shotTimer) { if (force) AR.shotReason = reason; return; }
    if (!force && Date.now() - AR.lastShotAt < 3000) return;
    AR.shotReason = reason;
    AR.shotTimer = setTimeout(() => { AR.shotTimer = null; arCapture(AR.shotReason); }, delay);
  }
  function arCapture(reason) {
    if (!AR.sid || AR.shots >= AR_MAX_SHOTS) return;
    const t = Date.now(), sid = AR.sid, where = arWhere();
    let blobP = null;
    if (AR.mode === "chrome") {
      if (!AR.lastFrame) return;
      const b64 = AR.lastFrame;
      blobP = fetch("data:image/jpeg;base64," + b64).then(r => r.blob());
    } else {
      const v = AR.video;
      if (!v || !v.videoWidth) return;
      const scale = Math.min(1, 1280 / v.videoWidth);
      const c = document.createElement("canvas");
      c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
      c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
      blobP = new Promise(res => c.toBlob(res, "image/jpeg", 0.72));
    }
    AR.shots++; AR.lastShotAt = t; AR.activity = false;
    arEvent("shot", { n: AR.shots, reason });
    AR.upq.push({ sid, blobP, t, reason, where });
    arPump();
  }
  async function arPump() {
    if (AR.uploading) return;
    AR.uploading = true;
    try {
      while (AR.upq.length) {
        const it = AR.upq.shift();
        try {
          const blob = await it.blobP;
          if (!blob || blob.size > 1.4 * 1024 * 1024) continue;
          const q = new URLSearchParams({ t: it.t, reason: it.reason || "", where: it.where || "" });
          await fetch(`${API_URL}/api/reports/${encodeURIComponent(it.sid)}/shot?${q}`, { method: "POST", headers: { "Content-Type": "image/jpeg", ...arAuth() }, body: blob });
        } catch {}
      }
    } finally { AR.uploading = false; }
  }
  async function arSend(final) {
    if (AR.busy && !final) return;
    const sid = AR.sendSid || AR.sid;
    if (!sid || !AR.ev.length) return;
    AR.busy = true;
    try {
      while (AR.ev.length) {
        const batch = AR.ev.splice(0, 300);
        try {
          await fetch(`${API_URL}/api/reports/${encodeURIComponent(sid)}/events`, { method: "POST", keepalive: !!final, headers: { "Content-Type": "application/json", ...arAuth() },
            body: JSON.stringify({ events: batch, tz: -new Date().getTimezoneOffset() }) });
        } catch { if (!final) { AR.ev.unshift(...batch); break; } }
      }
    } finally { AR.busy = false; }
  }
  function arStart(sid, mode) {
    if (!sid) return;
    if (AR.sid) arStop("");
    Object.assign(AR, { sid, sendSid: sid, mode, ev: [], typing: null, scroll: null, tabs: new Map(), active: null, lastFrame: "", firstFrame: false, started: false,
      shotTimer: null, lastShotAt: 0, shots: 0, activity: false, lastClick: null, mods: { shift: false, ctrl: false, alt: false, meta: false, caps: false } });
    arEvent("start", { where: mode === "desktop" ? "Desktop" : "" });
    clearInterval(AR.flushTimer); AR.flushTimer = setInterval(() => arSend(false), 5000);
    clearInterval(AR.tickTimer); AR.tickTimer = setInterval(() => { if (AR.activity) arShot("During the session", 0); }, 20000);
    if (mode === "desktop" && RD.stream) {
      const v = document.createElement("video");
      v.muted = true; v.playsInline = true; v.srcObject = RD.stream;
      v.play().catch(() => {});
      AR.video = v;
      setTimeout(() => arShot("Session started", 0, true), 1500);
    }
  }
  function arStop(reason) {
    if (!AR.sid) return;
    clearTimeout(AR.shotTimer); AR.shotTimer = null;
    arFlushTyping(); arFlushScroll();
    if (AR.shots < AR_MAX_SHOTS) arCapture("Last screen when access ended");
    arEvent("end", { reason: String(reason || "Access ended").slice(0, 200) });
    clearInterval(AR.flushTimer); clearInterval(AR.tickTimer);
    AR.sendSid = AR.sid;
    AR.sid = "";
    arSend(true);
    if (AR.video) { const v = AR.video; AR.video = null; setTimeout(() => { try { v.srcObject = null; } catch {} }, 1500); }
  }
  window.addEventListener("pagehide", () => { if (AR.sid) { arFlushTyping(); arFlushScroll(); arEvent("end", { reason: "The meeting page was closed" }); AR.sendSid = AR.sid; arSend(true); } });

  // ---- both participants: the reports of this meeting (side card, chat, End Call, dashboard links)
  const RPT = { list: new Map(), pending: new Map(), seenActive: new Set(), chatted: new Set(), loaded: false, waiters: [] };
  const rptTime = d => { try { return new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
  function rptSubtitle(r) {
    const what = r.mode === "desktop" ? "computer" : "Chrome";
    const c = r.counts || {};
    const bits = r.mode === "desktop" ? [`${c.clicks || 0} clicks`, `${c.typed || 0} typed`] : [`${c.pages || 0} pages`, `${c.typed || 0} typed`];
    if (c.screenshots) bits.push(`${c.screenshots} screenshots`);
    return `${r.requesterName} controlled ${r.ownerName}'s ${what} · ${bits.join(" · ")}`;
  }
  function rptItem(r) {
    const title = `${r.mode === "desktop" ? "Desktop Access" : "Chrome Access"} · ${rptTime(r.startedAt)}–${rptTime(r.endedAt)}`;
    const thumb = r.thumbUrl ? `<img src="${escapeHtml(r.thumbUrl)}" alt="" loading="lazy">` : "";
    return `<div class="report-thumb">${thumb}<span class="report-badge">PDF</span></div>
      <div class="report-info"><b>${escapeHtml(title)}</b><small>${escapeHtml(rptSubtitle(r))}</small>
      <div class="report-actions"><a class="btn btn-outline btn-sm" href="${escapeHtml(r.viewUrl)}" target="_blank" rel="noopener" data-report-view>View PDF</a><a class="btn btn-primary btn-sm" href="${escapeHtml(r.downloadUrl)}" download="${escapeHtml(r.fileName || "CloudDesk-Activity-Report.pdf")}" data-report-download><svg class="ic"><use href="#i-download"/></svg> Download</a></div></div>`;
  }
  function rptRender() {
    const card = $("#reportCard"), ul = $("#reportList");
    if (!card || !ul) return;
    const ready = [...RPT.list.values()].sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    const pend = [...RPT.pending.keys()].filter(id => !RPT.list.has(id));
    card.hidden = !ready.length && !pend.length;
    ul.innerHTML = pend.map(() => `<li class="report-item preparing"><div class="report-thumb"><span class="spinner"></span></div><div class="report-info"><b>Preparing the activity report…</b><small>Access ended — the PDF will appear here in a few seconds.</small></div></li>`).join("")
      + ready.map(r => `<li class="report-item" data-report-id="${escapeHtml(r.id)}">${rptItem(r)}</li>`).join("");
    const m = $("#reportModalList");
    if (m && !$("#reportModal")?.hidden) rptRenderModal();
  }
  function rptChat(r) {
    const box = $("#chatMessages");
    if (!box || RPT.chatted.has(r.id)) return;
    RPT.chatted.add(r.id);
    const item = document.createElement("div");
    item.className = "chat-message system report-chat";
    item.dataset.reportId = r.id;
    item.innerHTML = `<b>CloudDesk · Activity report</b><div class="report-item">${rptItem(r)}</div>`;
    box.append(item);
    box.scrollTop = box.scrollHeight;
    if ($("#chatPanel")?.hidden !== false) { unreadChatCount += 1; updateChatBadge(); }
  }
  function rptReady(r) {
    if (!r || !r.id || (r.code && roomCode && String(r.code).toUpperCase() !== String(roomCode).toUpperCase())) return;
    const fresh = !RPT.list.has(r.id);
    RPT.list.set(r.id, r);
    RPT.pending.delete(r.id);
    rptRender();
    if (fresh) {
      rptChat(r);
      toast(`Activity report ready: ${r.mode === "desktop" ? "Desktop Access" : "Chrome Access"} session (PDF)`, "success");
    } else {                                                // a newer version of the same PDF: refresh its links
      document.querySelectorAll(`.report-chat[data-report-id="${CSS.escape(r.id)}"] .report-item`).forEach(n => { n.innerHTML = rptItem(r); });
    }
    RPT.waiters.splice(0).forEach(fn => fn());
  }
  function rptAccessState(s) {
    if (!s || !s.id) return;
    if (s.state === "active") RPT.seenActive.add(s.id);
    else if (["revoked", "expired", "disconnected"].includes(s.state) && RPT.seenActive.has(s.id) && !RPT.list.has(s.id)) {
      RPT.seenActive.delete(s.id);
      RPT.pending.set(s.id, Date.now());
      rptRender();
      setTimeout(() => { if (RPT.pending.delete(s.id)) { rptRender(); rptLoad(); } }, 25000);   // never stays "preparing"
    }
  }
  async function rptLoad() {
    if (!roomCode || !$("#reportCard")) return;
    try {
      const r = await fetch(`${API_URL}/api/reports?code=${encodeURIComponent(roomCode)}`, { headers: arAuth() });
      if (!r.ok) return;
      const j = await r.json();
      for (const rep of j.reports || []) if (rep.status === "ready") { RPT.list.set(rep.id, rep); RPT.pending.delete(rep.id); }
      RPT.loaded = true;
      rptRender();
    } catch {}
  }
  // In the desktop app a new window opens in the normal browser only for an https server; with a local http server
  // (testing) "View" saves the PDF instead, so it always does something.
  document.addEventListener("click", e => {
    const a = e.target.closest && e.target.closest("a[data-report-view]");
    if (!a || !desk() || location.protocol === "https:") return;
    e.preventDefault();
    const d = document.createElement("a");
    d.href = a.href + (a.href.includes("dl=1") ? "" : "&dl=1"); d.download = "CloudDesk-Activity-Report.pdf";
    document.body.append(d); d.click(); d.remove();
    toast("The PDF is being saved — open it from your Downloads folder", "info");
  });
  const accessRunning = () => RB.hosting || RB.starting || RB.controlling || RD.hosting || RD.starting || RD.controlling;
  function rptRenderModal() {
    const ul = $("#reportModalList"), note = $("#reportModalNote");
    if (!ul) return;
    const ready = [...RPT.list.values()].sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    const waiting = RPT.pending.size > 0 || RPT.leaveWaiting;
    ul.innerHTML = (waiting ? `<li class="report-item preparing"><div class="report-thumb"><span class="spinner"></span></div><div class="report-info"><b>Preparing the activity report…</b><small>The last access session has ended. Its PDF will be ready in a few seconds.</small></div></li>` : "")
      + ready.map(r => `<li class="report-item">${rptItem(r)}</li>`).join("");
    if (note) note.textContent = ready.length
      ? `${ready.length === 1 ? "This meeting has an activity report" : `This meeting has ${ready.length} activity reports`} — everything done during access, with screenshots. Review or download ${ready.length === 1 ? "it" : "them"} before you leave; ${ready.length === 1 ? "it stays" : "they stay"} on your dashboard too.`
      : "The activity report of the access session is being prepared. It will also be on your dashboard.";
  }
  // End Call: review the PDF(s) first. A running access session is ended and its report awaited (max. 15 s).
  async function rptLeave(doLeave) {
    if (!RPT.list.size && !RPT.pending.size && !accessRunning()) return false;
    let modal = $("#reportModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.className = "modal"; modal.id = "reportModal"; modal.hidden = true;
      modal.innerHTML = `<div class="modal-box card report-modal" role="dialog" aria-modal="true" aria-labelledby="reportModalTitle">
        <div class="report-modal-head"><span class="report-modal-ic"><svg class="ic"><use href="#i-shield"/></svg></span><div><h3 id="reportModalTitle">Review the activity report</h3><p class="muted small" id="reportModalNote"></p></div></div>
        <ul class="report-list" id="reportModalList"></ul>
        <div class="row end"><button class="btn btn-outline" data-rm="stay">Stay in meeting</button><button class="btn btn-danger" data-rm="leave">End Call</button></div></div>`;
      document.body.append(modal);
      modal.addEventListener("click", e => {
        if (e.target === modal || e.target.closest('[data-rm="stay"]')) { modal.hidden = true; RPT.leaveWaiting = false; }
        else if (e.target.closest('[data-rm="leave"]')) { modal.hidden = true; RPT.leaveWaiting = false; RPT.onLeave && RPT.onLeave(); }
      });
    }
    RPT.onLeave = doLeave;
    if (accessRunning()) {
      RPT.leaveWaiting = true;
      if (RB.hosting || RB.starting) await revokeAccess("The owner ended the call");
      else if (RD.hosting || RD.starting) await endDesktopHosting(true, "The owner ended the call");
      else if (RB.controlling) endControlling(true);
      else if (RD.controlling) endDesktopControlling(true);
      const done = () => { RPT.leaveWaiting = false; rptRenderModal(); };
      RPT.waiters.push(done);
      setTimeout(() => { if (RPT.leaveWaiting) done(); }, 15000);
    }
    rptRenderModal();
    modal.hidden = false;
    modal.querySelector('[data-rm="leave"]').focus();
    return true;
  }

  async function handleSignal(message) {
    const type = message.type;
    const data = message.data || {};
    const from = message.sender;

    // Directed signaling must only be handled by its intended participant.
    if (data.to && data.to !== localParticipantId) return;

    if (rejectedFull) return; // room full ke baad koi signal process nahi

    if (type === "room-full") {
      await leaveBecauseFull();
      return;
    }

    if (type === "admin-action") {
      // 2.3.0: only the SERVER writes these (Super Admin: end the meeting / remove this participant)
      if (from !== "__server__") return;
      if (data.action === "end" || (data.action === "remove" && data.to === localParticipantId)) await leaveByAdmin(data.message);
      return;
    }

    // 2.6.0: CloudDesk Basic time limit (only the SERVER writes these)
    if (type === "plan-notice") {
      if (from !== "__server__") return;
      onPlanNotice(data);
      return;
    }
    if (type === "plan-action") {
      if (from !== "__server__") return;
      if (data.action === "end") await leaveByAdmin(data.message, { plan: true });
      return;
    }

    if (type === "peer-join") {
      // The same person continues in another window (desktop app -> Google Chrome for Chrome Access, or back).
      // The server only passes "takeover" on when that id really belongs to the same account.
      if (data.takeover && data.takeover === localParticipantId) { meetingMovedAway(from); return; }
      const movedFrom = data.takeover && participantRoster.has(data.takeover);
      if (movedFrom) {
        removeParticipant(data.takeover);
        if (!remotePeerId || remotePeerId === data.takeover) closePeer(true);
      }
      // 3rd person: reject karo, apni connection ko mat chhedo
      if (isRoomFull(from)) {
        await signal("room-full", { to: from });
        return;
      }
      setParticipant(from, data.name, data.mic !== false, data.role, data.client);
      // "Jake joined from Chrome" / "... from the desktop app"; a hand-off between app and Chrome says "moved to"
      if (data.client) {
        const where = data.client.client === "desktop-app" ? "the desktop app" : (clientLabel(data.client) || "a browser");
        toast(`${data.name || "A participant"} ${movedFrom ? "moved to" : "joined from"} ${where}`, "info");
      }
      setStatus($("#meetStatus"), "connecting", "Connecting…");
      // Host dobara aaya hai to purana connection khatam karo, naya offer aayega
      if (data.role === "host") closePeer(true);
      // Dono taraf (host + guest) apni info bhejte hain, taake participant list hamesha bhar jaye
      await signal("peer-info", { to: from, name: state.user || "Participant", participantId: localParticipantId, role: roomRole, mic: state.mic });
      if (state.sharing) signal("screen-share", { on: true });   // a newcomer must also see an ongoing screen share
      if (roomRole === "host" && data.role !== "host") await makeOffer(from);

    } else if (type === "peer-info") {
      setParticipant(from, data.name, data.mic !== false, data.role, data.client);
      // Guest pehle se room me tha aur host baad me aaya: host ko guest ka peer-join nahi mila tha
      if (
        roomRole === "host" && data.role !== "host" &&
        (!peerConnection || ["failed", "closed", "disconnected"].includes(peerConnection.connectionState))
      ) {
        await makeOffer(from);
      }

    } else if (type === "offer") {
      if (roomRole !== "host") await handleOffer(data, from);

    } else if (type === "answer") {
      if (roomRole === "host") await handleAnswer(data);

    } else if (type === "ice") {
      await handleIce(data);

    } else if (type === "media-update") {
      const person = participantRoster.get(from);
      if (person) {
        person.mic = data.mic !== false;
        renderParticipants();
      }

    } else if (type === "chat") {
      addChatMessage(data.message, false, participantRoster.get(from)?.name);
      if ($("#chatPanel")?.hidden !== false) unreadChatCount += 1;
      updateChatBadge();

    } else if (type === "access-state") {
      // Only the SERVER writes these (clients cannot use the "__server__" sender).
      if (from !== "__server__") return;
      onAccessState(data);
      rptAccessState(data);

    } else if (type === "report-ready") {
      // 2.2.1: the server built the activity report (PDF) of an access session of this meeting
      if (from !== "__server__") return;
      rptReady(data.report);

    } else if (type === "screen-share") {
      if (!remotePeerId || from !== remotePeerId) return;
      showRemoteScreen(!!data.on, participantRoster.get(from)?.name || "Participant");

    } else if (type === "peer-left" || type === "call-ended") {
      if (meetingEndedByHost) return;                        // the host's own "left" notice after it ended the meeting
      const who = participantRoster.get(from);
      const hostEnded = type === "call-ended" && (data.role === "host" || who?.role === "host") && roomRole !== "host";
      // a page that is no longer the other person's connection (it moved to Chrome / back to the app) says goodbye:
      // the current connection stays
      if (!hostEnded && remotePeerId && from !== remotePeerId && !participantRoster.has(from)) return;
      showRemoteScreen(false);
      removeParticipant(from);
      closePeer(true);
      const remote = $("#remoteVideo");
      if (remote) remote.srcObject = null;
      if (hostEnded) {
        // The host ended the meeting: it ends for the participant too (their meeting record is closed, they return
        // to the dashboard). A participant's End Call only means that participant left.
        meetingEndedByHost = true;
        if (signalTimer) clearInterval(signalTimer);
        await endMeetingSession();
        setStatus($("#meetStatus"), "ended", "Meeting ended by the host");
        toast("The host ended the meeting", "warn");
        api.leaveMeeting();
        setTimeout(() => go("dashboard.html"), 3000);
      } else {
        setStatus($("#meetStatus"), "connecting", "Waiting for participant");
        if (type === "call-ended") toast(`${(who?.name || "The other participant").replace(/ \(Host\)$/, "")} left the call`, "warn");
      }
    }
  }

  // 2.2.1: a meeting page never sits silently without a working connection to the server.
  // - login no longer valid (new server secret, expired) -> back to the login page, then straight back to the meeting
  // - the server restarted and no longer knows this page -> it joins again by itself (the other person sees it again)
  let rejoinAt = 0;
  function meetingLoginExpired() {
    if (state.redirecting || movedAway) return;
    state.redirecting = true;
    toast("Your login expired. Log in again — you will come back to this meeting.", "error");
    try { authStore.signOut(); } catch {}
    rememberReturn(page);
    setTimeout(() => location.replace("login.html?expired=1"), 1500);
  }
  async function rejoinMeeting() {
    if (!meetingReady || movedAway || meetingEndedByHost || Date.now() - rejoinAt < 4000) return;
    rejoinAt = Date.now();
    await initializeSignalCursor();                          // the server's message numbers start again after a restart
    const r = await signal("peer-join", { name: state.user || "Participant", participantId: localParticipantId, role: roomRole, mic: state.mic });
    if (r.ok) setStatus($("#meetStatus"), "connected", "Ready");
    else if (ADMIN_REFUSALS.has(r.body && r.body.code)) await leaveByAdmin(r.message);
    else if (r.body && r.body.code === PLAN_REFUSAL) await leaveByAdmin(r.message, { plan: true });
  }

  async function pollSignals() {
    if (!roomCode || polling) return; // overlap na ho, warna same message do baar process hota hai
    polling = true;
    try {
      // 10 s at most: a poll stuck on a lossy connection used to stop all polling until it ended, and the server then
      // counted this person as gone from the meeting (and ended their Chrome / Desktop Access)
      const response = await fetch(`${API_URL}/api/signal/${encodeURIComponent(roomCode)}?after=${signalCursor}&me=${encodeURIComponent(localParticipantId)}`, { headers: signalHeaders(), ...signalTimeout(10000) });
      if (response.status === 401) { meetingLoginExpired(); return; }
      if (response.status === 403) { rejoinMeeting(); return; }   // the server forgot this page (it restarted): join again
      if (!response.ok) return;
      const result = await response.json();
      for (const message of result.messages || []) {
        signalCursor = Math.max(signalCursor, Number(message.id) || 0);
        if (message.sender === localParticipantId) continue;
        // Ek message fail ho to baaki messages skip na hon
        try {
          await handleSignal(message);
        } catch (err) {
          console.error("Signal error:", message.type, err);
        }
      }
    } catch {
    } finally {
      polling = false;
    }
  }

  // Normal screen sharing: view only for the other person, on its own video sender. Camera, microphone and
  // Browser Access are not changed by starting or stopping it.
  async function toggleShare(button) {
    if (RD.hosting || RD.starting) { toast("Your desktop is already being shared through Desktop Access.", "info"); return; }
    const stage = $("#stage");
    const label = $("span", button);
    const setUi = on => {
      if (stage) stage.hidden = !on;
      button.setAttribute("aria-pressed", String(on));
      if (label) label.textContent = on ? "Stop Share" : "Share";
    };
    const stop = async () => {
      api.stopScreenShare();
      state.sharing = false;
      await syncScreenSender();
      await syncAudioSender();                 // removes shared tab/system audio; the microphone stays as it was
      setUi(false);
      signal("screen-share", { on: false });
    };

    if (screenStream) { await stop(); toast("Screen sharing stopped"); return; }

    // audio: true -> Chrome offers "Also share tab audio" / "system audio" in its picker (a YouTube tab is heard)
    const stream = await api.startScreenShare({ video: true, audio: { suppressLocalAudioPlayback: false }, systemAudio: "include", surfaceSwitching: "include" });
    const track = stream.getVideoTracks()[0];
    try { track.contentHint = "detail"; } catch {}
    state.sharing = true;
    track.onended = async () => { if (screenStream === stream) await stop(); };   // the browser's own "Stop sharing" button
    await syncScreenSender();
    await syncAudioSender();
    setUi(true);
    signal("screen-share", { on: true });
    toast("Screen sharing started", "success");
  }

  function openChat() {
    const panel = $("#chatPanel");
    if (!panel) return;
    panel.hidden = false;
    unreadChatCount = 0;
    updateChatBadge();
    $("#chatInput")?.focus();
  }

  function closeChat() {
    const panel = $("#chatPanel");
    if (panel) panel.hidden = true;
  }

  async function initializeSignalCursor() {
    if (!roomCode) return;
    try {
      const response = await fetch(`${API_URL}/api/signal/${encodeURIComponent(roomCode)}/latest`, { headers: signalHeaders() });
      if (response.ok) {
        const result = await response.json();
        signalCursor = Number(result.latestId || 0);
      }
    } catch {}
  }

  /* --- this window hands the meeting to another one of the same person (app <-> Google Chrome) --- */
  let movedAway = false;
  function meetingMovedAway(newPid) {
    if (movedAway) return;
    movedAway = true;
    if (signalTimer) { clearInterval(signalTimer); signalTimer = null; }
    try { closePeer(false); } catch {}
    try { stopMeetingHeartbeat(); } catch {}
    api.leaveMeeting();
    state.mic = false; state.cam = false;
    const inApp = !!window.CloudDeskDesktop;
    const panel = document.createElement("div");
    panel.className = "moved-away";
    panel.id = "movedAway";
    panel.innerHTML = `<div class="card"><h2>${inApp ? "The meeting continues in Google Chrome" : "The meeting continues in the CloudDesk app"}</h2>
      <p class="muted">${inApp ? "Chrome Access shares Google Chrome, so your meeting moved to the Chrome tab that just opened. Confirm the request there." : "Your meeting moved back to the CloudDesk app."}
      This window is no longer connected (no camera, no microphone).</p>
      <div class="row wrap"><button class="btn btn-primary" id="movedBack">Continue the meeting here</button><a class="btn btn-outline" href="dashboard.html">Dashboard</a></div></div>`;
    document.body.append(panel);
    $("#movedBack")?.addEventListener("click", () => {
      try { sessionStorage.setItem("clouddesk-takeover", newPid); } catch {}
      location.reload();
    });
  }

  async function startMeeting() {
    if (!$("#localVideo")) return;
    try {
      await initializeSignalCursor();
      await loadRtcConfig();
      await prepareMedia();
      await startMeetingSession();
      meetingReady = true;
      let takeover = "";
      try { takeover = sessionStorage.getItem("clouddesk-takeover") || ""; sessionStorage.removeItem("clouddesk-takeover"); } catch {}
      const joined = await signal("peer-join", { name: state.user || "Participant", participantId: localParticipantId, role: roomRole, mic: state.mic, ...(takeover ? { takeover } : {}) });
      if (joined.status === 409) { await leaveBecauseFull(); return; }
      if (ADMIN_REFUSALS.has(joined.body && joined.body.code)) { await leaveByAdmin(joined.message); return; }
      if (joined.body && joined.body.code === PLAN_REFUSAL) { await leaveByAdmin(joined.message, { plan: true }); return; }
      if (joined.body && joined.body.code === "MEETING_QUOTA_REACHED") {          // 2.6.0: Basic - 3 meetings per account
        setStatus($("#meetStatus"), "error", "Meeting limit reached");
        try { await endMeetingSession(); } catch {}
        if (!meetingQuotaUpsell(joined.body)) toast(joined.message, "error");
        return;
      }
      if (joined.status === 404) { toast("This meeting does not exist (check the code).", "error"); setStatus($("#meetStatus"), "error", "Meeting not found"); return; }
      renderParticipants();
      signalTimer = setInterval(pollSignals, 400);
      await pollSignals();
      rptLoad();                                             // 2.2.1: activity reports of earlier access sessions in this meeting
      loadMeetingPlan();                                     // 2.6.0: CloudDesk Basic meetings show their time limit
      setStatus($("#meetStatus"), "connected", "Ready");
      if (!state.mic) toast("Your microphone is off. Press Mic to talk.", "info");
    } catch (err) {
      toast(err.message || "Camera/microphone permission is required", "error");
      setStatus($("#meetStatus"), "error", "Media unavailable");
    }
  }

  if ($("#localVideo")) {
    startMeeting();
  }

  /* ---------- GLOBAL CLICK ACTIONS ---------- */

  // 2.5.3: a microphone / camera that is slow to start (device busy, OS permission prompt) no longer leaves its button
  // silently "off": the button shows "starting" at once (aria-busy), more presses are ignored until the device
  // answers (no second, racing start), and after 1.5 s a note says what is happening. The button then follows the
  // real state (on when the device started, unchanged with the usual error message when it did not).
  const mediaStarting = new Set();
  async function startDevice(kind, constraints, label) {
    const btns = $$('[data-action="' + kind + '"]');
    mediaStarting.add(kind);
    btns.forEach(b => b.setAttribute("aria-busy", "true"));
    const slow = setTimeout(() => toast("Starting the " + label + "…", "info"), 1500);
    try { return await navigator.mediaDevices.getUserMedia(constraints); }
    finally { clearTimeout(slow); mediaStarting.delete(kind); btns.forEach(b => b.removeAttribute("aria-busy")); }
  }

  document.addEventListener("click", async e => {
    const element = e.target.closest("[data-action]");
    if (!element) return;

    const action = element.dataset.action;

    if (action === "copy-code") {
      try {
        await navigator.clipboard.writeText($("#roomCode").value);
        toast("Code copied", "success");
      } catch {
        toast("Couldn't copy code", "error");
      }
    }

    if (action === "rb-net") await setMyNet(element.dataset.mode);
    if (action === "rd-net") await setDesktopNet(element.dataset.mode);
    if (action === "ip-refresh") await refreshIps();

    if (action === "copy-meet-code") {
      const code = ($("#meetCode")?.textContent || "").trim();
      let copied = false;
      try { await navigator.clipboard.writeText(code); copied = true; } catch {}
      if (!copied) {
        // Fallback for browsers that block the clipboard API on this page.
        const tmp = document.createElement("textarea");
        tmp.value = code; tmp.setAttribute("readonly", ""); tmp.style.position = "fixed"; tmp.style.opacity = "0";
        document.body.appendChild(tmp); tmp.select();
        try { copied = document.execCommand("copy"); } catch {}
        tmp.remove();
      }
      toast(copied ? "Meeting code " + code + " copied" : "Couldn't copy. The meeting code is " + code, copied ? "success" : "warn");
      const label = element.querySelector("span");
      if (copied && label) { label.textContent = "Copied"; setTimeout(() => { label.textContent = "Copy"; }, 1600); }
    }

    if (action === "new-code") {
      if ($("#roomCode")) {
        $("#roomCode").value = api.generateCode();
      }
    }

    if (action === "forgot") {
      e.preventDefault();
      go("forgot-password.html");
    }

    if (action === "logout") {
      presence.bye("logout");                // offline at once (before the login is removed)
      // 2.3.0: the login session is closed on the server too (its token stops working everywhere)
      try { const t = authStore.get("clouddesk-token"); if (t) fetch(`${API_URL}/api/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${t}` }, keepalive: true }).catch(() => {}); } catch {}
      authStore.signOut();
      store.del("clouddesk-room-code");
      go("index.html");
    }

    if (action === "mic") {
      if (mediaStarting.has("mic")) return;   // already starting: wait for the device
      try {
        if (state.mic) {
          // Mic turned OFF: sirf audio tracks stop karo — camera pe koi asar nahi
          if (micStream) {
            micStream.getAudioTracks().forEach(track => track.stop());
            micStream = null;
          }
          state.mic = false;
          $$('[data-action="mic"]').forEach(b => b.setAttribute("aria-pressed", "false"));
          await syncAudioSender(); // Sirf audio sender update karo — video/cam sender untouched
          await broadcastMedia();
          toast("Microphone muted");
        } else {
          // Mic turned ON: video: false — camera bilkul mat chhedna
          const stream = await startDevice("mic", {
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false  // 100% independent — camera pe zero effect
          }, "microphone");
          stream.getVideoTracks().forEach(t => t.stop()); // safety net: koi orphan video nahi
          micStream = new MediaStream(stream.getAudioTracks());
          state.mic = true;
          $$('[data-action="mic"]').forEach(b => b.setAttribute("aria-pressed", "true"));
          await syncAudioSender(); // Sirf audio sender — video sender untouched
          await broadcastMedia();
          toast("Microphone on", "success");
        }
        renderParticipants();
      } catch {
        toast("Microphone permission is required", "error");
      }
    }

    if (action === "cam") {
      if (mediaStarting.has("cam")) return;   // already starting: wait for the device
      try {
        if (state.cam) {
          // Camera turned OFF explicitly: stop video tracks only (mic pe koi asar nahi)
          if (cameraStream) {
            cameraStream.getVideoTracks().forEach(track => track.stop());
            cameraStream = null;
          }
          state.cam = false;
          $$('[data-action="cam"]').forEach(b => b.setAttribute("aria-pressed", "false"));
          await syncVideoSender(); // Sirf video sender update karo — mic/audio sender se mat chhedna
          setLocalPreview();
          await broadcastMedia();
          toast("Camera off");
        } else {
          // Camera turned ON explicitly (laptop camera light turns on)
          // audio: false — bilkul zaroori hai, warna browser mic bhi saath activate kar deta hai
          const stream = await startDevice("cam", { video: true, audio: false }, "camera");
          stream.getAudioTracks().forEach(t => t.stop()); // safety net: koi orphan audio nahi
          cameraStream = new MediaStream(stream.getVideoTracks());
          state.cam = true;
          $$('[data-action="cam"]').forEach(b => b.setAttribute("aria-pressed", "true"));
          await syncVideoSender(); // Sirf video sender — mic sender untouched
          setLocalPreview();
          await broadcastMedia();
          toast("Camera on", "success");
        }
      } catch {
        toast("Camera permission is required", "error");
      }
    }

    if (action === "share") {
      try {
        await toggleShare(element);
      } catch (err) {
        // Same for host and participant: explain WHY the browser said no instead of its generic "not allowed".
        let msg = err.message || "Screen sharing failed";
        if (!navigator.mediaDevices?.getDisplayMedia) {
          msg = window.isSecureContext
            ? "This browser does not support screen sharing. Use a recent Chrome, Edge or Firefox."
            : "Screen sharing only works on a secure address. Open CloudDesk with https:// (or http://localhost) and try again.";
        } else if (err.name === "NotAllowedError") {
          msg = "Screen sharing was cancelled or blocked. Press Share again and choose a screen or window (check that this site is allowed to share your screen in the browser/OS settings).";
        } else if (err.name === "NotFoundError" || err.name === "NotReadableError") {
          msg = "No screen could be captured. Close other screen-capture apps and try again.";
        }
        toast(msg, "error");
      }
    }

    if (action === "chat") {
      openChat();
    }

    if (action === "close-chat") {
      closeChat();
    }

    if (action === "send-chat") {
      const input = $("#chatInput");
      const message = input?.value.trim();
      if (message) {
        addChatMessage(message, true);
        await signal("chat", { message });
        input.value = "";
      }
    }

    if (action === "leave") {
      const leaveNow = async () => {
        try { await signal("call-ended", { name: state.user || "Participant", role: roomRole }); } catch {}
        await endMeetingSession();
        if (peerConnection) { try { peerConnection.close(); } catch {} peerConnection = null; }
        api.leaveMeeting();
        go("dashboard.html");
      };
      // 2.2.1: with activity reports (or a running access session) the End Call dialog offers to review the PDF first
      if (!(await rptLeave(leaveNow))) confirmModal("End call?", "You will disconnect from this meeting.", "End Call", leaveNow);
    }

    if (action === "request-access") await requestChromeAccess("chrome");
    if (action === "request-desktop") await requestChromeAccess("desktop");
    if (action === "rd-pause" && desk()) await desk().setPaused(!RD.paused);
    if (action === "rd-stop") { await endDesktopHosting(true, "Access revoked by the owner"); toast("Desktop Access revoked", "warn"); }
    if (action === "rd-end") { endDesktopControlling(true); toast("Desktop Access closed"); }
    if (action === "rd-fullscreen") await toggleDesktopFullscreen();
    if (action === "rd-win") sendDesktopCombo(["MetaLeft"]);
    if (action === "rd-audio") toggleDesktopAudio();
    if (action === "rd-audio-stop") { stopDesktopAudio(`${state.user || "The owner"} stopped sharing the computer's sound.`); toast("Your computer's sound is no longer shared"); }
    if (action === "rd-pointer") setLocalPointer(!localPointerOn());
    if (action === "rd-alttab") sendDesktopCombo(["AltLeft", "Tab"]);
    if (action === "accept") await acceptAccess();
    if (action === "reject") await rejectAccess();

    // owner: revoke, take back control / give it back, show the controlled tab in Chrome, live view
    if (action === "rb-stop-hosting") await revokeAccess();
    if (action === "rb-pause") await setHostPaused(!RBX.paused);
    if (action === "rb-sound") await toggleTabSound();
    if (action === "rb-show") { try { await ext().call("show", { sessionId: RBX.sessionId }, 4000); } catch (err) { toast(err.message, "error"); } }
    if (action === "rb-host-view") { HV.hidden = !HV.hidden; showHostView(RB.hosting); }

    // controller: give the session back
    if (action === "close-remote-browser") { endControlling(true); toast("Remote browser session closed"); }

    if (action === "rb-back") rbCmd({ op: "back" });
    if (action === "rb-forward") rbCmd({ op: "forward" });
    if (action === "rb-reload") rbCmd({ op: "reload" });
    if (action === "rb-fullscreen") setRbFullWindow(!$("#remoteBrowserCard")?.classList.contains("fullscreen"));
  });

  initRbInput();
  initRbToolbar();
  initDesktopInput();
  if (desk()) desk().onHostEvent(onDesktopAppEvent);
  // Inside the desktop app there is no Chrome extension to install, so its install prompts are not shown.
  if (desk()) { const hideExt = () => { const n = $("#meetExtNote"); if (n) n.hidden = true; const g = $("#extGate"); if (g) g.hidden = true; const c = $("#createSubmit"); if (c) c.disabled = false; }; hideExt(); setInterval(hideExt, 800); }
  // A reloaded meeting page never continues an earlier Chrome Access session of this tab (a new approval is needed).
  if ($("#localVideo") && ext() && ext().isInstalledMarker()) ext().call("pageOpened", {}, 3000).catch(() => {});

  /* ---------- BROWSER CONTROL EXTENSION: status card, create-meeting gate, meeting page ---------- */
  // Meeting page: the extension note is shown to BOTH people of a browser-control meeting (either one may share
  // their own Chrome when the other asks), and hides once the extension is ready.
  function renderHideWhenReady() {
    const isHost = store.get("clouddesk-room-browser-control") !== "0";
    document.querySelectorAll("[data-ext-status][data-hide-ready]").forEach(box => {
      box.hidden = box.dataset.state === "ready" || (box.hasAttribute("data-host-only") && !isHost);
    });
  }
  if (document.querySelector("[data-ext-status]") && ext()) {
    renderExtensionStatus(null);
    refreshExtensionStatus().then(renderHideWhenReady);
    $("[data-ext-check]")?.addEventListener("click", async () => {
      const r = await refreshExtensionStatus();
      renderHideWhenReady();
      toast(r && r.ready ? "Browser control extension is ready" : (EXT_TEXT[r ? r.state : "not-installed"][0] + ": " + EXT_TEXT[r ? r.state : "not-installed"][1]), r && r.ready ? "success" : "warn");
    });
    window.addEventListener("focus", () => refreshExtensionStatus().then(renderHideWhenReady));
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshExtensionStatus().then(renderHideWhenReady); });
    // While the extension is not ready, look again every few seconds so the card turns green by itself right
    // after the extension is installed or fixed (no manual reload needed).
    setInterval(async () => {
      if (document.hidden) return;
      const box = document.querySelector("[data-ext-status]");
      if (!box || box.dataset.state === "ready" || box.dataset.state === "checking") return;
      const r = await refreshExtensionStatus(true);
      renderHideWhenReady();
      if (r && r.ready) toast("Browser control extension detected", "success");
    }, 4000);
  }

  // Create meeting: "Enter Meeting" stays disabled while browser control is on and the extension is not ready.
  const browserToggle = $("#browserControlToggle");
  // 2.5.0 Android app: no Chrome extension there, so its meetings are created without browser control (no 412).
  if (browserToggle && document.documentElement.classList.contains("in-android-app")) browserToggle.checked = false;
  if (browserToggle) {
    const syncCreateGate = async () => {
      const box = $("#extGate");
      const submit = $("#createSubmit");
      if (window.CloudDeskDesktop) {                     // the desktop app: no extension needed to create a meeting
        if (box) box.hidden = true;
        if (submit) submit.disabled = false;
        if (!$("#appCreateHint")) {
          const hint = document.createElement("p");
          hint.id = "appCreateHint"; hint.className = "small muted";
          hint.textContent = "You are in the CloudDesk desktop app: Desktop Access works in this meeting. For Chrome Access, the person whose Chrome is shared joins from Google Chrome with the extension.";
          browserToggle.closest("label")?.after(hint);
        }
        return;
      }
      if (box) box.hidden = !browserToggle.checked;
      if (!browserToggle.checked) { if (submit) submit.disabled = false; return; }
      const r = await refreshExtensionStatus();
      if (submit) submit.disabled = !(r && r.ready);
    };
    browserToggle.addEventListener("change", syncCreateGate);
    window.addEventListener("focus", syncCreateGate);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) syncCreateGate(); });
    syncCreateGate();
  }

  // Meeting page: a meeting without browser control hides the request button.
  if ($("#localVideo") && store.get("clouddesk-room-browser-control") === "0") {
    const req = $('[data-action="request-access"]');
    if (req) req.hidden = true;
    const box = $("#rbRequestBox");
    if (box) box.hidden = true;
  }

  window.addEventListener("beforeunload", () => {
    if (movedAway) return;                         // this window already handed the meeting to Chrome / the app
    if (RB.hosting && RBX.sessionId && ext()) ext().call("stop", { sessionId: RBX.sessionId, reason: "The owner left the meeting page." }, 1000).catch(() => {});
    if (RD.hosting && desk()) desk().stopHost({ reason: "The owner left the meeting page.", notify: true }).catch?.(() => {});
    if (roomCode) {
      navigator.sendBeacon?.(
        `${API_URL}/api/signal/${encodeURIComponent(roomCode)}?token=${encodeURIComponent(store.get("clouddesk-token") || "")}`,
        new Blob([JSON.stringify({ type: "peer-left", data: {}, sender: localParticipantId })], { type: "application/json" })
      );
    }
    if (signalTimer) clearInterval(signalTimer);
    endMeetingSessionBeacon();
    api.leaveMeeting();
  });

  $("#chatForm")?.addEventListener("submit", async e => {
    e.preventDefault();
    const button = e.submitter;
    if (button) button.disabled = true;
    try {
      const input = $("#chatInput");
      const message = input?.value.trim();
      if (message) {
        addChatMessage(message, true);
        await signal("chat", { message });
        input.value = "";
      }
    } finally {
      if (button) button.disabled = false;
    }
  });

})();

