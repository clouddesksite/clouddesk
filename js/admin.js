/* CloudDesk 2.2.0 - Admin page (/admin, admin.html).
   The admin account is separate from user accounts: its own username + password (POST /api/admin/login), never a
   user login. First start: "Create the admin account" (only on the server computer). Forgotten password: a code to the
   admin email, or a new password directly on the server computer. The admin session token is kept only in this tab
   (localStorage, so closing the tab keeps it) and ends after 30 days, with "Sign out", or when the password changes. Refreshes every 8 seconds. */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const app = $("#adminApp");
  if (!app) return;
  const base = "";
  const REFRESH_MS = 8000;
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const initials = name => String(name || "?").trim().split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase() || "?";
  const dash = '<span class="admin-dash">—</span>';
  const state = { users: [], filter: "all", search: "", sort: "seen-desc", selected: "", loadedAt: 0, timer: null, detailTimer: null, admin: null, status: null };

  function ago(t) {
    if (!t) return "never";
    const s = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000));
    if (s < 10) return "just now";
    if (s < 60) return s + " s ago";
    const m = Math.round(s / 60);
    if (m < 60) return m + " min ago";
    const h = Math.round(m / 60);
    if (h < 24) return h + " h ago";
    const d = Math.round(h / 24);
    return d === 1 ? "yesterday" : d + " days ago";
  }
  const when = t => (t ? new Date(t).toLocaleString() : "—");
  const badge = label => `<span class="client-badge ${label === "Desktop app" ? "is-app" : "is-browser"}">${esc(label)}</span>`;
  const lastClientLabel = c => (!c ? "" : c === "desktop-app" ? "Desktop app" : c.charAt(0).toUpperCase() + c.slice(1));
  const place = u => [...new Set([u.city, u.region, u.country].filter(Boolean))].join(", ");
  const srcTag = s => (s === "gps" ? ' <span class="loc-tag precise" title="From the device location (GPS / Wi-Fi), allowed by the person">precise</span>'
    : s === "ip" ? ' <span class="loc-tag" title="Worked out from the IP address: can be off by a city">approx.</span>' : "");
  const fmtAcc = m => (m >= 1000 ? (m / 1000).toFixed(1) + " km" : Math.round(m) + " m");

  /* ---------- theme ---------- */
  $("#themeToggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { if (window.CloudXConsent && CloudXConsent.allows("functional")) localStorage.setItem("clouddesk-theme", next); else localStorage.removeItem("clouddesk-theme"); } catch {}   // 2.3.1 functional consent
  });

  /* ---------- toasts ---------- */
  function toast(text, kind) {
    const box = $("#toasts"); if (!box) return;
    const t = document.createElement("div");
    t.className = "toast" + (kind ? " " + kind : ""); t.textContent = text;
    box.appendChild(t);
    setTimeout(() => { t.classList.add("hide"); setTimeout(() => t.remove(), 400); }, 3500);
  }

  /* ---------- session + API ---------- */
  const KEY = "clouddesk-admin-token";
  let mem = "";
  const adminToken = () => { try { return localStorage.getItem(KEY) || sessionStorage.getItem(KEY) || mem; } catch { return mem; } };
  const setAdminToken = t => { mem = t || ""; try { sessionStorage.removeItem(KEY); t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch {} };

  // the CloudDesk login of this browser: the server lets only the two admin accounts use this page
  const userLoginToken = () => { try { return sessionStorage.getItem("clouddesk-token") || localStorage.getItem("clouddesk-token") || ""; } catch { return ""; } };
  const leaveAdmin = to => { setAdminToken(""); app.hidden = true; $("#adminAuth").hidden = true; location.replace(to); };
  async function api(path, method = "GET", data) {
    const headers = {};
    if (userLoginToken()) headers.Authorization = "Bearer " + userLoginToken();
    if (adminToken()) headers["X-Admin-Token"] = adminToken();
    if (data) headers["Content-Type"] = "application/json";
    const r = await fetch(base + path, { method, headers, body: data ? JSON.stringify(data) : undefined, cache: "no-store" });
    const body = await r.json().catch(() => ({}));
    if (body.code === "ADMIN_USER_LOGIN_REQUIRED") leaveAdmin("login.html");      // not logged in to CloudDesk
    if (body.code === "ADMIN_FORBIDDEN") leaveAdmin("index.html");               // not one of the two admin accounts
    if (!r.ok) { const e = new Error(body.message || "Request failed"); e.status = r.status; e.code = body.code || ""; e.body = body; throw e; }
    return body;
  }

  /* ---------- password rules (live ticks) ---------- */
  function wireRules(inputId) {
    const input = $("#" + inputId), list = $(`[data-rules-for="${inputId}"]`);
    if (!input || !list) return;
    const upd = () => {
      const p = input.value;
      const ok = { len: p.length >= 12, case: /[a-z]/.test(p) && /[A-Z]/.test(p), num: /[0-9]/.test(p), sym: /[^A-Za-z0-9]/.test(p) };
      $$("li", list).forEach(li => li.classList.toggle("ok", !!ok[li.dataset.rule]));
    };
    input.addEventListener("input", upd); upd();
  }
  ["setupPass", "codePass", "herePass"].forEach(wireRules);
  const msg = (id, text, ok) => { const el = $("#" + id); if (!el) return; el.textContent = text || ""; el.hidden = !text; el.classList.toggle("ok", !!ok); };

  /* ---------- table ---------- */
  function visibleUsers() {
    const q = state.search.trim().toLowerCase();
    let list = state.users.filter(u => {
      const clients = u.online ? u.clients || [] : [lastClientLabel(u.lastClient)];
      if (state.filter === "online" && !u.online) return false;
      if (state.filter === "desktop" && !clients.includes("Desktop app")) return false;
      if (state.filter === "chrome" && !clients.includes("Chrome")) return false;
      if (state.filter === "premium" && u.plan !== "premium") return false;
      if (state.filter === "basic" && u.plan === "premium") return false;
      if (!q) return true;
      return [u.name, u.email, u.ip, u.computerName, u.mac, u.city, u.country, u.meetingCode, u.plan].some(v => String(v || "").toLowerCase().includes(q));
    });
    const t = u => (u.lastSeenAt ? new Date(u.lastSeenAt).getTime() : 0);
    if (state.sort === "name") list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    else if (state.sort === "seen-asc") list.sort((a, b) => t(a) - t(b));
    else list.sort((a, b) => (b.online - a.online) || (t(b) - t(a)));
    return list;
  }

  // Premium (with days left and end date) or Basic; the two admin accounts are not limited at all
  function planCell(u) {
    if (u.planAdmin) return '<span class="pill">Admin</span>';
    if (u.plan === "premium") {
      const d = u.daysLeft, end = u.premiumUntil ? new Date(u.premiumUntil).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
      return `<span class="pill live">Premium</span><br><small class="muted">${d} day${d === 1 ? "" : "s"} left · until ${esc(end)}</small>`;
    }
    return u.planStatus === "expired" || u.planStatus === "cancelled" ? `<span class="muted">Basic</span><br><small class="muted">Premium ${esc(u.planStatus)}</small>` : '<span class="muted">Basic</span>';
  }

  function row(u) {
    const clients = u.online && (u.clients || []).length ? u.clients.map(badge).join("") : (u.lastClient ? `<span class="muted small">${esc(lastClientLabel(u.lastClient))} (last)</span>` : dash);
    const mac = u.mac ? `<span class="mono">${esc(u.mac)}</span>` : (u.online && !(u.clients || []).includes("Desktop app") ? '<span class="admin-dash" title="Browsers cannot read MAC addresses">— (browser)</span>' : dash);
    return `<tr data-id="${esc(u.id)}"${u.id === state.selected ? ' class="selected"' : ""}>
      <td><div class="admin-user"><span class="avatar">${esc(initials(u.name))}</span><div><b>${esc(u.name || "—")}${u.suspended ? ' <span class="pill danger-pill">Suspended</span>' : ""}${u.role === "restricted" ? ' <span class="pill scheduled">Restricted</span>' : ""}</b><small>${esc(u.email)}</small></div></div></td>
      <td><span class="admin-status ${u.online ? "" : "off"}"><span class="status-dot ${u.online ? "on" : ""}"></span>${u.online ? "Online" : "Offline"}</span>${u.connections > 1 ? ` <span class="pill">${u.connections} open</span>` : ""}</td>
      <td>${planCell(u)}</td>
      <td><div class="admin-clients">${clients}</div></td>
      <td>${u.ip ? `<span class="mono">${esc(u.ip)}</span>` : dash}</td>
      <td>${place(u) ? esc(place(u)) + srcTag(u.locSource) : dash}</td>
      <td>${mac}</td>
      <td>${u.computerName ? esc(u.computerName) : dash}</td>
      <td>${u.meetingCode ? `<span class="pill live">${esc(u.meetingCode)}</span>` : dash}</td>
      <td title="${esc(when(u.lastSeenAt))}">${u.online ? '<span class="admin-active">active now</span>' : esc(ago(u.lastSeenAt))}</td>
    </tr>`;
  }

  function render() {
    const list = visibleUsers();
    $("#adminCount").textContent = `${list.length} of ${state.users.length} users`;
    $("#adminRows").innerHTML = list.length ? list.map(row).join("")
      : `<tr><td colspan="10"><div class="empty-state admin-empty"><svg class="ic"><use href="#i-users"/></svg><b>${state.users.length ? "No users match" : "No users yet"}</b><span>${state.users.length ? "Change the search or the filter." : "Accounts appear here after they sign up."}</span></div></td></tr>`;
  }

  async function load() {
    try {
      const b = await api("/api/admin/users");
      state.users = Array.isArray(b.users) ? b.users : [];
      const st = b.stats || {};
      $("#statUsers").textContent = st.total ?? state.users.length;
      $("#statOnline").textContent = st.online ?? state.users.filter(u => u.online).length;
      $("#statDesktop").textContent = st.desktop ?? 0;
      $("#statBrowser").textContent = st.browser ?? 0;
      state.loadedAt = Date.now();
      $("#adminUpdated").innerHTML = '<span class="status-dot on"></span>Live';
      // redraw only when something really changed (online users' "last seen" moves every heartbeat - not a change)
      const sig = JSON.stringify(state.users.map(u => ({ ...u, lastSeenAt: u.online ? 0 : u.lastSeenAt }))) + JSON.stringify(st);
      if (sig !== state.sig) { state.sig = sig; render(); }
    } catch (e) {
      if (e.status === 401) return signedOut("Your admin session has ended. Please sign in again.");
      $("#adminUpdated").innerHTML = '<span class="status-dot"></span>Could not refresh · retrying';
    }
  }

  /* ---------- detail panel ---------- */
  function connCard(c) {
    const items = [
      ["IP address", c.ip ? `<span class="mono">${esc(c.ip)}</span>${c.sameNetworkAsServer ? ' <span class="muted small">(same network as the server)</span>' : ""}` : "—"],
      ["Place", (place(c) ? esc(place(c)) + srcTag(c.locSource) : "—") + (c.locSource === "gps" && c.locAccuracy ? ` <span class="muted small">±${esc(fmtAcc(c.locAccuracy))}</span>` : "")],
      ...(c.client === "desktop-app" ? [
        ["MAC address", c.mac ? `<span class="mono">${esc(c.mac)}</span>${c.adapter ? ` <span class="muted">(${esc(c.adapter)})</span>` : ""}` : "—"],
        ["Other adapters", c.otherMacs && c.otherMacs.length ? c.otherMacs.map(m => `<span class="mono">${esc(m)}</span>`).join("<br>") : "—"],
        ["Local IP", c.localIp ? `<span class="mono">${esc(c.localIp)}</span>` : "—"],
        ["Computer", esc(c.computerName || "—")],
        ["Windows", esc(c.windowsVersion || "—")],
        ["App version", esc(c.appVersion || "—")]
      ] : [["MAC address", '<span class="admin-dash">— (browser)</span>']]),
      ["Page", esc(c.page || "—") + (c.meetingCode ? ` · meeting <b>${esc(c.meetingCode)}</b>` : "")],
      ["Connected", esc(when(c.connectedAt))],
      [c.open ? "Status" : "Disconnected", esc(c.open ? "active now" : when(c.disconnectedAt) + (c.endReason ? " · " + c.endReason.replace("-", " ") : ""))]
    ];
    return `<div class="conn ${c.open ? "open" : ""}">
      <div class="conn-top">${badge(c.clientLabel || "Browser")}${c.open ? '<span class="pill live">Live now</span>' : '<span class="pill ended">Closed</span>'}<small>${esc(ago(c.open ? c.connectedAt : c.disconnectedAt))}</small></div>
      <dl>${items.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
    </div>`;
  }

  async function loadDetail(id, first) {
    const body = $("#adminPanelBody");
    if (first) body.innerHTML = '<div class="empty-state"><span class="skeleton" style="width:240px;height:14px"></span><span class="skeleton" style="width:180px;height:14px"></span></div>';
    try {
      const b = await api("/api/admin/users/" + encodeURIComponent(id));
      if (state.selected !== id) return;
      const u = b.user || {}, list = Array.isArray(b.connections) ? b.connections : [];
      $("#adminPanelName").textContent = u.name || "—";
      $("#adminPanelEmail").textContent = u.email || "";
      $("#adminPanelAvatar").textContent = initials(u.name);
      const open = list.filter(c => c.open), past = list.filter(c => !c.open);
      const html = `
        <div class="admin-kv">
          <div><span>Status</span><b><span class="status-dot ${u.online ? "on" : ""}"></span> ${u.online ? "Online" : "Offline"}</b></div>
          <div><span>Last seen</span><b>${esc(u.online ? "now" : ago(u.lastSeenAt))}</b></div>
          <div><span>IP address</span><b class="mono">${esc(u.ip || "—")}</b></div>
          <div><span>City / country</span><b>${place(u) ? esc(place(u)) + srcTag(u.locSource) : "—"}</b></div>
          <div><span>MAC address</span><b class="mono">${esc(u.mac || "—")}</b></div>
          <div><span>Computer</span><b>${esc(u.computerName || "—")}</b></div>
          <div><span>Meetings used</span><b>${u.meetingsLimit ? `${Number(u.meetingsUsed) || 0} of ${u.meetingsLimit}` : "No limit (" + (u.planAdmin ? "admin" : "Premium") + ")"}</b></div>
        </div>
        ${u.meetingsLimit ? `<div class="row mt"><button class="btn btn-outline btn-sm" type="button" data-reset-meetings="${esc(u.id)}" ${u.meetingsUsed ? "" : "disabled"}>Reset meeting limit</button><span class="muted small">${u.meetingsUsed ? "Lets this account join " + u.meetingsLimit + " new meetings again." : "Nothing used yet."}</span></div>` : ""}
        <h4 class="admin-section-title">Current connections (${open.length})</h4>
        <div class="conn-list">${open.length ? open.map(connCard).join("") : '<p class="muted small">No open CloudDesk page right now.</p>'}</div>
        <h4 class="admin-section-title mt">History (${past.length})</h4>
        <div class="conn-list">${past.length ? past.map(connCard).join("") : '<p class="muted small">No closed connections in the last 30 days.</p>'}</div>
        <p class="small subtle mt">"Precise" places come from the device's location (the person allowed it); "approx." places are worked out from the IP address and can be off by a city, because internet providers route through their nearest hub. Windows can use a random MAC address for Wi-Fi ("Random hardware addresses"), so the computer name is shown as well.</p>`;
      const plain = html.replace(/\d+ (s|min|h) ago|just now|yesterday|\d+ days ago/g, "");
      if (first || plain !== state.detailSig) {
        const top = body.scrollTop;
        state.detailSig = plain;
        body.innerHTML = html;
        if (!first) body.scrollTop = top;
      }
    } catch (e) {
      if (e.status === 401) { closePanel(); return signedOut("Your admin session has ended. Please sign in again."); }
      if (e.status === 404) { closePanel(); load(); return; }
      body.innerHTML = `<p class="muted">${esc(e.message || "Could not load this user.")}</p>`;
    }
  }
  function openPanel(id) {
    state.selected = id;
    const u = state.users.find(x => x.id === id) || {};
    $("#adminPanelName").textContent = u.name || "User";
    $("#adminPanelEmail").textContent = u.email || "";
    $("#adminPanelAvatar").textContent = initials(u.name);
    $("#adminPanel").classList.add("open");
    $("#adminPanel").setAttribute("aria-hidden", "false");
    $("#adminScrim").hidden = false;
    render();
    loadDetail(id, true);
    clearInterval(state.detailTimer);
    state.detailTimer = setInterval(() => { if (state.selected) loadDetail(state.selected, false); }, REFRESH_MS);
  }
  function closePanel() {
    state.selected = "";
    clearInterval(state.detailTimer);
    $("#adminPanel").classList.remove("open");
    $("#adminPanel").setAttribute("aria-hidden", "true");
    $("#adminScrim").hidden = true;
    render();
  }

  /* ---------- events ---------- */
  $("#adminRows").addEventListener("click", e => { const tr = e.target.closest("tr[data-id]"); if (tr) openPanel(tr.dataset.id); });
  $("#adminPanelClose").addEventListener("click", closePanel);
  $("#adminScrim").addEventListener("click", closePanel);
  document.addEventListener("keydown", e => { if (e.key === "Escape" && state.selected) closePanel(); });
  $("#adminSearch").addEventListener("input", e => { state.search = e.target.value; render(); });
  $("#adminSort").addEventListener("change", e => { state.sort = e.target.value; render(); });
  $$(".admin-filters button").forEach(b => b.addEventListener("click", () => {
    state.filter = b.dataset.filter;
    $$(".admin-filters button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    render();
  }));


  /* ---------- 2.2.2: the browser must not fill the admin form with a normal CloudDesk login ----------
     The admin page is on the same site as the user login, so Chrome / Edge / the app offered the saved USER email and
     password here, which are always wrong for the admin account (and 5 wrong tries lock admin sign-in). Fields marked
     data-noautofill ask the browser not to fill them (autocomplete off / new-password), and anything the browser
     still puts in before the person types is cleared. */
  $$("input[data-noautofill]").forEach(inp => {
    let typed = false;
    inp.addEventListener("keydown", () => { typed = true; });
    inp.addEventListener("input", e => { if (e.inputType && e.inputType !== "insertReplacementText") typed = true; });   // autofill sends no inputType
    inp.addEventListener("paste", () => { typed = true; });
    [150, 600, 1500].forEach(ms => setTimeout(() => { if (!typed) inp.value = ""; }, ms));
  });
  // show / hide password (eye button)
  $$(".pw-field .eye").forEach(btn => btn.addEventListener("click", () => {
    const inp = btn.parentElement.querySelector("input");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    btn.classList.toggle("on", show); btn.setAttribute("aria-pressed", String(show));
    btn.title = btn.ariaLabel = show ? "Hide password" : "Show password";
    inp.focus();
  }));

  /* ---------- signed out / signed in ---------- */
  let expiryTimer = null;
  function view(name) {
    $$("#adminAuth [data-pane]").forEach(v => { v.hidden = v.dataset.pane !== name; });
    const first = $(`#adminAuth [data-pane="${name}"] input`);
    if (first) setTimeout(() => first.focus(), 0);
  }
  function signedOut(text) {
    clearInterval(state.timer); state.timer = null; clearTimeout(expiryTimer);
    if (state.selected) closePanel();
    closeModals();
    setAdminToken(""); state.admin = null; state.users = []; state.sig = ""; state.detailSig = ""; render();
    app.hidden = true; $("#adminMenu").hidden = true;
    $("#adminAuth").hidden = false;
    $("#loginPass").value = "";
    view("login");
    msg("loginMsg", text || "");
  }
  function signedIn(b) {
    if (b.token) setAdminToken(b.token);
    state.admin = b.admin || state.admin;
    const a = state.admin || {};
    $("#adminAuth").hidden = true;
    app.hidden = false;
    $("#adminMenu").hidden = false;
    $("#adminAvatar").textContent = initials(a.name || a.username);
    $("#adminMeName").textContent = a.name || a.username || "Admin";
    $("#adminMenuName").textContent = a.name || a.username || "Admin";
    $("#adminMenuUser").textContent = "@" + (a.username || "admin") + " · " + (a.roleLabel || "Administrator");
    clearInterval(state.timer);
    load();
    state.timer = setInterval(load, REFRESH_MS);
    clearTimeout(expiryTimer);
    let exp = b.expiresAt ? new Date(b.expiresAt).getTime() : 0;
    if (!exp) { try { exp = JSON.parse(atob(adminToken().split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000; } catch {} }
    // setTimeout cannot wait longer than ~24.8 days: a later end is checked again then
    const MAX_WAIT = 2147483000;
    const arm = () => { const left = exp - Date.now(); expiryTimer = left > MAX_WAIT ? setTimeout(arm, MAX_WAIT) : setTimeout(() => signedOut("Your admin session has ended. Please sign in again."), Math.max(0, left)); };
    if (exp) arm();
  }

  $$("[data-go]").forEach(b => b.addEventListener("click", async () => {
    const to = b.dataset.go;
    msg("loginMsg", ""); msg("forgotMsg", ""); msg("codeMsg", ""); msg("hereMsg", "");
    if (to === "forgot") {
      try { state.status = await api("/api/admin/status"); } catch {}
      $("#resetHereBox").hidden = !(state.status && state.status.canResetHere);
      $("#forgotForm").hidden = !(state.status && state.status.mailReady);
      $("#forgotIntro").textContent = state.status && state.status.mailReady
        ? "Enter the admin username or the admin email. A 6-digit code is sent to the admin email."
        : "Email (Gmail) is not set up in backend/.env, so no code can be sent." + (state.status && state.status.canResetHere ? "" : " Open http://localhost:3000/admin on the server computer to set a new password.");
    }
    view(to);
  }));

  async function submit(form, btnId, msgId, fn) {
    const btn = $("#" + btnId);
    btn.disabled = true; msg(msgId, "");
    try { await fn(); }
    catch (e) {
      msg(msgId, e.message || "Could not reach the CloudDesk server.");
      if (e.code === "ADMIN_LOCKED" && e.body && e.body.lockedUntil) {
        setTimeout(() => { btn.disabled = false; }, Math.max(1000, new Date(e.body.lockedUntil).getTime() - Date.now()));
        return;
      }
    }
    btn.disabled = false;
  }
  const same = (a, b) => $("#" + a).value === $("#" + b).value;

  $("#setupForm").addEventListener("submit", e => { e.preventDefault(); submit(e.target, "setupBtn", "setupMsg", async () => {
    if (!$("#setupUser").value.trim() || !$("#setupPass").value) throw new Error("Fill in the username and the password.");
    if (!same("setupPass", "setupPass2")) throw new Error("The two passwords are not the same.");
    const b = await api("/api/admin/setup", "POST", { username: $("#setupUser").value.trim(), name: $("#setupName").value.trim(), email: $("#setupEmail").value.trim(), password: $("#setupPass").value });
    $("#setupForm").reset();
    state.status = { ...(state.status || {}), adminExists: true, canSetup: false };
    signedIn(b);
    toast(`Admin account created. Next time sign in with the username "${(b.admin && b.admin.username) || ""}"${b.admin && b.admin.email ? " (or " + b.admin.email + ")" : ""} and this password.`, "success");
  }); });

  $("#loginForm").addEventListener("submit", e => { e.preventDefault(); submit(e.target, "loginBtn", "loginMsg", async () => {
    if (!$("#loginUser").value.trim() || !$("#loginPass").value) throw new Error("Enter the admin username (or email) and the admin password.");
    try {
      const b = await api("/api/admin/login", "POST", { username: $("#loginUser").value.trim(), password: $("#loginPass").value });
      $("#loginPass").value = "";
      signedIn(b);
    } catch (err) { $("#loginPass").value = ""; $("#loginPass").focus(); throw err; }
  }); });

  $("#forgotForm").addEventListener("submit", e => { e.preventDefault(); submit(e.target, "forgotBtn", "forgotMsg", async () => {
    if (!$("#forgotWho").value.trim()) throw new Error("Enter the admin username or email.");
    const b = await api("/api/admin/forgot", "POST", { who: $("#forgotWho").value.trim() });
    view("code");
    msg("codeMsg", b.message, true);
  }); });

  $("#codeForm").addEventListener("submit", e => { e.preventDefault(); submit(e.target, "codeBtn", "codeMsg", async () => {
    if (!same("codePass", "codePass2")) throw new Error("The two passwords are not the same.");
    const b = await api("/api/admin/reset", "POST", { code: $("#codeInput").value.trim(), newPassword: $("#codePass").value });
    $("#codeForm").reset();
    signedIn(b);
    toast("New password saved.", "success");
  }); });

  $("#hereForm").addEventListener("submit", e => { e.preventDefault(); submit(e.target, "hereBtn", "hereMsg", async () => {
    if (!same("herePass", "herePass2")) throw new Error("The two passwords are not the same.");
    const b = await api("/api/admin/reset-here", "POST", { newPassword: $("#herePass").value, username: $("#hereUser").value.trim(), email: $("#hereEmail").value.trim() });
    $("#hereForm").reset();
    signedIn(b);
    toast("New password saved.", "success");
  }); });

  /* ---------- admin menu ---------- */
  const menuBtn = $("#adminMenuBtn"), menu = $("#adminMenuList");
  const closeMenu = () => { menu.hidden = true; menuBtn.setAttribute("aria-expanded", "false"); };
  menuBtn.addEventListener("click", e => { e.stopPropagation(); menu.hidden = !menu.hidden; menuBtn.setAttribute("aria-expanded", String(!menu.hidden)); });
  document.addEventListener("click", e => { if (!e.target.closest("#adminMenu")) closeMenu(); });
  $("#adminSignOutBtn").addEventListener("click", async () => {
    closeMenu();
    try { await api("/api/admin/logout", "POST", {}); } catch {}
    signedOut("");
    msg("loginMsg", "You are signed out.", true);
  });

  /* ---------- modals ---------- */
  function openModal(id) { $("#" + id).hidden = false; const f = $(`#${id} input`); if (f) setTimeout(() => f.focus(), 0); }
  function closeModals() { $$(".modal").forEach(m => { m.hidden = true; }); }
  $$("[data-close-modal]").forEach(b => b.addEventListener("click", closeModals));
  $$(".modal").forEach(m => m.addEventListener("click", e => { if (e.target === m) closeModals(); }));
  document.addEventListener("keydown", e => { if (e.key === "Escape") closeModals(); });

  $("#adminAccountBtn").addEventListener("click", () => {
    closeMenu();
    const a = state.admin || {};
    $("#accountForm").reset();
    $("#accName").value = a.name || ""; $("#accUser").value = a.username || ""; $("#accEmail").value = a.email || "";
    msg("accountMsg", "");
    openModal("accountModal");
  });
  $("#accountForm").addEventListener("submit", e => { e.preventDefault(); submit(e.target, "accountSave", "accountMsg", async () => {
    if (!$("#accCurrent").value) throw new Error("Enter your current password to save.");
    if ($("#accNew").value && !same("accNew", "accNew2")) throw new Error("The two new passwords are not the same.");
    const b = await api("/api/admin/account", "POST", { currentPassword: $("#accCurrent").value, name: $("#accName").value.trim(), username: $("#accUser").value.trim(), email: $("#accEmail").value.trim(), newPassword: $("#accNew").value });
    signedIn(b);
    closeModals();
    toast("Account settings saved.", "success");
  }); });

  /* ---------- reset a Basic account's meeting limit ---------- */
  $("#adminPanelBody").addEventListener("click", e => {
    const btn = e.target.closest("[data-reset-meetings]");
    if (!btn) return;
    const u = state.users.find(x => x.id === btn.dataset.resetMeetings) || {};
    $("#resetText").textContent = `${u.name || "This user"} (${u.email || ""}) has used ${Number(u.meetingsUsed) || 0} of ${u.meetingsLimit || 3} meetings. After the reset the count starts again from 0. The reset and your reason are saved in the audit log.`;
    $("#resetReason").value = ""; $("#resetOk").disabled = true; msg("resetMsg", "");
    $("#resetOk").dataset.id = btn.dataset.resetMeetings;
    openModal("resetModal");
  });
  $("#resetReason").addEventListener("input", e => { $("#resetOk").disabled = e.target.value.trim().length < 3; });
  $("#resetOk").addEventListener("click", async () => {
    const id = $("#resetOk").dataset.id, btn = $("#resetOk");
    btn.disabled = true;
    try {
      await api("/api/admin/users/" + encodeURIComponent(id) + "/reset-meetings", "POST", { reason: $("#resetReason").value.trim() });
      closeModals();
      toast("Meeting limit reset.", "success");
      load();
      if (state.selected === id) loadDetail(id, false);
    } catch (err) {
      if (err.status === 401) return signedOut("Your admin session has ended. Please sign in again.");
      msg("resetMsg", err.message || "Could not reset the meeting limit."); btn.disabled = false;
    }
  });

  /* ---------- delete a user ---------- */
  $("#adminDeleteBtn").addEventListener("click", () => {
    const u = state.users.find(x => x.id === state.selected);
    if (!u) return;
    $("#deleteText").textContent = `${u.name || "This user"} (${u.email}) will be deleted from the database for good: the account, its online history, its meetings history and the meetings it created. This cannot be undone.`;
    $("#deleteConfirm").value = ""; $("#deleteOk").disabled = true; msg("deleteMsg", "");
    $("#deleteOk").dataset.id = u.id;
    openModal("deleteModal");
  });
  $("#deleteConfirm").addEventListener("input", e => { $("#deleteOk").disabled = e.target.value.trim().toUpperCase() !== "DELETE"; });
  $("#deleteOk").addEventListener("click", async () => {
    const id = $("#deleteOk").dataset.id, btn = $("#deleteOk");
    btn.disabled = true;
    try {
      const b = await api("/api/admin/users/" + encodeURIComponent(id), "DELETE");
      closeModals(); closePanel();
      state.users = state.users.filter(x => x.id !== id); render();
      toast(`${b.deleted && b.deleted.user ? b.deleted.user : "User"} deleted.`, "success");
      load();
    } catch (err) {
      if (err.status === 401) return signedOut("Your admin session has ended. Please sign in again.");
      msg("deleteMsg", err.message || "Could not delete this user."); btn.disabled = false;
    }
  });

  /* ---------- start ---------- */
  if (!userLoginToken()) { leaveAdmin("login.html"); return; }
  view("loading");
  $("#adminAuth").hidden = false;
  api("/api/admin/status").then(async st => {
    state.status = st;
    if (!st.adminExists) return view(st.canSetup ? "setup" : "nosetup");
    if (adminToken()) {
      try { const b = await api("/api/admin/me"); return signedIn({ admin: b.admin }); }
      catch { setAdminToken(""); }
    }
    view("login");
  }).catch(() => { view("login"); msg("loginMsg", "Could not reach the CloudDesk server."); });
})();
