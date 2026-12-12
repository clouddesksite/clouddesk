/*
 * Safepay hosted checkout (card payments on Safepay's own page: CloudDesk never sees a card number or CVV).
 * Protocol taken from Safepay's official Node SDK (github.com/getsafepay/safepay-node):
 *   create session : POST {API}/order/v1/init  { client: <public api key>, amount, currency, environment } -> data.token
 *   hosted page    : {CHECKOUT}/pay?beacon=<token>&order_id=..&redirect_url=..&cancel_url=..&env=..&source=custom&webhooks=true
 *   webhook        : header x-sfpy-signature = hex HMAC-SHA512(JSON.stringify(body.data), <webhook secret>)
 *
 * Credentials come ONLY from environment variables (never sent to the browser, never in the repository):
 *   SAFEPAY_ENV             sandbox (default) | production   - production is used only when set explicitly
 *   SAFEPAY_API_KEY         public merchant API key ("client") from the Safepay dashboard
 *   SAFEPAY_SECRET_KEY      merchant secret key (kept for the API; not needed for one-time checkout)
 *   SAFEPAY_WEBHOOK_SECRET  webhook signing secret from the Safepay dashboard
 *   APP_BASE_URL            public site address used for the return / cancel pages, e.g. https://clouddesk.example
 *   SAFEPAY_API_BASE / SAFEPAY_CHECKOUT_BASE   optional overrides (tests point these at a local stand-in server)
 * Without the API key + webhook secret + public address, checkout is reported as unavailable. Nothing is simulated.
 */
const crypto = require("crypto");

const URLS = {
  sandbox: { api: "https://sandbox.api.getsafepay.com", checkout: "https://sandbox.api.getsafepay.com/checkout" },
  production: { api: "https://api.getsafepay.com", checkout: "https://getsafepay.com/checkout" }
};

function config() {
  const env = String(process.env.SAFEPAY_ENV || "sandbox").trim().toLowerCase() === "production" ? "production" : "sandbox";
  const base = String(process.env.APP_BASE_URL || "").trim().replace(/\/+$/, "");
  return {
    env,
    apiKey: String(process.env.SAFEPAY_API_KEY || "").trim(),
    secretKey: String(process.env.SAFEPAY_SECRET_KEY || "").trim(),
    webhookSecret: String(process.env.SAFEPAY_WEBHOOK_SECRET || "").trim(),
    appBase: /^https?:\/\/[^\s/]+/.test(base) ? base : "",
    api: String(process.env.SAFEPAY_API_BASE || URLS[env].api).replace(/\/+$/, ""),
    checkout: String(process.env.SAFEPAY_CHECKOUT_BASE || URLS[env].checkout).replace(/\/+$/, "")
  };
}
function missing(c = config()) {
  const m = [];
  if (!c.apiKey) m.push("SAFEPAY_API_KEY");
  if (!c.webhookSecret) m.push("SAFEPAY_WEBHOOK_SECRET");
  if (!c.appBase) m.push("APP_BASE_URL");
  return m;
}
const configured = () => missing().length === 0;

// one payment session on Safepay; returns { token, url } - the customer pays on Safepay's page
async function createSession({ amount, currency, orderId }) {
  const c = config();
  if (missing(c).length) throw Object.assign(new Error("Safepay is not configured"), { code: "NOT_CONFIGURED" });
  const r = await fetch(c.api + "/order/v1/init", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: c.apiKey, amount, currency, environment: c.env }),
    signal: AbortSignal.timeout(15000)
  });
  let body = {}; try { body = await r.json(); } catch {}
  const token = body && body.data && typeof body.data.token === "string" ? body.data.token : "";
  if (!r.ok || !/^[A-Za-z0-9_-]{4,128}$/.test(token)) throw Object.assign(new Error("Safepay did not create the payment session (HTTP " + r.status + ")"), { code: "GATEWAY_ERROR" });
  const back = (state) => `${c.appBase}/subscription.html?checkout=${state}&order=${encodeURIComponent(orderId)}#pay`;
  const q = new URLSearchParams({ env: c.env, beacon: token, source: "custom", order_id: orderId, redirect_url: back("return"), cancel_url: back("cancel"), webhooks: "true" });
  return { token, url: `${c.checkout}/pay?${q}` };
}

// signature check: the SDK hashes JSON.stringify(body.data); the raw bytes of "data" are accepted too (same secret)
function verifyWebhook(body, rawBody, signature) {
  const secret = config().webhookSecret;
  const sig = String(signature || "").trim().toLowerCase();
  if (!secret || !/^[0-9a-f]{128}$/.test(sig) || !body || typeof body.data !== "object" || !body.data) return false;
  const want = Buffer.from(sig, "hex");
  const candidates = [JSON.stringify(body.data)];
  if (rawBody) {
    const m = /"data"\s*:\s*(\{[\s\S]*\})\s*(,\s*"[^"]*"\s*:[\s\S]*)?\}\s*$/.exec(rawBody.toString("utf8"));
    if (m) candidates.push(m[1]);
  }
  return candidates.some(s => {
    const got = crypto.createHmac("sha512", secret).update(Buffer.from(s)).digest();
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

// the fields CloudDesk needs, from the signed "data" object (Safepay nests the tracker in a few event shapes)
function parseEvent(data) {
  const d = data && typeof data === "object" ? data : {};
  const n = d.notification && typeof d.notification === "object" ? d.notification : d;
  const t = n.tracker && typeof n.tracker === "object" ? n.tracker : {};
  const pick = (...v) => v.find(x => x !== undefined && x !== null && x !== "");
  const tracker = String(pick(typeof n.tracker === "string" ? n.tracker : undefined, t.token, n.token, d.token) || "");
  const state = String(pick(n.state, t.state, d.state, n.status) || "").toUpperCase();
  const amount = Number(pick(n.amount, t.amount, d.amount));
  const currency = String(pick(n.currency, t.currency, d.currency) || "").toUpperCase();
  const meta = pick(n.metadata, t.metadata, d.metadata) || {};
  const orderId = String(pick(n.order_id, t.order_id, d.order_id, meta.order_id) || "");
  const reference = String(pick(n.reference, t.reference, d.reference, n.charge_id) || "");
  return { tracker, state, amount, currency, orderId, reference };
}
const PAID = new Set(["PAID", "CAPTURED", "COMPLETED", "SUCCEEDED"]);
const FAILED = new Set(["FAILED", "DECLINED", "ERROR"]);
const CANCELLED = new Set(["CANCELLED", "CANCELED", "VOIDED"]);
const REFUNDED = new Set(["REFUNDED", "PARTIALLY_REFUNDED", "REFUND", "CHARGEBACK", "REVERSED"]);
const outcome = state => (PAID.has(state) ? "paid" : FAILED.has(state) ? "failed" : CANCELLED.has(state) ? "cancelled" : REFUNDED.has(state) ? "refunded" : "other");

module.exports = { config, missing, configured, createSession, verifyWebhook, parseEvent, outcome };
