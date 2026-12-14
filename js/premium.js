/* 2.6.0 CloudDesk Premium helpers shared by the dashboard, the meeting page and the subscription page.
   window.CloudDeskPremium:
     me(force)         -> the signed-in account's plan from the SERVER (/api/subscription/me), cached for the page.
                          Only used to show or hide things: every Premium rule is checked again by the server.
     showUpgrade(opts) -> the "Unlock with CloudDesk Premium" dialog (Upgrade to Premium / Maybe Later).
                          opts: { text, onLater, resetHelp } ; resolves "upgrade" | "later"
   No plan is ever stored in the browser (no localStorage / sessionStorage). */
(function () {
  "use strict";
  const DEFAULT_TEXT = "This feature is available with Premium. Upgrade for just $1/month to unlock extended sessions and advanced network controls.";
  const base = () => (typeof API_URL === "string" ? API_URL : "");
  const token = () => { try { return (typeof authStore !== "undefined" && authStore.get("clouddesk-token")) || ""; } catch { return ""; } };
  let cached = null, pending = null;

  function me(force) {
    if (cached && !force) return Promise.resolve(cached);
    if (pending && !force) return pending;
    const t = token();
    if (!t) return Promise.resolve(null);
    pending = fetch(base() + "/api/subscription/me", { headers: { Authorization: "Bearer " + t }, cache: "no-store" })
      .then(r => (r.ok ? r.json() : null)).then(b => { cached = b; pending = null; return b; })
      .catch(() => { pending = null; return null; });
    return pending;
  }

  let open = null;
  function showUpgrade(opts) {
    const o = opts || {};
    if (open) return open.promise;
    const box = document.createElement("div");
    box.className = "modal premium-modal";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", "premiumModalTitle");
    box.innerHTML = '<div class="card modal-box premium-modal-box">' +
      '<span class="premium-modal-badge" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 7 5 4 5-7 5 7 5-4-2 12H4z"/></svg></span>' +
      '<h3 id="premiumModalTitle">Unlock with CloudDesk Premium</h3>' +
      '<p class="premium-modal-text"></p>' +
      '<div class="row premium-modal-actions"><button type="button" class="btn btn-ghost" data-premium="later">Maybe Later</button>' +
      '<a class="btn btn-primary" data-premium="upgrade" href="subscription.html#pay">Upgrade to Premium</a></div></div>';
    box.querySelector(".premium-modal-text").textContent = o.text || DEFAULT_TEXT;
    if (o.resetHelp) {                                        // all Basic meetings used: a genuine problem can ask for a free reset
      const help = document.createElement("p");
      help.className = "small muted premium-reset-help";
      help.innerHTML = 'Had a genuine problem in one of your meetings? <a href="contact.html">Ask for a free reset</a> with valid proof (meeting code, time and a screenshot).';
      box.querySelector(".premium-modal-actions").after(help);
    }
    const before = document.activeElement;
    let done;
    const promise = new Promise(res => { done = res; });
    const close = how => {
      box.remove(); document.removeEventListener("keydown", onKey, true); open = null;
      try { if (before && before.focus) before.focus(); } catch {}
      if (how === "later" && typeof o.onLater === "function") o.onLater();
      done(how);
    };
    const onKey = e => {
      if (e.key === "Escape") { e.preventDefault(); close("later"); }
      if (e.key === "Tab") {                                  // keep the keyboard inside the dialog
        const f = [...box.querySelectorAll("a,button")];
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      }
    };
    box.addEventListener("click", e => {
      if (e.target === box) close("later");
      const b = e.target.closest("[data-premium]");
      if (b && b.dataset.premium === "later") close("later");
      if (b && b.dataset.premium === "upgrade") { done("upgrade"); }   // the link itself navigates
    });
    document.addEventListener("keydown", onKey, true);
    // in real fullscreen (Desktop Access) only the fullscreen element is shown: put the dialog inside it
    (document.fullscreenElement || document.body).appendChild(box);
    box.querySelector('[data-premium="upgrade"]').focus();
    open = { promise };
    return promise;
  }

  // small "Premium" chip next to a locked control
  function chip() {
    const s = document.createElement("span");
    s.className = "premium-chip";
    s.textContent = "Premium";
    return s;
  }

  window.CloudDeskPremium = Object.freeze({ me, showUpgrade, chip, TEXT: DEFAULT_TEXT });

  // dashboard: "Your plan" card (current plan, expiry, Manage / Upgrade)
  const card = document.getElementById("dashPlan");
  if (card) {
    me().then(m => {
      if (!m) return;
      const premium = m.plan === "premium";
      const until = m.premiumUntil ? new Date(m.premiumUntil) : null;
      const date = until ? until.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
      const left = until ? Math.ceil((until - Date.now()) / 86400000) : 0;
      const head = document.createElement("div");
      const h = document.createElement("h3");
      h.textContent = premium ? "Plan: Premium " : "Plan: Basic (free) ";
      if (premium) h.append(chip());
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = premium ? `Active · ${left} day${left === 1 ? "" : "s"} left (until ${date}).`
        : m.status === "expired" ? `Premium expired on ${date}.`
          : `Active · ${(m.meetings && m.meetings.used) || 0} of ${(m.meetings && m.meetings.limit) || 3} meetings used.`;
      if (m.pendingPayment) p.textContent += " A payment is waiting for verification.";
      head.append(h, p);
      const used = (m.meetings && m.meetings.used) || 0, limit = (m.meetings && m.meetings.limit) || 3;
      if (!premium && m.status !== "expired" && used >= limit) {   // all Basic meetings used
        const help = document.createElement("p");
        help.className = "small muted";
        help.innerHTML = 'Had a problem in one of your meetings? <a href="contact.html">Ask for a free reset</a>.';
        head.append(help);
      }
      const acts = document.createElement("div");
      acts.className = "dash-plan-actions";
      const a = document.createElement("a");
      a.className = "btn btn-sm btn-outline";
      a.href = "subscription.html";
      a.textContent = "Manage Subscription";
      acts.append(a);
      if (!premium) {
        const up = document.createElement("a");
        up.className = "dash-plan-upgrade";
        up.href = "subscription.html#plans";
        up.textContent = m.status === "expired" ? "Renew Premium" : "Upgrade to Premium";
        acts.append(up);
      }
      card.replaceChildren(head, acts);
      card.hidden = false;
    });
  }
})();
