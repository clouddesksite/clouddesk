/* 2.6.0 subscription.html (Plans & Billing): current subscription, plans, Premium checkout status, payment history.
   Everything shown comes from the server (/api/subscription/plans and /me). The page cannot change the plan:
   Premium is set only by the server after a verified payment. Card checkout is shown as available only when the
   server says so (it is not integrated yet: no gateway account). */
(() => {
  "use strict";
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const token = () => { try { return authStore.get("clouddesk-token") || ""; } catch { return ""; } };
  const day = d => (d ? new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");
  const money = p => (p.currency === "USDT" ? "USDT " + Number(p.amountPkr) : p.amountPkr != null ? "PKR " + Number(p.amountPkr).toLocaleString("en-PK", { maximumFractionDigits: 2 }) : "—");
  const STATUS = { pending: ["Pending Verification", "scheduled"], approved: ["Approved", "live"], rejected: ["Rejected", "danger-pill"], failed: ["Payment failed", "danger-pill"], cancelled: ["Cancelled", ""], expired: ["Not completed", ""] };
  const pendingLabel = p => (p.method === "safepay" ? "Awaiting confirmation" : STATUS.pending[0]);
  const STATE = { active: "Active", expired: "Expired", cancelled: "Cancelled", none: "Free plan" };
  const remember = () => { try { sessionStorage.setItem("clouddesk-after-login", "subscription.html"); } catch {} };

  async function get(path, auth) {
    const r = await fetch(API_URL + path, { headers: auth ? { Authorization: "Bearer " + token() } : {}, cache: "no-store" });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(b.message || "Request failed"); e.status = r.status; throw e; }
    return b;
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function renderPlans(plans) {
    $$("[data-usd]").forEach(e => { e.textContent = plans.usdPrice; });
    const u = $("#usdPrice"); if (u) u.textContent = plans.usdPrice;
    const card = plans.cardCheckout || { available: false };
    const txt = $("#cardUnavailableText"); if (txt) txt.textContent = card.message || "Card checkout is not available yet.";
    const box = $("#cardUnavailable"); if (box) box.hidden = !!card.available;
    const btn = $("#subscribeBtn"); if (btn) btn.disabled = !card.available;
    if (btn && card.available) btn.textContent = "Subscribe Now – $" + plans.usdPrice + "/month" + (card.amountPkr ? " (PKR " + Number(card.amountPkr).toLocaleString("en-PK") + ")" : "");
    const mode = $("#checkoutMode"); if (mode) { mode.textContent = card.available ? card.message || "" : ""; mode.hidden = !(card.available && card.message); }
  }

  // Subscribe: the SERVER creates the Safepay session (amount, currency and account decided there) -> Safepay's page
  async function subscribe() {
    const btn = $("#subscribeBtn"); btn.disabled = true;
    result("Opening the secure payment page…", "");
    try {
      const r = await fetch(API_URL + "/api/subscription/safepay/session", { method: "POST", headers: { Authorization: "Bearer " + token() }, cache: "no-store" });
      const b = await r.json().catch(() => ({}));
      if (!r.ok || !/^https?:\/\//.test(b.url || "")) throw new Error(b.message || "The checkout could not be started.");
      location.assign(b.url);
    } catch (err) { result(err.message, "error"); btn.disabled = false; }
  }
  function result(text, kind) {
    const box = $("#checkoutResult"); if (!box) return;
    box.textContent = text; box.hidden = !text; box.className = "form-msg" + (kind ? " " + kind : "");
  }
  // back from Safepay: show what the SERVER knows. Returning here never activates anything (only the signed webhook does).
  async function checkoutReturn() {
    const q = new URLSearchParams(location.search);
    const state = q.get("checkout"), order = q.get("order") || "";
    if (!state || !/^CD-[a-f0-9]{24}$/.test(order) || !token()) return;
    const call = (path, method) => fetch(API_URL + path, { method: method || "GET", headers: { Authorization: "Bearer " + token() }, cache: "no-store" }).then(r => r.json().catch(() => ({})));
    if (state === "cancel") { await call("/api/subscription/safepay/orders/" + order + "/cancel", "POST"); result("The payment was cancelled. You have not been charged, and your plan has not changed.", ""); load(); return; }
    result("Payment received by the provider – waiting for its confirmation…", "");
    for (let i = 0; i < 20; i++) {
      const o = await call("/api/subscription/safepay/orders/" + order);
      if (o.status === "approved") { result("Payment confirmed. Premium is active until " + day(o.premiumUntil) + ". Thank you!", "ok"); load(); return; }
      if (o.status === "failed" || o.status === "cancelled" || o.status === "expired") { result(o.status === "failed" ? "The payment failed. You have not been upgraded; you can try again." : "The payment was not completed. Your plan has not changed.", "error"); load(); return; }
      if (!o.status) break;
      await new Promise(r => setTimeout(r, 3000));
    }
    result("We have not received the payment confirmation yet. Premium starts automatically as soon as the provider confirms it – refresh this page in a few minutes.", "");
  }

  function renderCurrent(me, account) {
    $("#subGuest").hidden = true;
    $("#subDetails").hidden = false;
    const premium = me.plan === "premium";
    const until = me.premiumUntil ? new Date(me.premiumUntil) : null;
    const left = premium && until ? Math.max(0, Math.ceil((until - Date.now()) / 86400000)) : null;
    $("#subPlan").textContent = premium ? "Premium" : "Basic (free)";
    $("#subStatus").textContent = STATE[me.status] || me.status;
    $("#subStart").textContent = premium ? day(me.premiumSince) : "—";
    $("#subEnd").textContent = premium ? day(until) : me.status === "expired" || me.status === "cancelled" ? "Ended " + day(until) : "—";
    $("#subDays").textContent = left == null ? "—" : left + (left === 1 ? " day" : " days");
    const mt = me.meetings || {};
    $("#subMeetings").textContent = mt.limit == null ? (premium ? "Unlimited" : "—") : `${mt.used} of ${mt.limit}`;
    $("#subChip").hidden = !premium;
    $("#current").classList.toggle("is-premium", premium);
    $("#subNote").textContent = premium ? "Premium: meetings without a CloudDesk time limit and “My IP”."
      : "Basic: up to 5 meetings per account, each up to 60 minutes; “My IP” is locked.";
    const act = $("#subActions");
    act.replaceChildren();
    const a = el("a", "btn btn-sm " + (premium && left > 7 ? "btn-outline" : "btn-primary"), premium ? (left <= 7 ? "Renew Premium" : "See Premium checkout") : (me.status === "expired" ? "Renew Premium" : "Upgrade to Premium"));
    a.href = "#pay";
    act.append(a);
    $$("[data-current]").forEach(e => { e.hidden = e.dataset.current !== me.plan; });
    $("#planBasic").classList.toggle("is-current", !premium);
    $("#planPremium").classList.toggle("is-current", premium);
    const b = $("#basicCta");
    if (b) { b.textContent = premium ? "Included in Premium" : "Your current plan"; b.removeAttribute("href"); b.setAttribute("aria-disabled", "true"); b.classList.add("is-static"); }
    $("#premiumCta").textContent = premium ? "Renew Premium" : "Upgrade to Premium";
    $("#checkoutGuest").hidden = true;
    $("#checkoutBody").hidden = false;
    if (account) $("#payAccount").textContent = account;
  }

  function renderHistory(list) {
    const rows = $("#payRows");
    rows.replaceChildren(...list.map(p => {
      const tr = el("tr");
      const [label0, cls] = STATUS[p.status] || [p.status, ""];
      const label = p.status === "pending" ? pendingLabel(p) : label0;
      const st = el("td"); st.append(el("span", "pill " + cls, label));
      tr.append(el("td", "", day(p.submittedAt)), el("td", "mono", p.method === "safepay" || p.method === "binance" ? p.orderId : p.transactionId), el("td", "", money(p)), st,
        el("td", "", p.subscriptionStart ? day(p.subscriptionStart) + " – " + day(p.subscriptionEnd) : "—"));
      return tr;
    }));
    $("#historyTable").hidden = !list.length;
    $("#historyEmpty").hidden = !!list.length;
  }

  // Binance Pay: the customer pays the QR code, then the SERVER looks the Order ID up in CloudDesk's Binance account
  function renderBinance(b) {
    const box = $("#binancePay"); if (!box) return;
    box.hidden = !b.available;
    // with Binance Pay open, an unavailable card checkout is not shown (it would read as "cannot be bought")
    const btn = $("#subscribeBtn");
    if (b.available && btn && btn.disabled) { $("#cardUnavailable").hidden = true; btn.hidden = true; }
    $("#binancePrice").textContent = b.priceUsdt;
    $$("[data-binance-name]").forEach(e => { e.textContent = b.payName; });
  }
  function binanceMsg(text, kind) {
    const m = $("#binanceResult"); m.textContent = text; m.hidden = !text; m.className = "form-msg" + (kind ? " " + kind : "");
  }
  async function verifyBinance(e) {
    e.preventDefault();
    const orderId = $("#binanceOrder").value.replace(/\s+/g, "");
    if (!/^[0-9A-Za-z]{6,40}$/.test(orderId)) { binanceMsg("Enter the Order ID from your Binance payment.", "error"); return; }
    const btn = $("#binanceBtn"); btn.disabled = true;
    binanceMsg("Checking the payment with Binance…", "");
    try {
      const r = await fetch(API_URL + "/api/subscription/binance/verify", { method: "POST", headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" }, body: JSON.stringify({ orderId }), cache: "no-store" });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(b.message || "The payment could not be checked.");
      binanceMsg((b.message || "Payment confirmed.") + " Premium is active until " + day(b.premiumUntil) + ".", "ok");
      $("#binanceOrder").value = "";
      load();
    } catch (err) { binanceMsg(err.message, "error"); }
    btn.disabled = false;
  }

  async function load() {
    try { renderPlans(await get("/api/subscription/plans")); } catch { /* the page text stays */ }
    if (!token()) return;
    try {
      const me = await get("/api/subscription/me", true);
      let account = "";
      try { const c = await get("/api/subscription/checkout", true); account = `${c.account.name} (${c.account.email})`; } catch {}
      renderCurrent(me, account);
      renderHistory(me.payments || []);
      try { renderBinance(await get("/api/subscription/binance", true)); } catch {}
    } catch (err) {
      if (err.status !== 401) { const n = $("#subGuest p"); if (n) n.textContent = "Your plan could not be loaded: " + err.message; }
    }
  }

  $("#loginToManage")?.addEventListener("click", remember);
  $("#loginToUpgrade")?.addEventListener("click", remember);
  $("#premiumCta")?.addEventListener("click", e => { if (!token()) { e.preventDefault(); remember(); location.assign("login.html"); } });
  $("#subscribeBtn")?.addEventListener("click", subscribe);
  $("#binanceForm")?.addEventListener("submit", verifyBinance);
  load();
  checkoutReturn();
})();
