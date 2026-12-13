/* CloudDesk 2.6.0 - admin console: "Payments & Premium" (admin.html, view #payments; opened by js/admin-monitor.js).
   Easypaisa payments are verified MANUALLY: the administrator checks the transaction in the Easypaisa account, then
   approves (Premium for exactly one month) or rejects it with a note. Premium accounts can be cancelled with a note.
   Payment settings (number, account title, USD price, exact PKR price or USD->PKR rate, instructions) are saved on the
   server. Every action is checked again by the server (admin session + payments.* permission) and written to the
   audit log; this page only shows what the server returns. */
(() => {
  const app = document.getElementById("adminApp");
  const panel = document.getElementById("payPanel");
  if (!app || !panel) return;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const when = t => (t ? new Date(t).toLocaleString() : "—");
  const day = t => (t ? new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");
  const amt = (p, n) => (p.currency === "USDT" ? "USDT " + n : pkr(n));
  const pkr = n => (n == null ? "—" : "PKR " + Number(n).toLocaleString("en-PK", { maximumFractionDigits: 2 }));
  const token = () => { try { return localStorage.getItem("clouddesk-admin-token") || sessionStorage.getItem("clouddesk-admin-token") || ""; } catch { return ""; } };
  const userAuth = () => { try { const t = sessionStorage.getItem("clouddesk-token") || localStorage.getItem("clouddesk-token") || ""; return t ? { Authorization: "Bearer " + t } : {}; } catch { return {}; } };   // the admin account's CloudDesk login (checked by the server)
  const STATUS = { pending: ["Pending verification", "scheduled"], approved: ["Verified", "live"], rejected: ["Rejected", "danger-pill"] };
  function toast(text, kind) {
    const box = $("#toasts"); if (!box) return;
    const t = document.createElement("div");
    t.className = "toast" + (kind ? " " + kind : ""); t.textContent = text;
    box.appendChild(t);
    setTimeout(() => { t.classList.add("hide"); setTimeout(() => t.remove(), 400); }, 4200);
  }
  async function api(path, method = "GET", data, blob) {
    const headers = { ...userAuth(), "X-Admin-Token": token() };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const r = await fetch("/api/admin/billing" + path, { method, headers, body: data !== undefined ? JSON.stringify(data) : undefined, cache: "no-store" });
    if (blob && r.ok) return r.blob();
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(b.message || "Request failed"); e.status = r.status; e.code = b.code || ""; throw e; }
    return b;
  }

  let tab = "pending", perms = new Set(), timer = null;
  const can = p => perms.has(p);
  async function loadPerms() {
    try {
      const r = await fetch("/api/admin/me", { headers: { ...userAuth(), "X-Admin-Token": token() }, cache: "no-store" });
      const b = await r.json();
      perms = new Set((b.admin && b.admin.permissions) || []);
    } catch { perms = new Set(); }
  }
  function setTab(t) {
    tab = t;
    $$("[data-ptab]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.ptab === t)));
    render();
  }
  $$("[data-ptab]").forEach(b => b.addEventListener("click", () => setTab(b.dataset.ptab)));

  const empty = (title, text) => `<div class="empty-state admin-empty"><b>${esc(title)}</b><span>${esc(text || "")}</span></div>`;

  function counts(c) {
    const n = (c && c.pending) || 0;
    const el = $("#payCountPending"); if (el) el.textContent = n ? `(${n})` : "";
    const nav = $("#navPayCount"); if (nav) { nav.hidden = !n; nav.textContent = n; }
  }

  function paymentItem(p) {
    const [label, cls] = STATUS[p.status] || [p.status, ""];
    const manage = p.status === "pending" && can("payments.manage");
    return `<article class="billing-item" data-pay="${esc(p.id)}">
      <header><span class="pill ${cls}">${esc(label)}</span><b>${esc(p.userName || "Customer")}</b><span class="muted small">${esc(p.userEmail || "")}</span>${p.amountMismatch ? '<span class="pill danger-pill">Amount differs</span>' : ""}</header>
      <dl>
        <div><dt>${p.method === "binance" ? "Binance Order ID" : "Transaction ID (TID)"}</dt><dd class="mono">${esc(p.method === "binance" ? p.orderId : p.transactionId)}</dd></div>
        <div><dt>Amount sent</dt><dd class="${p.amountMismatch ? "mismatch" : ""}">${esc(amt(p, p.amountPkr))}</dd></div>
        <div><dt>Premium price then</dt><dd>${esc(amt(p, p.expectedPkr))} (${esc(p.usdPrice)})</dd></div>
        <div><dt>Paid to</dt><dd class="mono">${esc(p.method === "binance" ? "Binance Pay (checked automatically)" : p.receivingNumber || "—")}</dd></div>
        <div><dt>Submitted</dt><dd>${esc(when(p.submittedAt))}</dd></div>
        <div><dt>Customer account ID</dt><dd class="mono">${esc(p.userId)}</dd></div>
        ${p.status !== "pending" ? `<div><dt>Decided</dt><dd>${esc(when(p.decidedAt))} by ${esc(p.decidedByName || "—")}</dd></div>` : ""}
        ${p.subscriptionStart ? `<div><dt>Premium period</dt><dd>${esc(day(p.subscriptionStart))} – ${esc(day(p.subscriptionEnd))}</dd></div>` : ""}
        ${p.adminNote ? `<div><dt>Internal note</dt><dd>${esc(p.adminNote)}</dd></div>` : ""}
      </dl>
      <div class="billing-actions">
        ${p.hasReceipt ? '<button type="button" class="btn btn-outline btn-sm" data-pact="receipt">View receipt</button>' : '<span class="small muted">No receipt picture</span>'}
        ${manage ? `
          <textarea class="input" data-note maxlength="500" placeholder="Internal note (required to reject or to accept a different amount)" aria-label="Internal note"></textarea>
          ${p.amountMismatch ? '<label class="row small"><input type="checkbox" data-resolve> Accept this amount (I checked it)</label>' : ""}
          <button type="button" class="btn btn-primary btn-sm" data-pact="approve">Approve: Premium for one month</button>
          <button type="button" class="btn btn-outline btn-sm" data-pact="reject">Reject</button>` : ""}
      </div>
    </article>`;
  }

  async function renderPayments() {
    const b = await api("/payments?status=" + encodeURIComponent(tab));
    counts(b.counts);
    panel.innerHTML = b.payments.length ? b.payments.map(paymentItem).join("")
      : empty(tab === "pending" ? "No payments waiting" : "No payments here", tab === "pending" ? "Payments that need a decision appear here." : "");
  }
  async function renderSubscribers() {
    const b = await api("/subscribers");
    const list = b.subscribers || [];
    panel.innerHTML = list.length ? list.map(u => `<article class="billing-item" data-sub="${esc(u.id)}">
      <header><span class="pill ${u.plan === "premium" ? "live" : "ended"}">${u.plan === "premium" ? "Premium" : "Basic (" + esc(u.status) + ")"}</span><b>${esc(u.name || "")}</b><span class="muted small">${esc(u.email || "")}</span></header>
      <dl><div><dt>Premium since</dt><dd>${esc(day(u.premiumSince))}</dd></div><div><dt>${u.plan === "premium" ? "Active until" : "Ended"}</dt><dd>${esc(day(u.premiumUntil))}</dd></div>${u.plan === "premium" ? `<div><dt>Days left</dt><dd><b>${esc(Math.max(0, Math.ceil((new Date(u.premiumUntil) - Date.now()) / 86400000)))}</b></dd></div>` : ""}<div><dt>Account ID</dt><dd class="mono">${esc(u.id)}</dd></div></dl>
      ${u.plan === "premium" && can("payments.manage") ? '<div class="billing-actions"><textarea class="input" data-note maxlength="500" placeholder="Reason (required)" aria-label="Reason for cancelling"></textarea><button type="button" class="btn btn-outline btn-sm" data-pact="cancel">Cancel Premium now</button></div>' : ""}
    </article>`).join("") : empty("No Premium accounts yet", "Accounts appear here after their first approved payment.");
  }
  async function renderSettings() {
    const s = await api("/settings");
    const ro = can("payments.settings") ? "" : " disabled";
    panel.innerHTML = `<form class="billing-settings" id="paySettings" novalidate>
      <div class="field"><label for="psTitle">Account title (shown to customers, optional)</label><input class="input" id="psTitle" maxlength="80" value="${esc(s.accountTitle || "")}"${ro}></div>
      <div class="field"><label for="psUsd">Premium price (USD per month)</label><input class="input" id="psUsd" inputmode="decimal" value="${esc(s.usdPrice)}"${ro}></div>
      <div class="field"><label for="psPkr">Exact Premium price in PKR <span class="muted">(used first)</span></label><input class="input" id="psPkr" inputmode="decimal" placeholder="e.g. the amount you want to receive" value="${esc(s.pkrPrice == null ? "" : s.pkrPrice)}"${ro}></div>
      <div class="field"><label for="psRate">or: USD → PKR rate <span class="muted">(PKR = USD price × rate, rounded)</span></label><input class="input" id="psRate" inputmode="decimal" value="${esc(s.usdToPkr == null ? "" : s.usdToPkr)}"${ro}></div>
      <div class="field"><label>Price customers pay now</label><p class="mono"><b>${s.amountPkr ? esc(pkr(s.amountPkr)) : "Not set: checkout shows “awaiting configuration”"}</b></p></div>
      <div class="field full"><label for="psInstr">Payment instructions (optional)</label><textarea class="input" id="psInstr" maxlength="600" rows="3"${ro}>${esc(s.instructions || "")}</textarea></div>
      <label class="row small full"><input type="checkbox" id="psAccept"${s.acceptingPayments ? " checked" : ""}${ro}> Accept new payment submissions</label>
      <p class="small muted full">The USD price is also the Binance Pay price in USDT (checked automatically). The PKR price is used for card checkout; no exchange rate is built in. Last change: ${esc(when(s.updatedAt))}${s.updatedBy ? " by " + esc(s.updatedBy) : ""}.</p>
      ${ro ? "" : '<div class="full"><button class="btn btn-primary" type="submit">Save payment settings</button></div>'}
    </form>`;
    $("#paySettings").addEventListener("submit", async e => {
      e.preventDefault();
      try {
        await api("/settings", "PUT", {
          accountTitle: $("#psTitle").value.trim(), usdPrice: $("#psUsd").value.trim(),
          pkrPrice: $("#psPkr").value.trim(), usdToPkr: $("#psRate").value.trim(), instructions: $("#psInstr").value.trim(), acceptingPayments: $("#psAccept").checked
        });
        toast("Payment settings saved.", "success");
        renderSettings();
      } catch (err) { toast(err.message, "error"); }
    });
  }

  async function render() {
    try {
      if (tab === "subscribers") await renderSubscribers();
      else if (tab === "settings") await renderSettings();
      else await renderPayments();
    } catch (err) {
      if (err.status === 401) return;
      panel.innerHTML = empty("Could not load", err.message);
    }
  }

  panel.addEventListener("click", async e => {
    const b = e.target.closest("[data-pact]");
    if (!b) return;
    const item = b.closest(".billing-item");
    const note = (item.querySelector("[data-note]") || {}).value || "";
    const act = b.dataset.pact;
    try {
      if (act === "receipt") {
        const blob = await api(`/payments/${encodeURIComponent(item.dataset.pay)}/receipt`, "GET", undefined, true);
        const url = URL.createObjectURL(blob);
        window.open(url, "_blank", "noopener");
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return;
      }
      if (act === "approve") {
        const resolve = !!(item.querySelector("[data-resolve]") || {}).checked;
        if (!confirm("Approve this payment? Only approve after you found this transaction ID and amount in the account it was paid to. The customer gets Premium for one month.")) return;
        b.disabled = true;
        const r = await api(`/payments/${encodeURIComponent(item.dataset.pay)}/approve`, "POST", { note: note.trim(), resolveMismatch: resolve });
        toast(`Approved: Premium until ${day(r.premiumUntil)}.`, "success");
      } else if (act === "reject") {
        if (!note.trim()) { toast("Write a note explaining why the payment is rejected.", "warn"); item.querySelector("[data-note]").focus(); return; }
        b.disabled = true;
        await api(`/payments/${encodeURIComponent(item.dataset.pay)}/reject`, "POST", { note: note.trim() });
        toast("Payment rejected.", "success");
      } else if (act === "cancel") {
        if (!note.trim()) { toast("Write the reason for cancelling.", "warn"); item.querySelector("[data-note]").focus(); return; }
        if (!confirm("Cancel this account's Premium now? The account goes back to Basic immediately.")) return;
        b.disabled = true;
        await api(`/subscribers/${encodeURIComponent(item.dataset.sub)}/cancel`, "POST", { note: note.trim() });
        toast("Premium cancelled.", "success");
      }
      render();
    } catch (err) { b.disabled = false; toast(err.message, "error"); }
  });

  window.addEventListener("clouddesk-admin-payments", async () => {
    await loadPerms();
    $$("[data-ptab][data-perm]").forEach(el => { el.hidden = !can(el.dataset.perm); });
    render();
    clearInterval(timer);
    // refresh the pending list while this view is open (not while typing a note or editing settings)
    timer = setInterval(() => {
      const open = !$('.admin-view[data-panel="payments"]')?.hidden && !app.hidden;
      if (!open) { clearInterval(timer); return; }
      if (tab === "settings" || panel.contains(document.activeElement)) return;
      if (tab === "pending") render();
    }, 15000);
  });
})();
