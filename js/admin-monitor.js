/* CloudDesk 2.3.0 - admin console sections (admin.html, next to js/admin.js which handles sign-in and users):
   Dashboard Overview (extra counters), Live Meeting Monitoring, System Data & Security, Audit Logs (Meeting Recordings removed in 2.4.0).
   Uses the same admin session (localStorage "clouddesk-admin-token"). Every action is checked again by the server
   (admin session + role permission); this page only hides what the role cannot use.

   Live monitoring: "Request live view" asks every participant of the meeting. When ALL allowed, this page opens one
   receive-only VIDEO connection per participant (no audio part at all) directly to their browsers. A refusal, a
   withdrawal ("Stop admin view" in the meeting), someone joining or leaving ends it at once and the video is closed. */
(() => {
  const app = document.getElementById("adminApp");
  if (!app) return;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const initials = n => String(n || "?").trim().split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase() || "?";
  const when = t => (t ? new Date(t).toLocaleString() : "—");
  const dur = s => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };
  const size = b => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + " GB" : b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : b >= 1024 ? Math.round(b / 1024) + " KB" : (b || 0) + " B");
  const token = () => { try { return localStorage.getItem("clouddesk-admin-token") || sessionStorage.getItem("clouddesk-admin-token") || ""; } catch { return ""; } };
  const userAuth = () => { try { const t = sessionStorage.getItem("clouddesk-token") || localStorage.getItem("clouddesk-token") || ""; return t ? { Authorization: "Bearer " + t } : {}; } catch { return {}; } };   // the admin account's CloudDesk login (checked by the server)

  function toast(text, kind) {
    const box = $("#toasts"); if (!box) return;
    const t = document.createElement("div");
    t.className = "toast" + (kind ? " " + kind : ""); t.textContent = text;
    box.appendChild(t);
    setTimeout(() => { t.classList.add("hide"); setTimeout(() => t.remove(), 400); }, 3800);
  }
  async function api(path, method = "GET", data, opts = {}) {
    const headers = { ...userAuth(), "X-Admin-Token": token() };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const r = await fetch(path, { method, headers, body: data !== undefined ? JSON.stringify(data) : undefined, cache: "no-store", keepalive: !!opts.keepalive });
    if (opts.blob && r.ok) return r.blob();
    const body = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(body.message || "Request failed"); e.status = r.status; e.code = body.code || ""; throw e; }
    return body;
  }

  const S = { on: false, perms: new Set(), view: "overview", timers: [], meetings: [], ended: [], mfilter: "active", msearch: "", mpage: 1, mpages: 1, mpageSize: 24, mtotal: 0, mactive: 0, mended: 0, views: new Map(),
    mtab: "live", all: [], allSearch: "", meetCode: "", meetTimer: null, userId: "", recs: [], rfilter: "all", rsearch: "", sfilter: "active", ssearch: "", stab: "info", rtc: null, armed: "" };
  const can = p => S.perms.has(p);

  /* ---------------- navigation ---------------- */
  const VIEWS = ["overview", "monitoring", "system", "audit", "payments"];   // 2.4.0: Meeting Recordings removed; 2.6.0: payments (js/admin-payments.js)
  function clearTimers() { S.timers.forEach(clearInterval); S.timers = []; }
  function every(ms, fn) { fn(); S.timers.push(setInterval(fn, ms)); }
  function show(view, anchor) {
    if (!VIEWS.includes(view)) view = "overview";
    const btn = $(`#adminNav [data-view="${view}"]`);
    if (!btn || btn.hidden) view = "overview";
    S.view = view;
    $$("#adminNav [data-view]").forEach(b => { if (b.dataset.view === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); });
    $$(".admin-view").forEach(p => { p.hidden = p.dataset.panel !== view; });
    if (location.hash.slice(1) !== view) history.replaceState(null, "", "#" + view);
    clearTimers();
    if (view === "overview") every(8000, loadOverview);
    if (view === "monitoring") { if (S.mtab === "all") every(10000, loadAllMeetings); else every(3000, loadMeetings); }
    if (view === "system") { if (anchor) S.stab = anchor; showTab(S.stab); }
    if (view === "audit") every(10000, loadAudit);
    if (view === "payments") window.dispatchEvent(new CustomEvent("clouddesk-admin-payments"));   // 2.6.0: js/admin-payments.js
    window.scrollTo({ top: 0 });
  }
  $$("#adminNav [data-view]").forEach(b => b.addEventListener("click", () => show(b.dataset.view)));
  document.addEventListener("click", e => { const g = e.target.closest("[data-goto]"); if (g && S.on) show(g.dataset.goto, g.dataset.anchor); });
  window.addEventListener("hashchange", () => { if (S.on && location.hash.slice(1) !== S.view) show(location.hash.slice(1)); });

  async function start() {
    if (S.on) return;
    S.on = true;
    try { const b = await api("/api/admin/me"); S.perms = new Set((b.admin && b.admin.permissions) || []); } catch { S.perms = new Set(); }
    $$("[data-perm]").forEach(el => { el.hidden = !can(el.dataset.perm); });
    show(location.hash.slice(1) || "overview");
  }
  function stop() {
    if (!S.on) return;
    S.on = false;
    clearTimers();
    for (const v of S.views.values()) closeView(v, false);
    S.views.clear();
    closeMeeting();
    renderViews();
  }
  new MutationObserver(() => (app.hidden ? stop() : start())).observe(app, { attributes: true, attributeFilter: ["hidden"] });
  if (!app.hidden) start();
  window.addEventListener("pagehide", () => { for (const v of S.views.values()) if (v.status === "pending" || v.status === "active") api(`/api/admin/monitor/${v.id}/stop`, "POST", {}, { keepalive: true }).catch(() => {}); });

  /* ---------------- Super Admin dashboard ---------------- */
  const actLabel = a => String(a || "").replace(/[._]/g, " ");
  const bad = a => (/failed|denied|refused|suspend|revoke|removed|ended_by_admin/.test(a) ? " is-bad" : "");
  const feed = list => list.length ? list.map(l => `<li><span class="log-act a-${esc(String(l.action).split(".")[0])}${bad(l.action)}">${esc(actLabel(l.action))}</span><span class="sa-feed-who">${esc(l.actorName || l.actorType || "")}${l.targetId ? ` · <span class="mono">${esc(l.targetId)}</span>` : ""}</span><time>${esc(when(l.at))}</time></li>`).join("") : '<li class="muted small">Nothing yet.</li>';
  async function loadOverview() {
    try {
      const b = await api("/api/admin/overview");
      const tile = (label, value, sub, cls, go) => `<button type="button" class="card sa-tile ${cls || ""}"${go ? ` data-goto="${go}"` : ""}><span class="muted">${esc(label)}</span><strong>${value}</strong><small class="muted">${sub || ""}</small></button>`;
      const st = b.storage || {};
      $("#saTiles").innerHTML = [
        tile("Registered users", b.users.total, `${b.users.suspended} suspended · ${b.users.restricted} restricted`),
        tile("Online now", b.users.online, "users with an open page", "is-green"),
        tile("Active meetings", b.meetings.active, `${b.meetings.participantsNow} people in meetings`, "is-green", can("meetings.view") ? "monitoring" : ""),
        tile("Total meetings", b.meetings.total, "created on this server", "", can("meetings.view") ? "monitoring" : ""),
        tile("Server & database", b.health.databaseOk ? "Healthy" : "Problem", `database ${esc(b.health.database)} · up ${dur(b.health.uptimeSeconds)}`, b.health.databaseOk ? "is-green" : "is-red", can("system.view") ? "system" : ""),
        tile("Storage used", size(st.reportsBytes || 0), `activity reports${st.disk ? " · " + size(st.disk.freeBytes) + " free" : ""}`),
        tile("Security events (24 h)", b.security.last24h, "failed logins, refusals, revocations, removals", b.security.last24h ? "is-amber" : "", can("logs.view") ? "audit" : "")
      ].join("");
      $("#saSecurity").innerHTML = feed(b.security.recent || []);
      $("#saActivity").innerHTML = feed(b.adminActivity || []);
      navCount(b.meetings.active);
    } catch (e) { if (e.status !== 401) $("#saTiles").innerHTML = `<div class="empty-state admin-empty"><b>Could not load the overview</b><span>${esc(e.message)}</span></div>`; }
  }
  function navCount(n) { const b = $("#navLiveCount"); if (b) { b.hidden = !n; b.textContent = n; } }

  /* ================= LIVE MEETING MONITORING (2.4.0) =================
     Discovery: the server searches and filters ALL running meetings and returns them page by page (no fixed number of
     meetings anywhere; the page size only decides how many cards are drawn at once). The list refreshes every 3 s.
     Live view: one panel per meeting the admin opened, always THREE views side by side:
       Camera 1 | Camera 2 | System view (screen share / Desktop Access / Chrome Access that is already being shared),
     with a CHROME VIEW or DESKTOP VIEW label decided by the server from the sharing participant's real client.
     Video is only received for the meetings opened here, never for the whole list. */
  const icon = (on, onIc, offIc, label) => `<span class="mstate ${on === null ? "unknown" : on ? "on" : "off"}" title="${esc(label)}: ${on === null ? "not reported yet" : on ? "on" : "off"}"><svg class="ic"><use href="#${on === false ? offIc : onIc}"/></svg><span class="sr-only">${esc(label)} ${on === null ? "unknown" : on ? "on" : "off"}</span></span>`;
  const clientTag = p => p.clientType === "desktop-app" ? '<span class="src-tag is-desk">Desktop app</span>' : p.clientType === "browser" ? `<span class="src-tag is-chrome">${esc(p.client || "Browser")}</span>` : "";
  function permText(m) {
    const mon = m.monitor;
    if (!mon) return m.availability === "unavailable" ? `<span class="perm perm-no">Unavailable</span> <span class="small muted">${esc(m.availabilityReason)}</span>` : '<span class="perm">Not requested</span>';
    const ok = mon.participants.filter(p => p.consent === "granted").length;
    if (mon.status === "pending") return `<span class="perm perm-wait">Waiting for consent · ${ok} of ${mon.participants.length} allowed</span>`;
    if (mon.status === "active") return '<span class="perm perm-live"><span class="status-dot on"></span>Live</span>';
    return `<span class="perm perm-no">${esc(mon.status)}</span>`;
  }
  function meetingCard(m) {
    const v = m.monitor && S.views.get(m.monitor.id);
    const status = m.availability === "unavailable" ? "unavailable" : "active";
    let action;
    if (!m.monitor) action = `<button class="btn btn-primary btn-sm" type="button" data-mon-request="${esc(m.code)}"${m.availability === "unavailable" ? " disabled" : ""}><svg class="ic"><use href="#i-cam"/></svg>Open live views</button>`;
    else if (v) action = `<button class="btn btn-outline btn-sm" type="button" data-mon-focus="${esc(m.monitor.id)}">Show live views</button><button class="btn btn-danger-outline btn-sm" type="button" data-mon-stop="${esc(m.monitor.id)}">${m.monitor.status === "pending" ? "Cancel request" : "Stop viewing"}</button>`;
    else action = `<button class="btn btn-outline btn-sm" type="button" data-mon-attach="${esc(m.monitor.id)}" data-code="${esc(m.code)}">Open live views</button><button class="btn btn-danger-outline btn-sm" type="button" data-mon-stop="${esc(m.monitor.id)}">Stop</button>`;
    const sv = m.systemView;
    return `<article class="mon-card is-${status}" data-code="${esc(m.code)}">
      <header><div><b class="mon-name">${esc(m.name || "Meeting")}</b><span class="mono mon-code">${esc(m.code)}</span></div>
        <span class="pill ${status === "active" ? "live" : "scheduled"}">${status === "active" ? "Active" : "Unavailable"}</span></header>
      <div class="mon-meta"><span><svg class="ic"><use href="#i-clock"/></svg><span data-started="${esc(m.startedAt)}">${dur(m.durationSeconds)}</span></span><span><svg class="ic"><use href="#i-users"/></svg>${m.participantCount} participant${m.participantCount === 1 ? "" : "s"}</span>${sv ? `<span class="pill">${esc(sv.label || "Sharing")} · ${esc(sv.ownerName)}</span>` : ""}</div>
      <ul class="mon-people">${m.participants.map(p => `<li><span class="avatar">${esc(initials(p.name))}</span><span class="mon-pname">${esc(p.name)}<small>${clientTag(p)}</small></span>${icon(p.cam, "i-cam", "i-camoff", "Camera")}${icon(p.mic, "i-mic", "i-micoff", "Microphone")}${icon(p.screen === null && !p.sys ? null : !!(p.screen || p.sys), "i-screen", "i-screen", "Sharing")}</li>`).join("")}</ul>
      <div class="mon-perm">${permText(m)}</div>
      <footer>${action}${can("meetings.view") ? `<button class="btn btn-outline btn-sm" type="button" data-meet-manage="${esc(m.code)}"><svg class="ic"><use href="#i-settings"/></svg>Manage</button>` : ""}</footer>
    </article>`;
  }
  function endedCard(e) {
    return `<article class="mon-card is-ended" data-code="${esc(e.code)}"><header><div><b class="mon-name">${esc(e.name || "Meeting")}</b><span class="mono mon-code">${esc(e.code)}</span></div><span class="pill ended">Ended</span></header>
      <div class="mon-meta"><span><svg class="ic"><use href="#i-clock"/></svg>${dur(e.durationSeconds)}</span><span>Ended ${esc(when(e.endedAt))}</span></div>
      ${(e.participants || []).length ? `<ul class="mon-people">${e.participants.map(p => `<li><span class="avatar">${esc(initials(p.name))}</span><span class="mon-pname">${esc(p.name)}</span></li>`).join("")}</ul>` : ""}
      <div class="mon-perm"><span class="perm">No live view possible</span></div></article>`;
  }
  function renderMeetings() {
    const items = S.meetings;
    const from = S.mtotal ? (S.mpage - 1) * S.mpageSize + 1 : 0, to = (S.mpage - 1) * S.mpageSize + items.length;
    $("#monCount").textContent = `${S.mactive} active · ${S.mended} ended${S.mtotal !== (S.mfilter === "ended" ? S.mended : S.mactive) || S.msearch ? ` · ${S.mtotal} match` : ""}`;
    $("#monGrid").innerHTML = items.length ? items.map(m => (m.status === "ended" ? endedCard(m) : meetingCard(m))).join("")
      : `<div class="empty-state admin-empty"><svg class="ic"><use href="#i-cam"/></svg><b>${S.mactive || S.mended ? "No meetings match" : "No meetings are running right now"}</b><span>${S.mactive || S.mended ? "Change the search or the filter." : "Meetings appear here as soon as someone joins one. This page refreshes by itself."}</span></div>`;
    const pager = $("#monPager");
    pager.hidden = S.mpages <= 1;
    $("#monPageInfo").textContent = `Showing ${from}–${to} of ${S.mtotal} · page ${S.mpage} of ${S.mpages}`;
    $("#monPrev").disabled = S.mpage <= 1; $("#monNext").disabled = S.mpage >= S.mpages;
  }
  let mseq = 0;
  async function loadMeetings() {
    const seq = ++mseq;
    try {
      const qs = new URLSearchParams({ page: S.mpage, pageSize: S.mpageSize, status: S.mfilter === "all" ? "all" : S.mfilter, q: S.msearch.trim() });
      const b = await api("/api/admin/monitor/meetings?" + qs);
      if (seq !== mseq) return;                                     // an older answer after a newer search: ignore it
      S.meetings = b.items || []; S.mpage = b.page; S.mpages = b.pages; S.mtotal = b.total; S.mactive = b.totalActive; S.mended = b.totalEnded;
      navCount(b.totalActive);
      $("#monUpdated").innerHTML = '<span class="status-dot on"></span>Live · updates every 3 s';
      renderMeetings();
    } catch (e) {
      if (e.status === 401) return;
      $("#monUpdated").innerHTML = '<span class="status-dot"></span>Could not refresh · retrying';
      if (!S.meetings.length) $("#monGrid").innerHTML = `<div class="empty-state admin-empty"><b>Could not load the meetings</b><span>${esc(e.message)}</span></div>`;
    }
  }
  setInterval(() => $$("#monGrid [data-started]").forEach(el => { el.textContent = dur((Date.now() - new Date(el.dataset.started)) / 1000); }), 1000);
  let mdeb = null;
  $("#monSearch").addEventListener("input", e => { S.msearch = e.target.value; S.mpage = 1; clearTimeout(mdeb); mdeb = setTimeout(loadMeetings, 250); });
  $$("[data-mfilter]").forEach(b => b.addEventListener("click", () => { S.mfilter = b.dataset.mfilter; S.mpage = 1; $$("[data-mfilter]").forEach(x => x.setAttribute("aria-pressed", String(x === b))); loadMeetings(); }));
  $("#monPrev").addEventListener("click", () => { if (S.mpage > 1) { S.mpage--; loadMeetings(); } });
  $("#monNext").addEventListener("click", () => { if (S.mpage < S.mpages) { S.mpage++; loadMeetings(); } });
  $("#monPageSize").addEventListener("change", e => { S.mpageSize = Number(e.target.value) || 24; S.mpage = 1; loadMeetings(); });

  $("#monGrid").addEventListener("click", async e => {
    const req = e.target.closest("[data-mon-request]"), st = e.target.closest("[data-mon-stop]"), at = e.target.closest("[data-mon-attach]"), fo = e.target.closest("[data-mon-focus]");
    if (req) {
      req.disabled = true;
      try {
        const b = await api("/api/admin/monitor/request", "POST", { code: req.dataset.monRequest });
        openView(b.monitor);
        toast("Every participant is asked to allow it. The views start only when all of them allowed it.", "success");
      } catch (err) { toast(err.message, "error"); }
      loadMeetings();
    }
    if (st) { const v = S.views.get(st.dataset.monStop); try { await api(`/api/admin/monitor/${st.dataset.monStop}/stop`, "POST", {}); } catch {} if (v) closeView(v, true); loadMeetings(); }
    if (at) { const m = S.meetings.find(x => x.code === at.dataset.code); if (m && m.monitor) openView(m.monitor); }
    if (fo) { const v = S.views.get(fo.dataset.monFocus); if (v) v.el.scrollIntoView({ behavior: "smooth", block: "center" }); }
  });

  /* ---------- live views: per meeting, per participant ONE receive-only video connection with two parts:
     [0] camera, [1] system view. No audio part exists at all (the server refuses any). ---------- */
  async function iceConfig() {
    if (S.rtc) return S.rtc;
    try { const b = await api("/api/admin/monitor/rtc-config"); S.rtc = { iceServers: b.iceServers || [] }; } catch { S.rtc = { iceServers: [] }; }
    return S.rtc;
  }
  const SOFT_VIEWS = 8;                                             // a hint for this browser's resources, not a meeting limit
  const slotHtml = (slot, title) => `<figure class="mon-tile" data-slot="${slot}">${slot === "sys" ? '<span class="mon-src-label" data-src-label>NOT SHARING</span>' : ""}<video autoplay playsinline muted></video><div class="mon-tile-off">Waiting…</div><figcaption><span class="mon-slot">${title}</span><b data-name></b><small data-src></small></figcaption></figure>`;
  function openView(mon) {
    if (S.views.has(mon.id)) return;
    if (S.views.size >= SOFT_VIEWS) toast(`${S.views.size} live views are open. Close the ones you no longer need to keep this browser fast.`, "warn");
    const el = document.createElement("article");
    el.className = "mon-view";
    el.dataset.monitor = mon.id; el.dataset.code = mon.roomCode;
    el.innerHTML = `<header><div><b>${esc(mon.meetingName || "Meeting")}</b> <span class="mono">${esc(mon.roomCode)}</span></div><span class="mon-view-state"></span><button class="icon-btn" type="button" aria-label="Stop and close this live view" data-view-close><svg class="ic"><use href="#i-x"/></svg></button></header>
      <div class="mon-tiles mon-three">${slotHtml("cam1", "Camera 1")}${slotHtml("cam2", "Camera 2")}${slotHtml("sys", "System view")}</div><p class="small muted mon-view-note"></p>`;
    const v = { id: mon.id, code: mon.roomCode, el, after: 0, status: mon.status, pcs: new Map(), streams: new Map(), mon, timer: null, busy: false };
    el.querySelector("[data-view-close]").addEventListener("click", async () => { try { await api(`/api/admin/monitor/${v.id}/stop`, "POST", {}); } catch {} closeView(v, true); loadMeetings(); });
    ["loadeddata", "resize"].forEach(ev => el.addEventListener(ev, () => renderSlots(v), true));   // picture arrived / changed size
    S.views.set(mon.id, v);
    $("#monViewGrid").append(el);
    renderViews();
    updateView(v, mon);
    v.timer = setInterval(() => pollView(v), 1000);
  }
  function renderViews() {
    const n = S.views.size;
    $("#monViews").hidden = !n;
    $("#monViewsCount").textContent = n;
  }
  function closeView(v, remove) {
    clearInterval(v.timer);
    for (const pc of v.pcs.values()) { try { pc.close(); } catch {} }
    v.pcs.clear(); v.streams.clear();
    v.el.querySelectorAll("video").forEach(vid => { vid.srcObject = null; });
    if (remove) { v.el.remove(); S.views.delete(v.id); renderViews(); }
  }
  function setVideo(fig, stream) {
    const vid = fig.querySelector("video");
    if (vid.srcObject !== stream) { vid.srcObject = stream || null; if (stream) vid.play().catch(() => {}); }
    const t = stream && stream.getVideoTracks()[0];
    return !!(t && t.readyState === "live" && !t.muted && vid.videoWidth > 0);
  }
  function tileState(fig, playing, offText, kind) {
    fig.classList.toggle("is-off", !playing);
    fig.dataset.state = playing ? "live" : kind;
    fig.querySelector(".mon-tile-off").textContent = playing ? "" : offText;
  }
  // draws the three views of one meeting from the server's state (names, camera on/off, who shares what)
  function renderSlots(v) {
    const mon = v.mon, active = mon.status === "active";
    const people = mon.participants;
    ["cam1", "cam2"].forEach((slot, i) => {
      const fig = v.el.querySelector(`[data-slot="${slot}"]`), p = people[i];
      fig.querySelector("[data-name]").textContent = p ? p.name : "—";
      fig.querySelector("[data-src]").textContent = p ? (p.clientType === "desktop-app" ? "Desktop app" : p.client || "") : "";
      fig.dataset.pid = p ? p.pid : "";
      if (!p) { setVideo(fig, null); return tileState(fig, false, "No second participant", "empty"); }
      if (!active) { setVideo(fig, null); return tileState(fig, false, mon.status === "pending" ? (p.consent === "granted" ? "Allowed · waiting for the others" : "Waiting for consent") : "View ended", mon.status); }
      const st = v.streams.get(p.pid) || {};
      const track = st.cam && st.cam.getVideoTracks()[0];
      // camera off -> clear to black AT ONCE (no frozen last frame, no refresh): go off as soon as the server says
      // cam=false OR the incoming track stops / mutes, whichever comes first.
      const off = p.cam === false || !track || track.muted;
      setVideo(fig, off ? null : st.cam);
      const playing = !off && fig.querySelector("video").videoWidth > 0;
      tileState(fig, playing, off ? "Camera off" : "Connecting…", off ? "camera-off" : "connecting");
    });
    const fig = v.el.querySelector('[data-slot="sys"]'), sv = active ? mon.systemView : null;
    const label = fig.querySelector("[data-src-label]");
    label.textContent = sv ? (sv.label || "SOURCE UNAVAILABLE") : active ? "NOT SHARING" : "UNAVAILABLE";
    label.className = "mon-src-label" + (sv && sv.label === "DESKTOP VIEW" ? " is-desk" : sv && sv.label === "CHROME VIEW" ? " is-chrome" : " is-none");
    fig.dataset.source = sv ? (sv.label || "unknown") : "none";
    fig.querySelector("[data-name]").textContent = sv ? sv.ownerName : "—";
    fig.querySelector("[data-src]").textContent = sv ? sv.source : "";
    if (!active) { setVideo(fig, null); return tileState(fig, false, mon.status === "pending" ? "Waiting for consent" : "View ended", "unavailable"); }
    if (!sv) { setVideo(fig, null); return tileState(fig, false, "Not sharing: nobody shares a screen, Chrome Access or Desktop Access right now", "not-sharing"); }
    const st = v.streams.get(sv.senderPid) || {};
    tileState(fig, setVideo(fig, st.sys), "Connecting to the shared view…", "connecting");
  }
  function updateView(v, mon) {
    v.status = mon.status; v.mon = mon;
    const stateEl = v.el.querySelector(".mon-view-state"), note = v.el.querySelector(".mon-view-note");
    const ok = mon.participants.filter(p => p.consent === "granted").length;
    if (mon.status === "pending") { stateEl.innerHTML = `<span class="perm perm-wait">Waiting for consent · ${ok} of ${mon.participants.length}</span>`; note.textContent = "Each participant sees your request and decides. Nothing is shown until everyone allowed it."; }
    else if (mon.status === "active") { stateEl.innerHTML = '<span class="perm perm-live"><span class="status-dot on"></span>Live · video only</span>'; note.textContent = "The system view shows only what is already being shared in the meeting."; }
    else {
      stateEl.innerHTML = `<span class="perm perm-no">${mon.status === "denied" ? "Not allowed" : mon.status === "expired" ? "No answer" : "Ended"}</span>`;
      note.textContent = mon.endReason || "";
      closeView(v, false);
    }
    renderSlots(v);
  }
  async function pollView(v) {
    if (v.busy) return;
    v.busy = true;
    try {
      const b = await api(`/api/admin/monitor/${v.id}?after=${v.after}`);
      const mon = b.monitor;
      const was = v.status;
      updateView(v, mon);
      if (mon.status !== "pending" && mon.status !== "active") {
        if (was === "active" || was === "pending") toast(`Live view of ${mon.roomCode} ended: ${mon.endReason || mon.status}`, "warn");
        return;
      }
      if (mon.status === "active") {
        for (const p of mon.participants) if (p.consent === "granted" && !v.pcs.has(p.pid)) await connect(v, p);
        for (const pid of [...v.pcs.keys()]) if (!mon.participants.some(p => p.pid === pid)) { try { v.pcs.get(pid).close(); } catch {} v.pcs.delete(pid); v.streams.delete(pid); }   // a participant who left / reloaded
      }
      for (const s of b.signals || []) {
        v.after = Math.max(v.after, s.id);
        const pc = v.pcs.get(s.from);
        if (!pc) continue;
        try {
          if (s.type === "answer") await pc.setRemoteDescription({ type: "answer", sdp: s.data.sdp });
          else if (s.type === "ice") await pc.addIceCandidate(s.data && s.data.candidate ? s.data.candidate : null);
        } catch {}
      }
      renderSlots(v);
    } catch (e) {
      if (e.status === 404) { closeView(v, true); }
    } finally { v.busy = false; }
  }
  async function connect(v, p) {
    const pc = new RTCPeerConnection(await iceConfig());
    v.pcs.set(p.pid, pc);
    const st = { cam: null, sys: null };
    v.streams.set(p.pid, st);                                      // kept per meeting AND per participant: never mixed
    pc.addTransceiver("video", { direction: "recvonly" });          // [0] camera
    pc.addTransceiver("video", { direction: "recvonly" });          // [1] system view (screen / Desktop / Chrome Access)
    pc.ontrack = e => {
      const idx = pc.getTransceivers().indexOf(e.transceiver);
      st[idx === 1 ? "sys" : "cam"] = new MediaStream([e.track]);
      e.track.onmute = e.track.onunmute = () => renderSlots(v);
      renderSlots(v);
    };
    pc.onicecandidate = e => { if (v.pcs.get(p.pid) === pc) api(`/api/admin/monitor/${v.id}/signal`, "POST", { to: p.pid, type: "ice", data: { candidate: e.candidate ? e.candidate.toJSON() : null } }).catch(() => {}); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") v.note = "Could not connect (network)"; };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    try { await api(`/api/admin/monitor/${v.id}/signal`, "POST", { to: p.pid, type: "offer", data: { sdp: pc.localDescription.sdp } }); }
    catch (e) { v.el.querySelector(".mon-view-note").textContent = e.message; }
  }
  window.__cdAdminViews = S.views;                                  // for the automated tests


  /* ================= SYSTEM DATA & SECURITY ================= */
  function showTab(tab) {
    const btn = $(`[data-stab="${tab}"]`);
    if (!btn || btn.hidden) tab = "info";
    S.stab = tab;
    $$("[data-stab]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.stab === tab)));
    $$("[data-spane]").forEach(p => { p.hidden = p.dataset.spane !== tab; });
    clearTimers();
    if (tab === "info") every(10000, loadInfo);
    if (tab === "sessions") every(10000, loadSessions);
    if (tab === "cookies") loadCookies();
    if (tab === "logs") every(10000, loadSysLogs);
    if (tab === "retention") loadRetention();
  }
  $$("[data-stab]").forEach(b => b.addEventListener("click", () => showTab(b.dataset.stab)));

  async function loadInfo() {
    try {
      const b = await api("/api/admin/system/info");
      const d = b.health.database || {};
      const tile = (label, value, sub, ok) => `<article class="card sys-tile"><span class="muted small">${esc(label)}</span><strong>${value}</strong>${sub ? `<small class="muted">${sub}</small>` : ""}${ok !== undefined ? `<span class="sys-ok ${ok ? "ok" : "bad"}">${ok ? "OK" : "Problem"}</span>` : ""}</article>`;
      $("#sysInfo").innerHTML = [
        tile("Backend", "Running", `CloudDesk ${esc(b.app.version)} · Node ${esc(b.app.node)} · up ${esc(dur(b.app.uptimeSeconds))}`, true),
        tile("Database", esc(d.state || "unknown"), d.collections != null ? `${d.collections} collections · ${size(d.dataBytes || 0)}` : "MongoDB", !!d.ok),
        tile("Active meetings", b.meetings.active, `${b.meetings.participants} people in meetings`),
        tile("Live admin views", b.monitoring.active, `${b.monitoring.pending} waiting for consent`),
        tile("Disk", b.disk ? size(b.disk.freeBytes) + " free" : "—", b.disk ? "of " + size(b.disk.totalBytes) : "not available on this system"),
        tile("Server memory", b.health.memoryMB + " MB", "load " + (b.health.loadAverage || []).join(" / ")),
        tile("Records", (b.records.users ?? "—") + " users", `${b.records.sessions ?? "—"} login sessions · ${b.records.logs ?? "—"} log lines`)
      ].join("");
    } catch (e) { if (e.status !== 401) $("#sysInfo").innerHTML = `<div class="empty-state admin-empty"><b>Could not load the system information</b><span>${esc(e.message)}</span></div>`; }
  }

  async function loadSessions() {
    try {
      const b = await api(`/api/admin/sessions?status=${S.sfilter}&q=${encodeURIComponent(S.ssearch)}`);
      const list = b.sessions || [];
      $("#sessCount").textContent = `${b.activeCount} active`;
      const stPill = s => `<span class="pill ${s === "active" ? "live" : s === "revoked" ? "danger-pill" : "ended"}">${esc(s)}</span>`;
      $("#sessRows").innerHTML = list.length ? list.map(s => `<tr><td><div class="admin-user"><span class="avatar">${esc(initials(s.name))}</span><div><b>${esc(s.name)}</b><small>${esc(s.email)}</small></div></div></td>
        <td>${stPill(s.status)}</td><td>${esc(when(s.createdAt))}</td><td>${esc(when(s.lastSeenAt))}</td><td>${esc(when(s.expiresAt))}</td><td>${esc(s.client)}</td><td class="mono">${esc(s.ip || "—")}</td><td>${esc(s.method)}</td>
        <td>${s.status === "active" && can("sessions.revoke") ? `<button class="btn btn-danger-outline btn-sm" type="button" data-revoke="${esc(s.id)}">${S.armed === s.id ? "Click again to revoke" : "Revoke"}</button>` : ""}</td></tr>`).join("")
        : `<tr><td colspan="9"><div class="empty-state admin-empty"><svg class="ic"><use href="#i-key"/></svg><b>No ${S.sfilter === "active" ? "active " : ""}sessions</b><span>Logins made with CloudDesk 2.3.0 or later appear here.</span></div></td></tr>`;
    } catch (e) { if (e.status !== 401) $("#sessRows").innerHTML = `<tr><td colspan="9"><div class="empty-state admin-empty"><b>Could not load the sessions</b><span>${esc(e.message)}</span></div></td></tr>`; }
  }
  $("#sessSearch").addEventListener("input", e => { S.ssearch = e.target.value; clearTimeout(S.st); S.st = setTimeout(loadSessions, 250); });
  $$("[data-sfilter]").forEach(b => b.addEventListener("click", () => { S.sfilter = b.dataset.sfilter; $$("[data-sfilter]").forEach(x => x.setAttribute("aria-pressed", String(x === b))); loadSessions(); }));
  $("#sessRows").addEventListener("click", async e => {
    const b = e.target.closest("[data-revoke]");
    if (!b) return;
    if (S.armed !== b.dataset.revoke) { S.armed = b.dataset.revoke; b.textContent = "Click again to revoke"; setTimeout(() => { if (S.armed === b.dataset.revoke) { S.armed = ""; b.textContent = "Revoke"; } }, 4000); return; }
    S.armed = "";
    b.disabled = true;
    try { await api(`/api/admin/sessions/${encodeURIComponent(b.dataset.revoke)}/revoke`, "POST", {}); toast("Session revoked: that login stops working now.", "success"); }
    catch (err) { toast(err.message, "error"); }
    loadSessions();
  });

  async function loadCookies() {
    try {
      const b = await api("/api/admin/system/cookies");
      const ck = b.cookies || [];
      $("#cookieBox").innerHTML = `<h3>Application cookies</h3><p class="small muted">${esc(b.note)}</p>
        ${ck.length ? `<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Cookie</th><th>Category</th><th>Purpose</th><th>HttpOnly</th><th>Secure</th><th>SameSite</th><th>Expires after</th></tr></thead><tbody>${ck.map(c => `<tr><td class="mono">${esc(c.name)}</td><td>${esc(c.category || "necessary")}</td><td>${esc(c.purpose)}</td><td>${c.httpOnly ? "Yes" : "No"}</td><td>${esc(c.secure)}</td><td>${esc(c.sameSite)}</td><td>${esc(c.maxAgeDays)} days</td></tr>`).join("")}</tbody></table></div>`
          : '<div class="sys-none"><span class="sys-ok ok">No cookies</span> The CloudDesk server sets no cookies. Any cookie added later is always HttpOnly, Secure on https, SameSite=Strict and expiring.</div>'}
        <h4 class="admin-section-title mt">Stored in the browser instead (values are never sent to this page)</h4>
        <div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Name</th><th>Where</th><th>Purpose</th></tr></thead><tbody>${(b.browserStorage || []).map(c => `<tr><td class="mono">${esc(c.name)}</td><td>${esc(c.where)}</td><td>${esc(c.purpose)}</td></tr>`).join("")}</tbody></table></div>`;
    } catch (e) { if (e.status !== 401) $("#cookieBox").innerHTML = `<div class="empty-state"><b>Could not load</b><span>${esc(e.message)}</span></div>`; }
  }

  const fmtDetails = d => Object.entries(d || {}).slice(0, 6).map(([k, v]) => `<span><i>${esc(k)}</i> ${esc(typeof v === "object" ? JSON.stringify(v) : v)}</span>`).join("");
  const ACTION_LABEL = a => String(a).replace(/[._]/g, " ");
  function logRows(list, cols) {
    return list.map(l => `<tr><td title="${esc(new Date(l.at).toISOString())}">${esc(when(l.at))}</td><td><span class="log-act a-${esc(String(l.action).split(".")[0])}${bad(l.action)}">${esc(ACTION_LABEL(l.action))}</span></td>
      <td>${esc(l.actorName || l.actorType)}${l.actorType && l.actorType !== "system" ? `<small class="muted"> · ${esc(l.actorType)}</small>` : ""}</td><td>${l.targetId ? `${esc(l.targetType)} <span class="mono">${esc(l.targetId)}</span>` : "—"}</td>
      <td class="log-details">${fmtDetails(l.details)}</td><td class="mono">${esc(l.ip || "—")}</td></tr>`).join("") || `<tr><td colspan="${cols}"><div class="empty-state admin-empty"><svg class="ic"><use href="#i-list"/></svg><b>No log lines</b><span>Change the search or the filter.</span></div></td></tr>`;
  }
  async function loadLogs(category, prefix) {
    const q = $(`#${prefix}Search`).value, g = $(`#${prefix}Group`).value;
    try {
      const b = await api(`/api/admin/logs?${category ? "category=" + category + "&" : ""}q=${encodeURIComponent(q)}&action=${encodeURIComponent(g)}&limit=300`);
      const sel = $(`#${prefix}Group`);
      const known = new Set([...sel.options].map(o => o.value));
      (b.groups || []).forEach(x => { if (!known.has(x)) sel.append(new Option(x, x)); });
      $(`#${prefix}Count`).textContent = `${b.total} line${b.total === 1 ? "" : "s"}`;
      $(`#${prefix}Rows`).innerHTML = logRows(b.logs || [], 6);
    } catch (e) { if (e.status !== 401) $(`#${prefix}Rows`).innerHTML = `<tr><td colspan="6"><div class="empty-state admin-empty"><b>Could not load the log</b><span>${esc(e.message)}</span></div></td></tr>`; }
  }
  const loadSysLogs = () => loadLogs("", "slog");
  const loadAudit = () => loadLogs("admin", "alog");
  for (const [p, fn] of [["slog", () => loadSysLogs()], ["alog", () => loadAudit()]]) {
    let t; $(`#${p}Search`).addEventListener("input", () => { clearTimeout(t); t = setTimeout(fn, 250); });
    $(`#${p}Group`).addEventListener("change", fn);
  }

  async function loadRetention() {
    const manage = can("retention.manage");
    $("#retSave").hidden = !manage; $("#retPurge").hidden = !manage;
    $("#retLogs").disabled = !manage;
    try {
      const b = await api("/api/admin/system/retention");
      $("#retLogs").value = b.logsDays; S.recDays = b.recordingsDays;   // 2.4.0: recordings field removed, value kept as is
      $("#retInfo").textContent = `Connection history: ${b.connectionsDays} days.` + (b.updatedAt ? ` Last changed ${when(b.updatedAt)} by ${b.updatedBy}.` : " Using the default policy.");
    } catch (e) { $("#retInfo").textContent = e.message; }
  }
  const retMsg = (t, ok) => { const m = $("#retMsg"); m.textContent = t || ""; m.hidden = !t; m.classList.toggle("ok", !!ok); };
  $("#retForm").addEventListener("submit", async e => {
    e.preventDefault();
    const logsDays = Number($("#retLogs").value), recordingsDays = Number(S.recDays) || 90;
    if (!Number.isInteger(logsDays) || !Number.isInteger(recordingsDays) || logsDays < 1 || recordingsDays < 1 || logsDays > 3650 || recordingsDays > 3650) return retMsg("Use whole days between 1 and 3650.");
    try { await api("/api/admin/system/retention", "PUT", { logsDays, recordingsDays }); retMsg("Policy saved.", true); loadRetention(); }
    catch (err) { retMsg(err.message); }
  });
  let purgeArmed = false;
  $("#retPurge").addEventListener("click", async () => {
    if (!purgeArmed) { purgeArmed = true; $("#retPurge").lastChild.textContent = "Click again to delete"; setTimeout(() => { purgeArmed = false; $("#retPurge").lastChild.textContent = "Delete older data now"; }, 4000); return; }
    purgeArmed = false; $("#retPurge").lastChild.textContent = "Delete older data now";
    try { const b = await api("/api/admin/system/retention/purge", "POST", {}); retMsg(`Deleted ${b.deleted.logs} log line(s) and ${b.deleted.sessions} old session record(s).`, true); }
    catch (err) { retMsg(err.message); }
  });

  /* ================= SUPER ADMIN: every meeting, meeting control ================= */
  $$("[data-mtab]").forEach(b => b.addEventListener("click", () => {
    S.mtab = b.dataset.mtab;
    $$("[data-mtab]").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    $("#allMeetings").hidden = S.mtab !== "all";
    $("#liveMeetings").hidden = S.mtab === "all";
    show("monitoring");
  }));
  const MSTATUS = { active: ["Active", "live"], ended: ["Ended", "ended"], "ended-by-admin": ["Ended by admin", "danger-pill"], "not-started": ["Not started", "scheduled"] };
  function renderAll() {
    const q = S.allSearch.trim().toLowerCase();
    const list = S.all.filter(m => !q || [m.code, m.name, m.owner, ...m.people].some(v => String(v || "").toLowerCase().includes(q)));
    $("#allCount").textContent = `${list.length} of ${S.all.length} meetings`;
    $("#allRows").innerHTML = list.length ? list.map(m => {
      const [lab, cls] = MSTATUS[m.status] || [m.status, "ended"];
      const flags = [m.settings.locked ? "Locked" : "", !m.settings.remoteAccess ? "No remote access" : "", m.settings.blockedUsers.length ? m.settings.blockedUsers.length + " removed" : ""].filter(Boolean);
      return `<tr data-meet-manage="${esc(m.code)}"><td><b>${esc(m.name)}</b><br><span class="mono small">${esc(m.code)}</span></td><td><span class="pill ${cls}">${esc(lab)}</span></td><td>${esc(m.owner || "—")}</td>
        <td class="rec-people">${(m.participantCountNow ? m.participantsNow : m.people).slice(0, 4).map(n => `<span>${esc(n)}</span>`).join("") || "—"}</td><td>${m.sessions}</td><td>${m.durationSeconds ? dur(m.durationSeconds) : "—"}</td>
        <td>${esc(when(m.lastActivityAt || m.createdAt))}</td><td class="small">${flags.length ? flags.map(f => `<span class="pill">${esc(f)}</span>`).join(" ") : '<span class="muted">Default</span>'}</td></tr>`;
    }).join("") : `<tr><td colspan="8"><div class="empty-state admin-empty"><svg class="ic"><use href="#i-cam"/></svg><b>${S.all.length ? "No meetings match" : "No meetings yet"}</b><span>${S.all.length ? "Change the search." : "Meetings appear here when users create them."}</span></div></td></tr>`;
  }
  async function loadAllMeetings() {
    try { const b = await api("/api/admin/meetings"); S.all = b.meetings || []; renderAll(); }
    catch (e) { if (e.status !== 401) $("#allRows").innerHTML = `<tr><td colspan="8"><div class="empty-state admin-empty"><b>Could not load the meetings</b><span>${esc(e.message)}</span></div></td></tr>`; }
  }
  $("#allSearch").addEventListener("input", e => { S.allSearch = e.target.value; renderAll(); });
  document.addEventListener("click", e => { const m = e.target.closest("[data-meet-manage]"); if (m && S.on) openMeeting(m.dataset.meetManage); });

  const yesNo = (k, on, label, hint) => `<label class="sa-switch"><input type="checkbox" data-setting="${k}"${on ? " checked" : ""}${can("meetings.manage") ? "" : " disabled"}><span><b>${esc(label)}</b><small class="muted">${esc(hint)}</small></span></label>`;
  async function loadMeeting(first) {
    const code = S.meetCode; if (!code) return;
    const body = $("#meetPanelBody");
    if (first) body.innerHTML = '<div class="empty-state"><span class="skeleton" style="width:240px;height:14px"></span></div>';
    try {
      const b = await api("/api/admin/meetings/" + encodeURIComponent(code));
      if (S.meetCode !== code) return;
      const m = b.meeting, s = b.settings, manage = can("meetings.manage");
      $("#meetPanelName").textContent = m.name; $("#meetPanelCode").textContent = `${m.code} · created by ${m.owner || "—"} · ${when(m.createdAt)}`;
      const [lab, cls] = MSTATUS[m.status] || [m.status, "ended"];
      const sig = JSON.stringify(b);
      if (!first && sig === S.meetSig) return;
      S.meetSig = sig;
      const top = body.scrollTop;
      body.innerHTML = `
        <div class="admin-kv"><div><span>Status</span><b><span class="pill ${cls}">${esc(lab)}</span></b></div><div><span>Running for</span><b>${m.startedAt ? dur((Date.now() - new Date(m.startedAt)) / 1000) : "—"}</b></div>
          <div><span>People now</span><b>${b.participants.length}</b></div><div><span>Sessions so far</span><b>${b.history.length}</b></div></div>
        ${manage ? `<div class="sa-actions">${m.status === "ended-by-admin" ? '<button class="btn btn-outline btn-sm" type="button" data-meet-act="reopen">Reopen meeting</button>' : `<button class="btn btn-danger btn-sm" type="button" data-meet-act="end">${S.armedEnd ? "Click again: end for everyone" : "End meeting for everyone"}</button>`}
          ${can("monitor.view") && b.participants.length ? `<button class="btn btn-outline btn-sm" type="button" data-meet-act="monitor"><svg class="ic"><use href="#i-cam"/></svg>Request live view</button>` : ""}</div>
          <p class="small muted">Server-side actions: the admin never joins the meeting and the host cannot block them. Live view still needs every participant's consent.</p>` : ""}
        <h4 class="admin-section-title">Participants now (${b.participants.length})</h4>
        <ul class="sa-people">${b.participants.map(p => `<li><span class="avatar">${esc(initials(p.name))}</span><span class="mon-pname">${esc(p.name)}<small>${esc(p.client || "")} · camera ${p.cam ? "on" : p.cam === false ? "off" : "?"} · mic ${p.mic ? "on" : p.mic === false ? "off" : "?"}${p.screen ? " · sharing screen" : ""}</small></span>${manage ? `<button class="btn btn-danger-outline btn-sm" type="button" data-remove="${esc(p.pid)}">Remove</button>` : ""}</li>`).join("") || '<li class="muted small">Nobody is in this meeting now.</li>'}</ul>
        <h4 class="admin-section-title mt">Meeting settings</h4>
        <form class="sa-settings" id="meetSettings">
          <div class="field"><label for="meetName">Name</label><div class="row"><input id="meetName" type="text" maxlength="60" value="${esc(m.name)}"${manage ? "" : " disabled"}>${manage ? '<button class="btn btn-outline btn-sm" type="button" data-meet-act="rename">Save</button>' : ""}</div></div>
          ${yesNo("locked", s.locked, "Locked", "Nobody new can join (people already in stay).")}
          ${yesNo("remoteAccess", s.remoteAccess, "Chrome / Desktop Access allowed", "Participants may ask each other for remote control.")}
        </form>
        <h4 class="admin-section-title mt">Kept out of this meeting (${s.blockedUsers.length})</h4>
        <ul class="sa-people">${s.blockedUsers.map(u => `<li><span class="mon-pname">${esc(u.name)}</span>${manage ? `<button class="btn btn-outline btn-sm" type="button" data-unblock="${esc(u.id)}">Allow again</button>` : ""}</li>`).join("") || '<li class="muted small">Nobody.</li>'}</ul>
        <h4 class="admin-section-title mt">Who took part</h4>
        <div class="sa-mini">${b.history.slice(0, 20).map(h => `<div><b>${esc(h.name)}</b><span>${esc(when(h.startedAt))}</span><span>${h.endedAt ? dur(h.durationSeconds) : "in the meeting"}</span></div>`).join("") || '<p class="muted small">No one yet.</p>'}</div>
        <h4 class="admin-section-title mt">Chrome / Desktop Access sessions</h4>
        <div class="sa-mini">${b.accessSessions.slice(0, 15).map(a => `<div><b>${esc(a.mode === "desktop" ? "Desktop" : "Chrome")} · ${esc(a.state)}</b><span>${esc(a.requester)} → ${esc(a.owner)}</span><span>${esc(when(a.createdAt))}</span></div>`).join("") || '<p class="muted small">None.</p>'}</div>
        <h4 class="admin-section-title mt">Admin live views</h4>
        <div class="sa-mini">${b.monitoring.map(x => `<div><b>Admin view · ${esc(x.status)}</b><span>${esc(when(x.requestedAt))}</span><span>${esc(x.endReason || x.participants.map(p => p.name + " " + p.consent).join(", "))}</span></div>`).join("") || '<p class="muted small">None.</p>'}</div>
        <h4 class="admin-section-title mt">Activity</h4>
        <ul class="sa-feed">${feed(b.activity.slice(0, 30))}</ul>`;
      if (!first) body.scrollTop = top;
    } catch (e) {
      if (e.status === 404) { body.innerHTML = '<p class="muted">This meeting no longer exists.</p>'; return; }
      if (e.status !== 401) body.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
    }
  }
  function openMeeting(code) {
    S.meetCode = code; S.meetSig = ""; S.armedEnd = false;
    $("#meetPanelName").textContent = "Meeting"; $("#meetPanelCode").textContent = code;
    $("#meetPanel").classList.add("open"); $("#meetPanel").setAttribute("aria-hidden", "false"); $("#meetScrim").hidden = false;
    loadMeeting(true);
    clearInterval(S.meetTimer); S.meetTimer = setInterval(() => loadMeeting(false), 4000);
  }
  function closeMeeting() { S.meetCode = ""; clearInterval(S.meetTimer); $("#meetPanel").classList.remove("open"); $("#meetPanel").setAttribute("aria-hidden", "true"); $("#meetScrim").hidden = true; }
  $("#meetPanelClose").addEventListener("click", closeMeeting);
  $("#meetScrim").addEventListener("click", closeMeeting);
  document.addEventListener("keydown", e => { if (e.key === "Escape" && S.meetCode) closeMeeting(); });
  async function meetCall(path, method, data, okText) {
    try { await api(`/api/admin/meetings/${encodeURIComponent(S.meetCode)}${path}`, method, data); if (okText) toast(okText, "success"); }
    catch (err) { toast(err.message, "error"); }
    S.meetSig = ""; loadMeeting(false); if (S.view === "monitoring") (S.mtab === "all" ? loadAllMeetings : loadMeetings)();
  }
  $("#meetPanelBody").addEventListener("click", async e => {
    const act = e.target.closest("[data-meet-act]"), rm = e.target.closest("[data-remove]"), ub = e.target.closest("[data-unblock]");
    if (act) {
      const a = act.dataset.meetAct;
      if (a === "end") {
        if (!S.armedEnd) { S.armedEnd = true; act.textContent = "Click again: end for everyone"; setTimeout(() => { S.armedEnd = false; }, 4000); return; }
        S.armedEnd = false; await meetCall("/end", "POST", { reason: "" }, "Meeting ended for everyone.");
      }
      if (a === "reopen") await meetCall("/reopen", "POST", {}, "Meeting reopened.");
      if (a === "rename") await meetCall("/settings", "PUT", { name: $("#meetName").value }, "Name saved.");
      if (a === "monitor") {
        try { const b = await api("/api/admin/monitor/request", "POST", { code: S.meetCode }); closeMeeting(); if (S.mtab === "all") $('[data-mtab="live"]').click(); else show("monitoring"); openView(b.monitor); toast("Every participant is asked to allow it.", "success"); }
        catch (err) { toast(err.message, "error"); }
      }
    }
    if (rm) {
      if (rm.dataset.armed !== "1") { rm.dataset.armed = "1"; rm.textContent = "Click again to remove"; setTimeout(() => { rm.dataset.armed = ""; rm.textContent = "Remove"; }, 4000); return; }
      await meetCall("/remove", "POST", { pid: rm.dataset.remove, block: true }, "Participant removed and kept out of this meeting.");
    }
    if (ub) await meetCall("/unblock", "POST", { userId: ub.dataset.unblock }, "They can join again.");
  });
  $("#meetPanelBody").addEventListener("change", async e => {
    const c = e.target.closest("[data-setting]");
    if (c) await meetCall("/settings", "PUT", { [c.dataset.setting]: c.checked }, "Setting saved.");
  });

  /* ================= SUPER ADMIN: manage one account (inside the user panel of js/admin.js) ================= */
  $("#adminRows").addEventListener("click", e => { const tr = e.target.closest("tr[data-id]"); if (tr) { S.userId = tr.dataset.id; loadUserMgmt(); } }, true);
  async function loadUserMgmt() {
    const box = $("#adminPanelMgmt"), id = S.userId;
    if (!box || !id) return;
    box.innerHTML = '<p class="muted small">Loading account…</p>';
    try {
      const b = await api(`/api/admin/users/${encodeURIComponent(id)}/activity`);
      if (S.userId !== id) return;
      const u = b.user, active = b.sessions.filter(s => s.status === "active").length;
      box.innerHTML = `<h4 class="admin-section-title">Account management (Super Admin)</h4>
        <div class="sa-acct">
          <div><span class="muted small">Account</span><b>${u.suspended ? '<span class="pill danger-pill">Suspended</span>' : '<span class="pill live">Active</span>'}</b>${u.suspended && u.suspendReason ? `<small class="muted">${esc(u.suspendReason)}</small>` : ""}</div>
          <div><span class="muted small">Role</span><select id="userRole"${can("users.roles") ? "" : " disabled"}><option value="user"${u.role === "user" ? " selected" : ""}>User (full)</option><option value="restricted"${u.role === "restricted" ? " selected" : ""}>Restricted (join only)</option></select></div>
          <div><span class="muted small">Login sessions</span><b>${active} active</b></div>
        </div>
        <div class="row wrap sa-actions">
          ${can("users.manage") ? (u.suspended ? '<button class="btn btn-outline btn-sm" type="button" data-user-act="reactivate">Reactivate account</button>' : '<button class="btn btn-danger-outline btn-sm" type="button" data-user-act="suspend">Suspend account</button>') : ""}
          ${can("sessions.revoke") && active ? '<button class="btn btn-outline btn-sm" type="button" data-user-act="revoke">Log out everywhere</button>' : ""}
        </div>
        <details class="sa-details"><summary>Sessions, meetings and activity</summary>
          <div class="sa-mini">${b.sessions.slice(0, 10).map(s => `<div><b>${esc(s.status)}</b><span>${esc(when(s.createdAt))} · ${esc(s.method)}</span><span class="mono">${esc(s.ip || "—")}</span></div>`).join("") || '<p class="muted small">No sessions recorded (2.3.0+ logins only).</p>'}</div>
          <div class="sa-mini">${b.meetings.slice(0, 10).map(m => `<div><b class="mono">${esc(m.code)}</b><span>${esc(when(m.startedAt))}</span><span>${m.endedAt ? dur(m.durationSeconds) : "in a meeting"}</span></div>`).join("") || '<p class="muted small">No meetings.</p>'}</div>
          <ul class="sa-feed">${feed(b.activity.slice(0, 15).map(l => ({ ...l, actorName: "" })))}</ul>
        </details>`;
    } catch (e) { box.innerHTML = e.status === 401 ? "" : `<p class="muted small">${esc(e.message)}</p>`; }
  }
  $("#adminPanelMgmt").addEventListener("change", async e => {
    if (e.target.id !== "userRole") return;
    try { await api(`/api/admin/users/${encodeURIComponent(S.userId)}/role`, "PUT", { role: e.target.value }); toast("Role saved.", "success"); } catch (err) { toast(err.message, "error"); }
    loadUserMgmt();
  });
  $("#adminPanelMgmt").addEventListener("click", async e => {
    const b = e.target.closest("[data-user-act]");
    if (!b) return;
    const a = b.dataset.userAct;
    if (a === "suspend" && b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Click again to suspend"; setTimeout(() => { b.dataset.armed = ""; b.textContent = "Suspend account"; }, 4000); return; }
    try {
      if (a === "suspend") { const r = await api(`/api/admin/users/${encodeURIComponent(S.userId)}/suspend`, "POST", { reason: "" }); toast(`Account suspended: logged out everywhere${r.removedFromMeetings ? " and removed from its meeting" : ""}.`, "success"); }
      if (a === "reactivate") { await api(`/api/admin/users/${encodeURIComponent(S.userId)}/reactivate`, "POST", {}); toast("Account reactivated.", "success"); }
      if (a === "revoke") { const r = await api(`/api/admin/users/${encodeURIComponent(S.userId)}/revoke-sessions`, "POST", {}); toast(`${r.revoked} session(s) ended.`, "success"); }
    } catch (err) { toast(err.message, "error"); }
    loadUserMgmt();
  });

  window.__cdAdminConsole = { state: S, show, openMeeting };                         // for the automated tests
})();
