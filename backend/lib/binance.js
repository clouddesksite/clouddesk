/*
 * Binance Pay (personal account) - automatic Premium after the customer pastes their Binance Pay Order ID.
 *
 * The customer pays the owner's Binance Pay QR code in their own Binance app, then enters the Order ID shown in
 * their payment details. The server asks Binance (owner's READ-ONLY API key, kept only in backend/.env) for the
 * Pay transactions the owner RECEIVED in the last few days and looks for that Order ID. Premium is activated only
 * when it is found, was received (positive amount), is in USDT and is at least the Premium price. Each Order ID
 * can be used once (unique transactionId in the payments collection).
 *
 * .env (server only, never in the browser or on GitHub):
 *   BINANCE_API_KEY=...        API key with ONLY "Enable Reading" (no trading, no withdrawals), IP-restricted
 *   BINANCE_API_SECRET=...
 *   BINANCE_API_BASE=https://api.binance.com   (optional)
 *   BINANCE_PAY_NAME=hamayilharam              (optional: name shown under the QR code)
 */
require("./config");
const crypto = require("crypto");

const LOOKBACK_MS = 7 * 24 * 3600 * 1000;     // payments older than 7 days are not accepted
const ORDER_RE = /^[0-9A-Za-z]{6,40}$/;

const env = k => String(process.env[k] || "").trim();
function config() {
  return {
    key: env("BINANCE_API_KEY"), secret: env("BINANCE_API_SECRET"),
    base: (env("BINANCE_API_BASE") || "https://api.binance.com").replace(/\/+$/, ""),
    payName: env("BINANCE_PAY_NAME") || "hamayilharam"
  };
}
const configured = () => { const c = config(); return !!(c.key && c.secret && !/^your-/.test(c.key)); };
const normOrderId = v => String(v == null ? "" : v).replace(/\s+/g, "");

// for tests: replace the network call
let fetchImpl = (...a) => fetch(...a);
function _setFetch(f) { fetchImpl = f || ((...a) => fetch(...a)); }

class BinanceError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

// received Pay transactions in [startTime, now] (newest first, at most 100 per call)
async function payTransactions(startTime) {
  const c = config();
  if (!configured()) throw new BinanceError("Binance is not configured", "NOT_CONFIGURED");
  const q = new URLSearchParams({ startTime: String(startTime), limit: "100", recvWindow: "10000", timestamp: String(Date.now()) }).toString();
  const sig = crypto.createHmac("sha256", c.secret).update(q).digest("hex");
  let r;
  try {
    r = await fetchImpl(`${c.base}/sapi/v1/pay/transactions?${q}&signature=${sig}`, { headers: { "X-MBX-APIKEY": c.key }, signal: AbortSignal.timeout(15000) });
  } catch (err) { throw new BinanceError("Binance could not be reached: " + err.message, "UNREACHABLE"); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok || (body.code && body.code !== "000000" && body.success !== true)) {
    throw new BinanceError(`Binance answered ${r.status}: ${body.msg || body.message || "error"}`, r.status === 451 ? "REGION_BLOCKED" : "API_ERROR");
  }
  return Array.isArray(body.data) ? body.data : [];
}

/*
 * Look up one Order ID. Returns
 *   { ok: true, amount, currency, time, payer }               a received payment
 *   { ok: false, code: "NOT_FOUND" | "NOT_RECEIVED" | "WRONG_CURRENCY" | "TOO_LITTLE", ... }
 * Network / key problems throw BinanceError.
 */
async function findPayment(orderId, { priceUsdt }) {
  const id = normOrderId(orderId);
  const since = Date.now() - LOOKBACK_MS;
  const list = await payTransactions(since);
  const t = list.find(x => String(x.transactionId || "") === id || String(x.orderId || "") === id);
  if (!t) return { ok: false, code: "NOT_FOUND" };
  const amount = Number(t.amount);
  const currency = String(t.currency || "").toUpperCase();
  const time = Number(t.transactionTime) || 0;
  if (!(amount > 0) || (time && time < since)) return { ok: false, code: "NOT_RECEIVED" };
  if (currency !== "USDT") return { ok: false, code: "WRONG_CURRENCY", amount, currency };
  if (amount + 1e-9 < priceUsdt) return { ok: false, code: "TOO_LITTLE", amount, currency };
  const payer = t.payerInfo || {};
  return { ok: true, amount, currency, time: time ? new Date(time) : new Date(), payer: String(payer.name || "").slice(0, 80) };
}

module.exports = { config, configured, findPayment, normOrderId, ORDER_RE, BinanceError, _setFetch };
