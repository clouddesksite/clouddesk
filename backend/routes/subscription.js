/*
 * 2.6.0 Basic / Premium subscription with MANUAL Easypaisa verification (no Easypaisa merchant API is configured:
 * a personal / receiving number cannot confirm payments automatically, so a person checks every payment).
 *
 * Customer (logged-in account; the account is ALWAYS the one of the login token, never taken from the request):
 *   GET  /api/subscription/plans               public: the two plans and the price (no payment details)
 *   GET  /api/subscription/me                  my plan, status, Premium end date, limits, my payments
 *   GET  /api/subscription/checkout            Easypaisa number + exact PKR amount (or "not configured yet")
 *   POST /api/subscription/payments            { transactionId, amountPkr, receipt? } -> a PENDING payment only
 *   POST /api/subscription/safepay/session      start a Safepay card checkout -> { url } (hosted page; PENDING record only)
 *   GET  /api/subscription/safepay/orders/:id   my order's status (the return page asks this; it never activates anything)
 *   POST /api/subscription/safepay/orders/:id/cancel   I cancelled on Safepay's page -> cancelled (if still pending)
 *   POST /api/subscription/safepay/webhook      Safepay -> CloudDesk; signature checked; the ONLY way a card payment activates Premium
 *   GET  /api/subscription/meeting/:code       the meeting's time limit and used time (server numbers)
 *   GET  /api/subscription/access/:id/my-ip    may the person in control of access session :id use "My IP"?
 *
 * Administrator (admin session + permission; routes are under /api/admin/billing):
 *   GET  /payments?status=pending|approved|rejected|all   payments.view
 *   GET  /payments/:id/receipt                            payments.view   (the optional picture)
 *   POST /payments/:id/approve { note, resolveMismatch }  payments.manage -> Premium for one month
 *   POST /payments/:id/reject  { note }                   payments.manage
 *   GET  /subscribers                                     payments.view
 *   POST /subscribers/:userId/cancel { note }             payments.manage -> back to Basic now
 *   GET  /settings, PUT /settings                         payments.view / payments.settings
 * Every decision and settings change is written to the audit log with the administrator's name.
 */
require("../lib/config");
const express = require("express");
const User = require("../models/user");
const Payment = require("../models/payment");
const AccessSession = require("../models/accessSession");
const sub = require("../lib/subscription");
const safepay = require("../lib/safepay");
const binance = require("../lib/binance");
const crypto = require("crypto");
const limits = require("../lib/meeting-limits");
const audit = require("../lib/audit");
const { userIdFromRequest } = require("../lib/auth");
const { requireAdmin } = require("../lib/admin");
const { requirePerm } = require("../lib/admin-roles");

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TXN_RE = /^[A-Z0-9-]{6,32}$/;
const MAX_RECEIPT = 1.5 * 1024 * 1024;
const line = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const normTxn = v => String(v == null ? "" : v).toUpperCase().replace(/\s+/g, "");
const money = v => { const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,7}(\.\d{1,2})?$/.test(v.trim()) ? Number(v) : NaN; return isFinite(n) && n > 0 && n < 10000000 ? Math.round(n * 100) / 100 : null; };
const fail = (res, err, what) => { console.error(`[subscription] ${what}:`, err && err.message); res.status(500).json({ message: `Could not ${what}.` }); };

// picture type from its first bytes (the type the browser claims is not trusted)
function imageType(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "";
}

function publicPayment(p) {           // what the customer sees about their own payment (no admin note, no picture)
  return {
    id: String(p._id), transactionId: p.transactionId, amountPkr: p.amountPkr, expectedPkr: p.expectedPkr, usdPrice: p.usdPrice,
    method: p.method, status: p.status, orderId: p.orderId || "", currency: p.currency || "PKR", gatewayEnv: p.gatewayEnv || "", submittedAt: p.submittedAt, decidedAt: p.decidedAt || null,
    subscriptionStart: p.subscriptionStart || null, subscriptionEnd: p.subscriptionEnd || null, hasReceipt: !!(p.receipt && p.receipt.size)
  };
}
function adminPayment(p) {
  return {
    ...publicPayment(p), userId: p.userId, userName: p.userName, userEmail: p.userEmail, receivingNumber: p.receivingNumber,
    amountMismatch: !!p.amountMismatch, resolvedMismatch: !!p.resolvedMismatch, adminNote: p.adminNote || "",
    decidedByName: p.decidedByName || "", receiptType: (p.receipt && p.receipt.type) || "", receiptSize: (p.receipt && p.receipt.size) || 0
  };
}
function accountView(u, payments) {
  const plan = sub.planOfDoc(u);
  return {
    plan, status: sub.statusOfDoc(u), premiumSince: u.premiumSince || null, premiumUntil: u.premiumUntil || null,
    limits: sub.isAdmin(u) ? { ...sub.limitsOf(plan), meetingMinutes: null } : sub.limitsOf(plan),
    admin: sub.isAdmin(u),
    meetings: { limit: plan === "premium" ? null : sub.BASIC_MEETING_ACCESS, used: Array.isArray(u.meetingAccessCodes) ? u.meetingAccessCodes.length : 0 },
    pendingPayment: payments.some(p => p.status === "pending" && p.method === "easypaisa"),
    payments: payments.map(publicPayment)
  };
}
const sortNewest = list => list.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));

/* ================= customer ================= */
const router = express.Router();
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
function requireUser(req, res, next) {
  const id = userIdFromRequest(req);
  if (!id) return res.status(401).json({ message: "Login required" });
  req.userId = String(id);
  next();
}

router.get("/plans", async (req, res) => {
  try {
    const s = await sub.getSettings();
    res.json({
      currency: "USD", cardCheckout: sub.cardCheckout(s), usdPrice: s.usdPrice, amountPkr: s.amountPkr, priceConfigured: s.configured,
      plans: [
        { id: "basic", name: "Basic", usdPrice: 0, limits: sub.limitsOf("basic") },
        { id: "premium", name: "Premium", usdPrice: s.usdPrice, limits: sub.limitsOf("premium") }
      ]
    });
  } catch (err) { fail(res, err, "load the plans"); }
});

router.get("/me", requireUser, async (req, res) => {
  try {
    const u = await User.findOne({ _id: req.userId }).lean();
    if (!u) return res.status(404).json({ message: "Account not found" });
    await expireStaleSessions(req.userId);
    const payments = sortNewest(await Payment.find({ userId: req.userId }).lean());
    res.json(accountView(u, payments));
  } catch (err) { fail(res, err, "load your plan"); }
});

router.get("/checkout", requireUser, async (req, res) => {
  try {
    const u = await User.findOne({ _id: req.userId }).lean();
    if (!u) return res.status(404).json({ message: "Account not found" });
    const s = await sub.getSettings();
    res.json({
      method: "easypaisa", receivingNumber: s.receivingNumber, accountTitle: s.accountTitle, usdPrice: s.usdPrice,
      amountPkr: s.amountPkr, priceConfigured: s.configured, acceptingPayments: s.acceptingPayments, instructions: s.instructions,
      account: { name: u.name, email: u.email }, plan: sub.planOfDoc(u), premiumUntil: u.premiumUntil || null
    });
  } catch (err) { fail(res, err, "load the checkout"); }
});

const recent = new Map();          // userId -> [submission times] (at most 5 an hour)
router.post("/payments", requireUser, async (req, res) => {
  try {
    const b = req.body || {};
    const now = Date.now();
    const times = (recent.get(req.userId) || []).filter(t => now - t < 3600000);
    if (times.length >= 5) return res.status(429).json({ message: "Too many payment submissions. Please try again later.", code: "RATE_LIMITED" });

    const s = await sub.getSettings();
    if (!s.configured) return res.status(409).json({ message: "The Premium price in PKR has not been set by CloudDesk yet, so payments cannot be accepted.", code: "PRICE_NOT_CONFIGURED" });
    if (!s.acceptingPayments) return res.status(409).json({ message: "CloudDesk is not accepting payments right now.", code: "PAYMENTS_PAUSED" });

    const transactionId = normTxn(b.transactionId);
    if (!TXN_RE.test(transactionId)) return res.status(400).json({ message: "Enter the Easypaisa transaction ID (TID) exactly as shown in your Easypaisa receipt (6-32 letters or digits).", code: "BAD_TRANSACTION_ID" });
    const amountPkr = money(b.amountPkr);
    if (!amountPkr) return res.status(400).json({ message: "Enter the amount you sent in PKR.", code: "BAD_AMOUNT" });

    let receipt = { type: "", size: 0, data: null };
    if (b.receipt != null) {
      const data = b.receipt && typeof b.receipt.data === "string" ? b.receipt.data.replace(/^data:[^,]*,/, "") : "";
      if (!data || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return res.status(400).json({ message: "The receipt picture could not be read.", code: "BAD_RECEIPT" });
      const buf = Buffer.from(data, "base64");
      if (!buf.length || buf.length > MAX_RECEIPT) return res.status(413).json({ message: "The receipt picture must be smaller than 1.5 MB.", code: "RECEIPT_TOO_LARGE" });
      const type = imageType(buf);
      if (!type) return res.status(400).json({ message: "The receipt must be a PNG, JPEG or WebP picture.", code: "BAD_RECEIPT" });
      receipt = { type, size: buf.length, data: buf };
    }

    const u = await User.findOne({ _id: req.userId }).lean();
    if (!u) return res.status(404).json({ message: "Account not found" });
    if (await Payment.findOne({ userId: req.userId, status: "pending", method: "easypaisa" }).lean()) return res.status(409).json({ message: "You already have a payment waiting for verification. Please wait for it to be checked.", code: "PAYMENT_PENDING" });
    if (await Payment.findOne({ transactionId }).lean()) {
      audit.log({ action: "payment.duplicate_refused", req, actor: { type: "user", id: req.userId, name: u.name }, details: { transactionId } , category: "system" });
      return res.status(409).json({ message: "This transaction ID has already been submitted. Each Easypaisa transaction can be used only once.", code: "DUPLICATE_TRANSACTION" });
    }

    times.push(now); recent.set(req.userId, times);
    let p;
    try {
      p = await Payment.create({
        userId: req.userId, userName: line(u.name, 80), userEmail: line(u.email, 120), method: "easypaisa", transactionId,
        amountPkr, expectedPkr: s.amountPkr, amountMismatch: amountPkr !== s.amountPkr, usdPrice: s.usdPrice,
        receivingNumber: s.receivingNumber, receipt, status: "pending", submittedAt: new Date()
      });
    } catch (err) {
      if (err && err.code === 11000) return res.status(409).json({ message: "This transaction ID has already been submitted. Each Easypaisa transaction can be used only once.", code: "DUPLICATE_TRANSACTION" });
      throw err;
    }
    audit.log({ action: "payment.submitted", req, actor: { type: "user", id: req.userId, name: u.name }, target: { type: "payment", id: String(p._id) }, details: { transactionId, amountPkr, expectedPkr: s.amountPkr, mismatch: amountPkr !== s.amountPkr, receipt: !!receipt.size }, category: "system" });
    res.status(201).json({
      ok: true, payment: publicPayment(p),
      message: amountPkr !== s.amountPkr
        ? `Submitted. The amount (PKR ${amountPkr}) is different from the Premium price (PKR ${s.amountPkr}); an administrator will check it before anything is activated.`
        : "Submitted. Premium is activated after CloudDesk has verified the payment in Easypaisa."
    });
  } catch (err) { fail(res, err, "submit the payment"); }
});

/* ---------------- Safepay card checkout ---------------- */
const SESSION_TTL = 2 * 3600 * 1000;           // an unpaid checkout session is shown as "expired" after 2 hours
const ORDER_RE = /^CD-[a-f0-9]{24}$/;
async function expireStaleSessions(userId) {
  const old = await Payment.find({ userId, method: "safepay", status: "pending" }).lean();
  for (const p of old) if (Date.now() - new Date(p.submittedAt).getTime() > SESSION_TTL) await Payment.updateOne({ _id: p._id, status: "pending" }, { $set: { status: "expired", decidedAt: new Date() } });
}
const sessionTimes = new Map();                // userId -> [times] (at most 10 checkout sessions an hour)
router.post("/safepay/session", requireUser, async (req, res) => {
  try {
    const s = await sub.getSettings();
    const card = sub.cardCheckout(s);
    if (!card.available) return res.status(409).json({ message: card.message, code: card.status === "price_not_set" ? "PRICE_NOT_CONFIGURED" : "CHECKOUT_UNAVAILABLE" });
    const now = Date.now();
    const times = (sessionTimes.get(req.userId) || []).filter(t => now - t < 3600000);
    if (times.length >= 10) return res.status(429).json({ message: "Too many checkout attempts. Please try again later.", code: "RATE_LIMITED" });
    times.push(now); sessionTimes.set(req.userId, times);
    const u = await User.findOne({ _id: req.userId }).lean();
    if (!u) return res.status(404).json({ message: "Account not found" });
    await expireStaleSessions(req.userId);
    // the amount, currency and account are decided HERE (server settings + login token); nothing comes from the browser
    const orderId = "CD-" + crypto.randomBytes(12).toString("hex");
    let session;
    try { session = await safepay.createSession({ amount: s.amountPkr, currency: "PKR", orderId }); }
    catch (err) { console.error("[safepay] session:", err.message); return res.status(502).json({ message: "The payment provider could not start the checkout. Please try again in a moment.", code: "GATEWAY_ERROR" }); }
    const p = await Payment.create({
      userId: req.userId, userName: line(u.name, 80), userEmail: line(u.email, 120), method: "safepay", transactionId: session.token,
      orderId, amountPkr: s.amountPkr, expectedPkr: s.amountPkr, currency: "PKR", usdPrice: s.usdPrice, gatewayEnv: card.env,
      status: "pending", submittedAt: new Date()
    });
    audit.log({ action: "payment.checkout_started", req, actor: { type: "user", id: req.userId, name: u.name }, target: { type: "payment", id: String(p._id) }, details: { provider: "safepay", env: card.env, orderId, amountPkr: s.amountPkr }, category: "system" });
    res.status(201).json({ ok: true, url: session.url, orderId });
  } catch (err) { fail(res, err, "start the checkout"); }
});

async function myOrder(req) {
  const orderId = String(req.params.id || "");
  if (!ORDER_RE.test(orderId)) return null;
  const p = await Payment.findOne({ orderId, method: "safepay" }).lean();
  return p && p.userId === req.userId ? p : null;     // another account's order is "not found"
}
router.get("/safepay/orders/:id", requireUser, async (req, res) => {
  try {
    await expireStaleSessions(req.userId);
    const p = await myOrder(req);
    if (!p) return res.status(404).json({ message: "Order not found" });
    const u = await User.findOne({ _id: req.userId }).lean();
    res.json({ orderId: p.orderId, status: p.status, amountPkr: p.expectedPkr, currency: p.currency, plan: sub.planOfDoc(u), premiumUntil: (u && u.premiumUntil) || null, subscriptionEnd: p.subscriptionEnd || null });
  } catch (err) { fail(res, err, "load the order"); }
});
router.post("/safepay/orders/:id/cancel", requireUser, async (req, res) => {
  try {
    const p = await myOrder(req);
    if (!p) return res.status(404).json({ message: "Order not found" });
    if (p.status === "pending") await Payment.updateOne({ _id: p._id, status: "pending" }, { $set: { status: "cancelled", decidedAt: new Date() } });
    const now = await Payment.findOne({ _id: p._id }).lean();
    res.json({ orderId: p.orderId, status: now.status });
  } catch (err) { fail(res, err, "cancel the order"); }
});

// Safepay -> CloudDesk. Premium is activated ONLY here, and only for a signed event whose tracker, order, amount and
// currency match the session CloudDesk created for that account. Repeated deliveries are recognised and ignored.
const SAFEPAY_ACTOR = { type: "system", id: "safepay", name: "Safepay webhook" };
router.post("/safepay/webhook", async (req, res) => {
  try {
    const body = req.body || {};
    const signature = req.get("x-sfpy-signature");
    if (!safepay.verifyWebhook(body, req.rawBody, signature)) {
      audit.log({ action: "payment.webhook_bad_signature", req, actor: SAFEPAY_ACTOR, details: {}, category: "system" });
      return res.status(401).json({ message: "Invalid signature" });
    }
    const ev = safepay.parseEvent(body.data);
    const p = ev.tracker ? await Payment.findOne({ transactionId: ev.tracker, method: "safepay" }).lean() : null;
    if (!p) return res.status(404).json({ message: "Unknown payment" });
    const eventId = crypto.createHash("sha256").update(String(signature).toLowerCase()).digest("hex");
    const result = await withUserLock(p.userId, async () => {
      const cur = await Payment.findOne({ _id: p._id }).lean();
      const kind = safepay.outcome(ev.state);
      // an approved payment only changes again through a signed refund / chargeback from Safepay
      if ((cur.webhookEvents || []).includes(eventId) || cur.status === "refunded" || (cur.status === "approved" && kind !== "refunded")) return { status: 200, body: { ok: true, duplicate: true } };
      const seen = [...(cur.webhookEvents || []), eventId].slice(-20);
      const note = (code, extra = {}) => audit.log({ action: "payment.webhook_refused", req, actor: SAFEPAY_ACTOR, target: { type: "payment", id: String(cur._id) }, details: { code, tracker: ev.tracker, state: ev.state, ...extra }, category: "system" });
      if (ev.orderId && ev.orderId !== cur.orderId) {
        note("ORDER_MISMATCH", { got: ev.orderId });
        await Payment.updateOne({ _id: cur._id }, { $set: { webhookEvents: seen, gatewayState: ev.state } });
        return { status: 409, body: { message: "Order does not match this payment", code: "ORDER_MISMATCH" } };
      }
      if (kind === "refunded") {
        // the money went back to the customer: the Premium month this payment bought is taken off again
        const was = { status: cur.status, start: cur.subscriptionStart, end: cur.subscriptionEnd };
        const decided = await Payment.updateOne({ _id: cur._id, status: was.status }, { $set: { webhookEvents: seen, gatewayState: ev.state, status: "refunded", refundedAt: new Date() } });
        if (!decided || decided.modifiedCount !== 1) return { status: 200, body: { ok: true, duplicate: true } };
        let premiumUntil = null;
        if (was.status === "approved" && was.start && was.end) {
          const u = await User.findOne({ _id: cur.userId }).lean();
          if (u && u.premiumUntil) {
            const now = Date.now();
            const until = new Date(u.premiumUntil).getTime() - (new Date(was.end).getTime() - new Date(was.start).getTime());
            premiumUntil = new Date(Math.max(now, until));
            await User.updateOne({ _id: u._id }, { $set: until > now ? { premiumUntil } : { premiumUntil, subscriptionStatus: "cancelled" } });
            sub.forget(u._id);
          }
        }
        audit.log({ action: "payment.card_refunded", req, actor: SAFEPAY_ACTOR, target: { type: "payment", id: String(cur._id) }, details: { tracker: ev.tracker, state: ev.state, wasStatus: was.status, premiumUntil }, category: "system" });
        return { status: 200, body: { ok: true, status: "refunded" } };
      }
      if (kind === "paid") {
        const amountOk = Number.isFinite(ev.amount) && ev.amount === cur.expectedPkr;
        const currencyOk = !ev.currency || ev.currency === (cur.currency || "PKR");
        if (!amountOk || !currencyOk) {
          note("AMOUNT_MISMATCH", { amount: ev.amount, currency: ev.currency, expectedPkr: cur.expectedPkr });
          await Payment.updateOne({ _id: cur._id }, { $set: { webhookEvents: seen, gatewayState: ev.state, amountMismatch: true } });
          return { status: 200, body: { ok: false, code: "AMOUNT_MISMATCH" } };      // acknowledged, NOT activated (staff can refund / check)
        }
        if (cur.status === "rejected") return { status: 200, body: { ok: false, code: "ALREADY_DECIDED" } };
        const r = await activateFromPayment(cur, { webhookEvents: seen, gatewayState: ev.state, gatewayReference: line(ev.reference, 80), amountPkr: cur.expectedPkr },
          { action: "payment.card_confirmed", req, actor: SAFEPAY_ACTOR, details: { provider: "safepay", env: cur.gatewayEnv, tracker: ev.tracker, orderId: cur.orderId, amount: ev.amount, currency: ev.currency || "PKR" } });
        return r.status === 409 ? { status: 200, body: { ok: true, duplicate: true } } : r;
      }
      const set = { webhookEvents: seen, gatewayState: ev.state };
      if (cur.status === "pending" && (kind === "failed" || kind === "cancelled")) Object.assign(set, { status: kind, decidedAt: new Date() });
      await Payment.updateOne({ _id: cur._id }, { $set: set });
      audit.log({ action: "payment.card_" + (kind === "other" ? "event" : kind), req, actor: SAFEPAY_ACTOR, target: { type: "payment", id: String(cur._id) }, details: { tracker: ev.tracker, state: ev.state }, category: "system" });
      return { status: 200, body: { ok: true, status: set.status || cur.status } };
    });
    res.status(result.status).json(result.body);
  } catch (err) { fail(res, err, "process the payment notification"); }
});

/* ---------------- Binance Pay (personal account, automatic check of the Order ID) ---------------- */
// The customer pays the QR code, pastes the Order ID; the server checks it in the owner's Binance Pay history
// (read-only API key from .env) and activates Premium at once. Nothing the browser sends decides the amount.
const BINANCE_ACTOR = { type: "system", id: "binance", name: "Binance Pay check" };
const binanceTimes = new Map();                // userId -> [times] (at most 10 checks an hour)
const BINANCE_REFUSE = {
  NOT_FOUND: "This Order ID was not found in CloudDesk's Binance Pay payments of the last 7 days. Check the Order ID in your Binance app (Pay → History → the payment) and try again in a minute.",
  NOT_RECEIVED: "This Order ID is not a payment received by CloudDesk.",
  WRONG_CURRENCY: "This payment was not sent in USDT. Please contact CloudDesk through the Contact page.",
  TOO_LITTLE: "The amount of this payment is less than the Premium price. Please contact CloudDesk through the Contact page."
};
router.get("/binance", requireUser, async (req, res) => {
  try {
    const s = await sub.getSettings();
    res.json({ available: binance.configured(), priceUsdt: s.usdPrice, payName: binance.config().payName, qr: "img/binance-qr.jpg" });
  } catch (err) { fail(res, err, "load the Binance checkout"); }
});
router.post("/binance/verify", requireUser, async (req, res) => {
  try {
    if (!binance.configured()) return res.status(409).json({ message: "Binance Pay is not available yet.", code: "CHECKOUT_UNAVAILABLE" });
    const orderId = binance.normOrderId((req.body || {}).orderId);
    if (!binance.ORDER_RE.test(orderId)) return res.status(400).json({ message: "Enter the Order ID from your Binance payment (letters and digits only).", code: "BAD_ORDER_ID" });
    const now = Date.now();
    const times = (binanceTimes.get(req.userId) || []).filter(t => now - t < 3600000);
    if (times.length >= 10) return res.status(429).json({ message: "Too many attempts. Please try again later.", code: "RATE_LIMITED" });
    times.push(now); binanceTimes.set(req.userId, times);

    const transactionId = "BINANCE-" + orderId;
    const used = await Payment.findOne({ transactionId }).lean();
    if (used) {
      if (used.userId === req.userId && used.status === "approved") return res.json({ ok: true, already: true, premiumUntil: used.subscriptionEnd, message: "This payment is already applied to your account." });
      audit.log({ action: "payment.duplicate_refused", req, actor: { type: "user", id: req.userId }, details: { transactionId }, category: "system" });
      return res.status(409).json({ message: "This Order ID has already been used.", code: "DUPLICATE_TRANSACTION" });
    }
    const u = await User.findOne({ _id: req.userId }).lean();
    if (!u) return res.status(404).json({ message: "Account not found" });
    const s = await sub.getSettings();

    let found;
    try { found = await binance.findPayment(orderId, { priceUsdt: s.usdPrice }); }
    catch (err) {
      console.error("[binance] check:", err.message);
      return res.status(502).json({ message: "The payment could not be checked with Binance right now. Please try again in a few minutes.", code: "GATEWAY_ERROR" });
    }
    if (!found.ok) {
      audit.log({ action: "payment.binance_refused", req, actor: { type: "user", id: req.userId, name: u.name }, details: { orderId, code: found.code, amount: found.amount, currency: found.currency }, category: "system" });
      return res.status(found.code === "NOT_FOUND" ? 404 : 409).json({ message: BINANCE_REFUSE[found.code] || "The payment could not be accepted.", code: found.code });
    }

    let p;
    try {
      p = await Payment.create({
        userId: req.userId, userName: line(u.name, 80), userEmail: line(u.email, 120), method: "binance", transactionId, orderId,
        amountPkr: found.amount, expectedPkr: s.usdPrice, currency: "USDT", usdPrice: s.usdPrice, gatewayReference: line(found.payer, 80),
        status: "pending", submittedAt: new Date()
      });
    } catch (err) {
      if (err && err.code === 11000) return res.status(409).json({ message: "This Order ID has already been used.", code: "DUPLICATE_TRANSACTION" });
      throw err;
    }
    const r = await withUserLock(req.userId, () => activateFromPayment(p, { gatewayState: "PAID" },
      { action: "payment.binance_confirmed", req, actor: BINANCE_ACTOR, details: { provider: "binance", orderId, amount: found.amount, currency: "USDT", payer: found.payer } }));
    if (r.status !== 200) return res.status(r.status).json(r.body);
    res.json({ ok: true, premiumUntil: r.body.premiumUntil, message: "Payment confirmed. Premium is now active." });
  } catch (err) { fail(res, err, "check the Binance payment"); }
});

router.get("/meeting/:code", requireUser, async (req, res) => {
  try {
    const code = String(req.params.code || "").toUpperCase();
    if (!/^[A-Z0-9_-]{1,40}$/.test(code)) return res.status(400).json({ message: "Invalid meeting code" });
    const st = await limits.status(code);
    if (!st) return res.status(404).json({ message: "Meeting not found" });
    res.json(st);
  } catch (err) { fail(res, err, "load the meeting limit"); }
});

// Asked by the OWNER's page before it switches "My IP" on: the plan of the person in control decides (server data)
router.get("/access/:id/my-ip", requireUser, async (req, res) => {
  try {
    const id = String(req.params.id || "");
    if (!ID_RE.test(id)) return res.status(400).json({ message: "Invalid session" });
    const s = await AccessSession.findOne({ _id: id }).lean();
    if (!s || (String(s.ownerUserId) !== req.userId && String(s.requesterUserId) !== req.userId)) return res.status(404).json({ message: "Access session not found" });
    const plan = await sub.planOf(s.requesterUserId);
    const live = s.state === "active" || s.state === "approved";
    res.json({ allowed: live && plan === "premium", controllerPlan: plan, sessionActive: live });
  } catch (err) { fail(res, err, "check My IP"); }
});

/* ================= administrator ================= */
const adminRouter = express.Router();
adminRouter.use(requireAdmin);
const locks = new Map();             // userId -> promise: one Premium change per account at a time
function withUserLock(userId, fn) {
  const prev = locks.get(userId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(userId, next.finally(() => { if (locks.get(userId) === next) locks.delete(userId); }));
  return next;
}
// one month of Premium for p.userId (renewal starts when the current month ends); conditional on p's current status
async function activateFromPayment(p, set, auditInfo) {
  const u = await User.findOne({ _id: p.userId }).lean();
  if (!u) return { status: 404, body: { message: "The customer's account no longer exists." } };
  const now = new Date();
  const current = sub.planOfDoc(u) === "premium" ? new Date(u.premiumUntil) : null;
  const start = current && current > now ? current : now;
  const end = sub.addOneMonth(start);
  const decided = await Payment.updateOne({ _id: p._id, status: p.status }, { $set: { ...set, status: "approved", decidedAt: now, subscriptionStart: start, subscriptionEnd: end } });
  if (!decided || decided.modifiedCount !== 1) return { status: 409, body: { message: "This payment was already decided.", code: "ALREADY_DECIDED" } };
  await User.updateOne({ _id: u._id }, { $set: { subscriptionStatus: "active", premiumSince: current ? (u.premiumSince || now) : now, premiumUntil: end } });
  sub.forget(u._id);
  audit.log({ ...auditInfo, target: { type: "user", id: String(u._id) }, details: { ...auditInfo.details, payment: String(p._id), premiumFrom: start, premiumUntil: end } });
  return { status: 200, body: { ok: true, premiumUntil: end, subscriptionStart: start } };
}
const pid = req => (ID_RE.test(String(req.params.id || "")) ? String(req.params.id) : "");

adminRouter.get("/payments", requirePerm("payments.view"), async (req, res) => {
  try {
    const want = ["pending", "approved", "rejected"].includes(req.query.status) ? req.query.status : "all";
    const all = await Payment.find({}).lean();
    const list = sortNewest(all.filter(p => want === "all" || p.status === want)).slice(0, 500).map(adminPayment);
    const count = st => all.filter(p => p.status === st).length;
    res.json({ payments: list, counts: { pending: count("pending"), approved: count("approved"), rejected: count("rejected"), all: all.length } });
  } catch (err) { fail(res, err, "load the payments"); }
});

adminRouter.get("/payments/:id/receipt", requirePerm("payments.view"), async (req, res) => {
  try {
    const id = pid(req);
    const p = id ? await Payment.findOne({ _id: id }).lean() : null;
    const r = p && p.receipt;
    if (!r || !r.size || !r.data) return res.status(404).json({ message: "No receipt picture" });
    const buf = Buffer.isBuffer(r.data) ? r.data : Buffer.from(r.data.buffer || r.data);
    res.set({ "Content-Type": imageType(buf) || "application/octet-stream", "Content-Security-Policy": "default-src 'none'", "Content-Disposition": "inline; filename=receipt", "Cache-Control": "no-store" });
    res.end(buf);
  } catch (err) { fail(res, err, "load the receipt"); }
});

adminRouter.post("/payments/:id/approve", requirePerm("payments.manage"), async (req, res) => {
  const id = pid(req);
  const note = line((req.body || {}).note, 500);
  const resolveMismatch = (req.body || {}).resolveMismatch === true;
  try {
    const p = id ? await Payment.findOne({ _id: id }).lean() : null;
    if (!p) return res.status(404).json({ message: "Payment not found" });
    if (p.status !== "pending") return res.status(409).json({ message: `This payment was already ${p.status === "approved" ? "approved" : "rejected"}.`, code: "ALREADY_DECIDED" });
    if (p.method === "safepay") return res.status(409).json({ message: "Card payments are confirmed by Safepay only (signed webhook), not by hand.", code: "GATEWAY_PAYMENT" });
    if (p.amountMismatch && !(resolveMismatch && note)) return res.status(409).json({ message: `The amount sent (PKR ${p.amountPkr}) is not the Premium price (PKR ${p.expectedPkr}). To approve it anyway, tick "Accept this amount" and write a note.`, code: "AMOUNT_MISMATCH" });
    const admin = audit.adminActor(req);
    const result = await withUserLock(p.userId, () => activateFromPayment(p,
      { decidedById: String(admin.id), decidedByName: admin.name, adminNote: note, resolvedMismatch: !!p.amountMismatch },
      { action: "payment.approved", req, actor: admin, details: { transactionId: p.transactionId, amountPkr: p.amountPkr, expectedPkr: p.expectedPkr, mismatchAccepted: !!p.amountMismatch, note } }));
    res.status(result.status).json(result.body);
  } catch (err) { fail(res, err, "approve the payment"); }
});

adminRouter.post("/payments/:id/reject", requirePerm("payments.manage"), async (req, res) => {
  const id = pid(req);
  const note = line((req.body || {}).note, 500);
  try {
    if (!note) return res.status(400).json({ message: "Write why the payment is rejected (the note is kept for the records).", code: "NOTE_REQUIRED" });
    const p = id ? await Payment.findOne({ _id: id }).lean() : null;
    if (!p) return res.status(404).json({ message: "Payment not found" });
    const admin = audit.adminActor(req);
    const decided = await Payment.updateOne({ _id: p._id, status: "pending" }, { $set: { status: "rejected", decidedAt: new Date(), decidedById: String(admin.id), decidedByName: admin.name, adminNote: note } });
    if (!decided || decided.modifiedCount !== 1) return res.status(409).json({ message: "This payment was already decided.", code: "ALREADY_DECIDED" });
    audit.log({ action: "payment.rejected", req, actor: admin, target: { type: "user", id: p.userId }, details: { payment: String(p._id), transactionId: p.transactionId, amountPkr: p.amountPkr, note } });
    res.json({ ok: true });
  } catch (err) { fail(res, err, "reject the payment"); }
});

adminRouter.get("/subscribers", requirePerm("payments.view"), async (req, res) => {
  try {
    const users = await User.find({ subscriptionStatus: { $in: ["active", "expired", "cancelled"] } }).lean();
    res.json({ subscribers: users.map(u => ({ id: String(u._id), name: u.name, email: u.email, plan: sub.planOfDoc(u), status: sub.statusOfDoc(u), premiumSince: u.premiumSince || null, premiumUntil: u.premiumUntil || null }))
      .sort((a, b) => (a.plan === b.plan ? 0 : a.plan === "premium" ? -1 : 1)) });
  } catch (err) { fail(res, err, "load the subscribers"); }
});

adminRouter.post("/subscribers/:id/cancel", requirePerm("payments.manage"), async (req, res) => {
  const id = pid(req);
  const note = line((req.body || {}).note, 500);
  try {
    if (!note) return res.status(400).json({ message: "Write why Premium is cancelled.", code: "NOTE_REQUIRED" });
    const u = id ? await User.findOne({ _id: id }).lean() : null;
    if (!u) return res.status(404).json({ message: "Account not found" });
    if (sub.planOfDoc(u) !== "premium") return res.status(409).json({ message: "This account has no active Premium." });
    await withUserLock(String(u._id), () => User.updateOne({ _id: u._id }, { $set: { subscriptionStatus: "cancelled", premiumUntil: new Date() } }));
    sub.forget(u._id);
    audit.log({ action: "subscription.cancelled", req, actor: audit.adminActor(req), target: { type: "user", id: String(u._id) }, details: { note, hadUntil: u.premiumUntil } });
    res.json({ ok: true });
  } catch (err) { fail(res, err, "cancel Premium"); }
});

adminRouter.get("/settings", requirePerm("payments.view"), async (req, res) => {
  try { res.json(await sub.getSettings()); } catch (err) { fail(res, err, "load the payment settings"); }
});
adminRouter.put("/settings", requirePerm("payments.settings"), async (req, res) => {
  try {
    const b = req.body || {};
    const num = v => (v === "" || v == null ? null : money(v));
    if (b.receivingNumber != null && !sub.NUMBER_RE.test(String(b.receivingNumber))) return res.status(400).json({ message: "The Easypaisa number must look like 03XXXXXXXXX (11 digits).", code: "BAD_NUMBER" });
    for (const k of ["usdPrice", "pkrPrice", "usdToPkr"]) if (b[k] !== undefined && b[k] !== "" && b[k] !== null && num(b[k]) == null) return res.status(400).json({ message: `${k} must be a positive number.`, code: "BAD_NUMBER" });
    const before = await sub.getSettings();
    const next = {
      receivingNumber: b.receivingNumber != null ? String(b.receivingNumber) : before.receivingNumber,
      accountTitle: b.accountTitle != null ? b.accountTitle : before.accountTitle,
      usdPrice: b.usdPrice !== undefined ? num(b.usdPrice) : before.usdPrice,
      pkrPrice: b.pkrPrice !== undefined ? num(b.pkrPrice) : before.pkrPrice,
      usdToPkr: b.usdToPkr !== undefined ? num(b.usdToPkr) : before.usdToPkr,
      instructions: b.instructions != null ? b.instructions : before.instructions,
      acceptingPayments: b.acceptingPayments !== undefined ? b.acceptingPayments !== false : before.acceptingPayments
    };
    const admin = audit.adminActor(req);
    const saved = await sub.saveSettings(next, admin.name);
    const changed = Object.keys(next).filter(k => JSON.stringify(before[k]) !== JSON.stringify(saved[k]));
    audit.log({ action: "payments.settings_changed", req, actor: admin, target: { type: "settings", id: "payments" }, details: Object.fromEntries(changed.map(k => [k, { from: before[k], to: saved[k] }])) });
    res.json(saved);
  } catch (err) { fail(res, err, "save the payment settings"); }
});

module.exports = { router, adminRouter, _imageType: imageType };
