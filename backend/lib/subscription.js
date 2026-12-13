/*
 * 2.6.0 Basic / Premium plans. The SERVER decides the plan of an account, from the database only:
 *   Premium  = user.subscriptionStatus "active" AND user.premiumUntil in the future
 *   Basic    = everything else (new accounts, old accounts without these fields, expired, cancelled)
 * Nothing the browser sends (localStorage, page variables, request bodies) can change it. Premium is switched on
 * only by an administrator's approval of a verified payment (routes/subscription.js) and lasts one calendar month.
 *
 * Limits (enforced on the server, lib/meeting-limits.js):
 *   Basic   - a meeting can run for 60 minutes in total (time while anyone is in it, counted per meeting code)
 *   Premium - no CloudDesk time limit (PREMIUM_MEETING_MAX_MINUTES in .env can set one)
 *   "My IP" (whose internet connection the shared Chrome tab / computer uses) - Premium for the person in control
 *
 * Payment settings (Setting "payments"): receiving Easypaisa number, USD price, and EITHER an exact PKR price OR a
 * USD->PKR rate set by the owner. No exchange rate is built in: without one, checkout says the price is not set yet.
 */
const { isAdmin } = require("./config");   // the two admin accounts: no plan limits at all
const User = require("../models/user");
const Setting = require("../models/setting");

const BASIC_MEETING_MINUTES = 60;
const PREMIUM_MEETING_MINUTES = Math.max(0, Number(process.env.PREMIUM_MEETING_MAX_MINUTES) || 0) || null;   // null = no limit
const DEFAULT_NUMBER = String(process.env.EASYPAISA_NUMBER || "03245549695").trim();
const DEFAULT_USD = 1;

/* ---------------- plan of an account ---------------- */
function planOfDoc(u, now = Date.now()) {
  if (isAdmin(u)) return "premium";                    // admins: no subscription needed, never limited
  const until = u && u.premiumUntil ? new Date(u.premiumUntil).getTime() : 0;
  const premium = !!u && u.subscriptionStatus === "active" && until > now;
  return premium ? "premium" : "basic";
}
// what the account page shows: active | expired | cancelled | none (never had Premium)
function statusOfDoc(u, now = Date.now()) {
  if (!u) return "none";
  if (planOfDoc(u, now) === "premium") return "active";
  if (u.subscriptionStatus === "cancelled") return "cancelled";
  if (u.subscriptionStatus === "active" || u.subscriptionStatus === "expired") return "expired";   // its month is over
  return "none";
}
const meetingLimitMinutes = plan => (plan === "premium" ? PREMIUM_MEETING_MINUTES : BASIC_MEETING_MINUTES);
function limitsOf(plan) {
  return { plan, meetingMinutes: meetingLimitMinutes(plan), myIp: plan === "premium", meetings: plan === "premium" ? null : BASIC_MEETING_ACCESS };
}

// short cache so the 1-second meeting sweep does not read the database every second; changed at once on approval
const cache = new Map();          // userId -> { plan, admin, at }
const CACHE_MS = 30000;
async function planOf(userId) {
  const id = String(userId || "");
  if (!id) return "basic";
  const c = cache.get(id);
  if (c && Date.now() - c.at < CACHE_MS) return c.plan;
  let plan = "basic", admin = false;
  try { const u = await User.findOne({ _id: id }).lean(); plan = planOfDoc(u); admin = isAdmin(u); } catch { plan = c ? c.plan : "basic"; admin = c ? c.admin : false; }
  cache.set(id, { plan, admin, at: Date.now() });
  return plan;
}
// meeting time limit (minutes, or null = none) for meetings created by this account: admins have none
async function meetingLimitMinutesOf(userId) {
  const plan = await planOf(userId);
  const c = cache.get(String(userId || ""));
  return c && c.admin ? null : meetingLimitMinutes(plan);
}
const forget = userId => cache.delete(String(userId || ""));

/* ---------------- one month ---------------- */
// same day next month; the 31st becomes the last day of a shorter month (31 Jan -> 28/29 Feb)
function addOneMonth(d) {
  const x = new Date(d);
  const day = x.getUTCDate();
  x.setUTCDate(1);
  x.setUTCMonth(x.getUTCMonth() + 1);
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate();
  x.setUTCDate(Math.min(day, last));
  return x;
}

/* ---------------- payment settings ---------------- */
const NUMBER_RE = /^03\d{9}$/;          // Pakistani mobile number, as Easypaisa shows it: 03XXXXXXXXX
function cleanSettings(v = {}) {
  const num = x => (typeof x === "number" && isFinite(x) && x > 0 ? Math.round(x * 100) / 100 : null);
  const s = {
    receivingNumber: NUMBER_RE.test(String(v.receivingNumber || "")) ? String(v.receivingNumber) : DEFAULT_NUMBER,
    accountTitle: String(v.accountTitle || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80),
    usdPrice: num(v.usdPrice) || DEFAULT_USD,
    pkrPrice: num(v.pkrPrice),            // exact price in PKR (preferred when set)
    usdToPkr: num(v.usdToPkr),            // or a rate set by the owner
    instructions: String(v.instructions || "").replace(/\r/g, "").slice(0, 1000),
    acceptingPayments: v.acceptingPayments === true     // manual Easypaisa submissions: OFF unless the owner turns them on
  };
  return s;
}
function pricePkr(s) {
  if (s.pkrPrice) return s.pkrPrice;
  if (s.usdToPkr) return Math.round(s.usdPrice * s.usdToPkr);       // whole rupees
  return null;                                                        // not configured: no checkout
}
async function getSettings() {
  let doc = null;
  try { doc = await Setting.findOne({ _id: "payments" }).lean(); } catch {}
  const s = cleanSettings((doc && doc.value) || {});
  return { ...s, amountPkr: pricePkr(s), configured: !!pricePkr(s), updatedAt: doc ? doc.updatedAt : null, updatedBy: doc ? doc.updatedBy : "" };
}
async function saveSettings(value, by) {
  const s = cleanSettings(value);
  const exists = await Setting.findOne({ _id: "payments" }).lean();
  if (exists) await Setting.updateOne({ _id: "payments" }, { $set: { value: s, updatedAt: new Date(), updatedBy: by } });
  else await Setting.create({ _id: "payments", value: s, updatedAt: new Date(), updatedBy: by });
  return getSettings();
}

/* ---------------- expiry sweep: an ended month turns the account back into Basic (also shown as "expired") ---------------- */
async function expireSweep() {
  const now = new Date();
  const ended = await User.find({ subscriptionStatus: "active", premiumUntil: { $lt: now } });
  for (const u of ended) {
    await User.updateOne({ _id: u._id, subscriptionStatus: "active" }, { $set: { subscriptionStatus: "expired" } });
    forget(u._id);
  }
  return ended.length;
}

// Card checkout on Safepay's hosted page (lib/safepay.js). Available only when the merchant credentials are set in
// the environment AND a PKR price is configured (no exchange rate is invented). Nothing is simulated.
function cardCheckout(settings) {
  const safepay = require("./safepay");
  if (!safepay.configured()) return { available: false, status: "awaiting_gateway", provider: "safepay", message: "Card checkout is not available yet: CloudDesk is setting up its payment provider. Premium cannot be bought online until then." };
  if (settings && !settings.configured) return { available: false, status: "price_not_set", provider: "safepay", message: "Card checkout is not available yet: the Premium price in PKR has not been set." };
  const env = safepay.config().env;
  return { available: true, status: "ready", provider: "safepay", env, amountPkr: settings ? settings.amountPkr : null, message: env === "sandbox" ? "Test mode (Safepay sandbox): no real money is charged." : "" };
}

/* ---- Basic: at most 3 different meetings per account (Premium: no limit) ----
   Counted on the server per ACCOUNT (not per browser/device/code entry): the distinct meeting codes the account
   entered while on Basic are stored on the user. Entering the same meeting again (reload, reconnect, second window)
   does not count again. Premium accounts are not limited and their meetings are not counted. */
const BASIC_MEETING_ACCESS = 3;
const accessLocks = new Map();
function lockUser(id, fn) {
  const prev = accessLocks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  accessLocks.set(id, tail);
  tail.then(() => { if (accessLocks.get(id) === tail) accessLocks.delete(id); });
  return run;
}
const quotaRefusal = () => ({ status: 403, code: "MEETING_QUOTA_REACHED", limit: BASIC_MEETING_ACCESS,
  message: `CloudDesk Basic includes ${BASIC_MEETING_ACCESS} meetings per account, and this account has used them. Upgrade to Premium for unlimited meetings.` });
// check only (join page, create): "" or a refusal
async function meetingAccessCheck(userId, code) {
  const u = await User.findOne({ _id: userId }).lean();
  if (!u || planOfDoc(u) === "premium") return "";
  const list = Array.isArray(u.meetingAccessCodes) ? u.meetingAccessCodes : [];
  if (code && list.includes(String(code).toUpperCase())) return "";
  return list.length >= BASIC_MEETING_ACCESS ? quotaRefusal() : "";
}
// the real entry (peer-join): count this meeting once, or refuse the 6th
function meetingAccessRecord(userId, code) {
  const id = String(userId), c = String(code).toUpperCase();
  return lockUser(id, async () => {
    const u = await User.findOne({ _id: id }).lean();
    if (!u || planOfDoc(u) === "premium") return "";
    const list = Array.isArray(u.meetingAccessCodes) ? u.meetingAccessCodes : [];
    if (list.includes(c)) return "";
    if (list.length >= BASIC_MEETING_ACCESS) return quotaRefusal();
    await User.updateOne({ _id: id }, { $set: { meetingAccessCodes: [...list, c] } });
    return "";
  });
}
async function meetingAccessOf(userId) {
  const u = await User.findOne({ _id: userId }).lean();
  const used = u && Array.isArray(u.meetingAccessCodes) ? u.meetingAccessCodes.length : 0;
  const premium = !!u && planOfDoc(u) === "premium";
  return { limit: premium ? null : BASIC_MEETING_ACCESS, used, remaining: premium ? null : Math.max(0, BASIC_MEETING_ACCESS - used) };
}

module.exports = {
  cardCheckout, BASIC_MEETING_ACCESS, meetingLimitMinutesOf, isAdmin, meetingAccessCheck, meetingAccessRecord, meetingAccessOf,
  BASIC_MEETING_MINUTES, PREMIUM_MEETING_MINUTES, NUMBER_RE,
  planOfDoc, statusOfDoc, planOf, forget, limitsOf, meetingLimitMinutes, addOneMonth,
  getSettings, saveSettings, cleanSettings, pricePkr, expireSweep
};
