// Binance Pay (personal account): the REAL server (harness, in-memory data); Binance's /sapi/v1/pay/transactions is
// replaced by a local stand-in, so no real Binance account, key or money is involved.
process.env.PORT = process.env.PORT || "3102";
for (const k of ["BINANCE_API_KEY", "BINANCE_API_SECRET", "BINANCE_API_BASE", "SAFEPAY_API_KEY", "SAFEPAY_WEBHOOK_SECRET"]) process.env[k] = "";
const path = require("path");
const crypto = require("crypto");
const harness = require("./harness");
const jwt = require(path.resolve(__dirname, "../backend/node_modules/jsonwebtoken"));
const sub = require(path.resolve(__dirname, "../backend/lib/subscription"));
const binance = require(path.resolve(__dirname, "../backend/lib/binance"));
const User = require(path.resolve(__dirname, "../backend/models/user"));
const BASE = "http://127.0.0.1:" + process.env.PORT;
let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name + (detail !== undefined ? "  [" + JSON.stringify(detail).slice(0, 300) + "]" : "")); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tok = id => jwt.sign({ id }, "test-secret");
async function req(method, p, { user, body } = {}) {
  const h = {};
  if (user) h.Authorization = "Bearer " + tok(user);
  if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let b = {}; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
}

// stand-in for Binance: checks the signature like Binance does, returns the owner's Pay history
const SECRET = "test-secret-" + crypto.randomBytes(6).toString("hex");
let history = [], calls = [], down = false;
let skew = 0;
binance._setFetch(async (url, opts = {}) => {
  const u = new URL(url);
  if (u.pathname === "/api/v3/time") return { ok: true, status: 200, json: async () => ({ serverTime: Date.now() + skew }) };
  calls.push({ path: u.pathname, key: (opts.headers || {})["X-MBX-APIKEY"] });
  if (down) throw new Error("connect ECONNREFUSED");
  const q = u.search.slice(1).replace(/&signature=.*$/, "");
  const ok = crypto.createHmac("sha256", SECRET).update(q).digest("hex") === u.searchParams.get("signature");
  if (!ok) return { ok: false, status: 400, json: async () => ({ code: -1022, msg: "Signature for this request is not valid." }) };
  // a server clock that is off: Binance refuses timestamps more than recvWindow away from its own time
  const ts = Number(u.searchParams.get("timestamp"));
  if (Math.abs(ts - (Date.now() + skew)) > 10000) return { ok: false, status: 400, json: async () => ({ code: -1021, msg: "Timestamp for this request is outside of the recvWindow." }) };
  const st = Number(u.searchParams.get("startTime")) || 0, et = Number(u.searchParams.get("endTime")) || Infinity;
  const page = history.filter(x => x.transactionTime >= st && x.transactionTime <= et).sort((x, y) => y.transactionTime - x.transactionTime).slice(0, 100);
  return { ok: true, status: 200, json: async () => ({ code: "000000", message: "success", success: true, data: page }) };
});
const tx = (id, amount, currency = "USDT", ago = 60000) => ({ orderType: "C2C", transactionId: id, transactionTime: Date.now() - ago, amount: String(amount), currency, payerInfo: { name: "Payer " + id } });

const A = "a30000000000000000000001", B = "b30000000000000000000002";
const plan = async id => sub.planOfDoc(await User.findOne({ _id: id }).lean());

(async () => {
  harness.userStore.push({ _id: A, name: "Bin A", email: "bina@example.com", password: "x" }, { _id: B, name: "Bin B", email: "binb@example.com", password: "x" });
  await sleep(2500);

  let r = await req("GET", "/api/subscription/binance", { user: A });
  check("without the API key Binance Pay is hidden", r.status === 200 && r.body.available === false, r);
  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "123456789" } });
  check("without the API key a check is refused", r.status === 409 && r.body.code === "CHECKOUT_UNAVAILABLE", r);

  Object.assign(process.env, { BINANCE_API_KEY: "test-key", BINANCE_API_SECRET: SECRET });
  r = await req("GET", "/api/subscription/binance", { user: A });
  check("with the key: available, price 1 USDT, QR and name", r.body.available === true && r.body.priceUsdt === 1 && r.body.qr === "img/binance-qr.jpg" && r.body.payName === "hamayilharam", r.body);
  r = await req("GET", "/api/subscription/binance");
  check("not logged in -> 401", r.status === 401, r);
  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "12<script>" } });
  check("a malformed Order ID is refused", r.status === 400 && r.body.code === "BAD_ORDER_ID", r);

  history = [tx("380000000000000001", 1), tx("380000000000000002", 0.5), tx("380000000000000003", 1, "BNB"), tx("380000000000000004", -1), tx("380000000000000005", 2), tx("380000000000000009", 1)];
  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "999999999999" } });
  check("an Order ID that is not in the history -> NOT_FOUND, still Basic", r.status === 404 && r.body.code === "NOT_FOUND" && await plan(A) === "basic", r);
  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "380000000000000002" } });
  check("0.5 USDT (less than the price) -> TOO_LITTLE", r.status === 409 && r.body.code === "TOO_LITTLE" && await plan(A) === "basic", r);
  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "380000000000000003" } });
  check("paid in BNB -> WRONG_CURRENCY", r.status === 409 && r.body.code === "WRONG_CURRENCY", r);
  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "380000000000000004" } });
  check("money SENT by the owner (negative) is not a payment -> NOT_RECEIVED", r.status === 409 && r.body.code === "NOT_RECEIVED", r);
  check("the API key goes in the header and the call is the Pay history", calls.filter(c => c.path !== "/api/v3/time").every(c => c.key === "test-key" && c.path === "/sapi/v1/pay/transactions"), calls);

  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: " 3800 0000 0000 0000 01 " } });
  check("a real 1 USDT payment -> Premium at once", r.status === 200 && r.body.ok && await plan(A) === "premium", r);
  const until = new Date(r.body.premiumUntil);
  const days = (until - Date.now()) / 86400000;
  check("Premium lasts about one month (28-31 days)", days > 27.9 && days < 31.1, days);
  r = await req("GET", "/api/subscription/me", { user: A });
  const pay = (r.body.payments || [])[0] || {};
  check("history shows it: binance, USDT 1, approved, Order ID", pay.method === "binance" && pay.currency === "USDT" && pay.amountPkr === 1 && pay.status === "approved" && pay.orderId === "380000000000000001" && r.body.pendingPayment === false, pay);

  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "380000000000000001" } });
  check("the same Order ID again by the same account -> already applied, no extra month", r.status === 200 && r.body.already === true && Math.abs(new Date((await User.findOne({ _id: A }).lean()).premiumUntil) - until) < 1000, r);
  r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000001" } });
  check("the same Order ID by ANOTHER account -> refused (used once)", r.status === 409 && r.body.code === "DUPLICATE_TRANSACTION" && await plan(B) === "basic", r);

  const [r1, r2] = await Promise.all([req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000009" } }), req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "380000000000000009" } })]);
  check("two accounts racing for one Order ID: exactly one wins", [r1, r2].filter(x => x.status === 200 && !x.body.already).length === 1, [r1.status, r2.status]);

  r = await req("POST", "/api/subscription/binance/verify", { user: A, body: { orderId: "380000000000000005" } });
  const until2 = new Date(r.body.premiumUntil);
  check("a second payment renews: the new month starts when the current one ends", r.status === 200 && until2 > until, { until, until2 });

  history = [tx("380000000000000077", 1, "USDT", 8 * 86400000)];
  r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000077" } });
  check("a payment older than 7 days is not accepted", r.status !== 200, r);

  // 250 newer payments in front of the one being looked up: found on the 3rd page
  history = Array.from({ length: 250 }, (_, i) => tx("5100000000" + String(i).padStart(4, "0"), 1, "USDT", 1000 + i * 1000));
  history.push(tx("380000000000000066", 1, "USDT", 3600000));
  r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000066" } });
  check("more than 100 newer payments: the older one is still found (pages)", r.status === 200 && r.body.ok && await plan(B) === "premium", r);

  // server clock 60 s behind Binance: the first call is refused (-1021), the clock is synced, the retry works
  skew = 60000;
  history = [tx("380000000000000055", 1)];
  r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000055" } });
  check("server clock off by 60 s: synced with Binance and accepted", r.status === 200 && r.body.ok, r);
  skew = 0;

  down = true;
  r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000088" } });
  check("Binance unreachable -> clear 502, nothing activated", r.status === 502 && r.body.code === "GATEWAY_ERROR", r);
  down = false;
  process.env.BINANCE_API_SECRET = "wrong-secret";
  r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "380000000000000089" } });
  check("a wrong secret (Binance refuses the signature) -> 502, nothing activated", r.status === 502, r);
  process.env.BINANCE_API_SECRET = SECRET;

  r = await req("POST", "/api/admin/billing/payments/x/approve", { user: A, body: {} });
  check("admin routes stay closed to customers", r.status === 401 || r.status === 403, r);

  for (let i = 0; i < 12; i++) r = await req("POST", "/api/subscription/binance/verify", { user: B, body: { orderId: "4000000000" + i } });
  check("more than 10 checks an hour -> 429", r.status === 429 && r.body.code === "RATE_LIMITED", r);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
