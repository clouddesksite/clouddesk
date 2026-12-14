// 2.6.0 Basic / Premium + manual Easypaisa verification: the REAL server (harness, in-memory data, port 3100).
// Test data only: no real payment, no Easypaisa call, no fake "successful payment" callback (there is none).
const path = require("path");
const harness = require("./harness");
const jwt = require(path.resolve(__dirname, "../backend/node_modules/jsonwebtoken"));
const limits = require(path.resolve(__dirname, "../backend/lib/meeting-limits"));
const sub = require(path.resolve(__dirname, "../backend/lib/subscription"));
const BASE = "http://127.0.0.1:" + process.env.PORT;
let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name + (detail !== undefined ? "  [" + (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 300) + "]" : "")); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tok = id => jwt.sign({ id }, "test-secret");
async function req(method, p, { user, admin, body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (user) h.Authorization = "Bearer " + tok(user);
  if (admin) h["X-Admin-Token"] = admin;
  // admin pages also need the CloudDesk login of one of the two admin accounts (lib/admin.js)
  if ((admin || p.startsWith("/api/admin/")) && !user) h.Authorization = "Bearer " + tok(ADMIN_USER);
  if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(BASE + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (raw) return r;
  let b = {}; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
}
const ADMIN_USER = "ad0000000000000000000001";
const U = { a: "a10000000000000000000001", b: "b10000000000000000000002", c: "c10000000000000000000003", d: "d10000000000000000000004", host: "e10000000000000000000005" };
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

(async () => {
  // existing accounts: created before 2.6.0, no subscription fields at all
  harness.userStore.push({ _id: ADMIN_USER, name: "Owner", email: "haramatif330@gmail.com", password: "x" });
  for (const [k, id] of Object.entries(U)) harness.userStore.push({ _id: id, name: "User " + k.toUpperCase(), email: k + "@example.com", password: "x" });
  await sleep(2500);

  /* ---------- plans + existing accounts ---------- */
  let r = await req("GET", "/api/subscription/plans");
  check("plans are public: Basic $0 (60 min meetings, no My IP) and Premium $1 (no meeting limit, My IP)", r.status === 200 && r.body.plans[0].usdPrice === 0 && r.body.plans[0].limits.meetingMinutes === 60 && !r.body.plans[0].limits.myIp && r.body.plans[1].usdPrice === 1 && r.body.plans[1].limits.meetingMinutes === null && r.body.plans[1].limits.myIp, r.body);
  check("plans: card checkout is reported as NOT available (no gateway integrated, nothing simulated)", r.body.cardCheckout && r.body.cardCheckout.available === false && r.body.cardCheckout.status === "awaiting_gateway", r.body.cardCheckout);
  check("plans: no PKR price is invented (not configured yet)", r.body.amountPkr === null && r.body.priceConfigured === false, r.body);
  r = await req("GET", "/api/subscription/me", { user: U.a });
  check("an existing account (no subscription fields) is Basic, status none, no payments", r.status === 200 && r.body.plan === "basic" && r.body.status === "none" && r.body.payments.length === 0, r.body);
  check("/me needs a login", (await req("GET", "/api/subscription/me")).status === 401);
  r = await req("POST", "/api/rooms", { user: U.a, body: { name: "Old account meeting", code: "SUBOLD1", options: { browserControl: false } } });
  check("an existing (Basic) account can still create a meeting", r.status === 200 || r.status === 201, r);

  /* ---------- checkout before the owner set a price ---------- */
  r = await req("GET", "/api/subscription/checkout", { user: U.a });
  check("checkout shows the Easypaisa number 03245549695, the account, and NO amount while the price is not set", r.status === 200 && r.body.receivingNumber === "03245549695" && r.body.amountPkr === null && r.body.priceConfigured === false && r.body.account.email === "a@example.com", r.body);
  r = await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TEST000001", amountPkr: 1 } });
  check("no payment can be submitted while the PKR price is not configured", r.status === 409 && r.body.code === "PRICE_NOT_CONFIGURED", r);

  /* ---------- admin: settings + permissions ---------- */
  r = await req("POST", "/api/admin/setup", { body: { username: "billing.admin", password: "Sub-Test#Pay-2026x", name: "Site Owner" } });
  const ADMIN = r.body.token;
  check("(setup) a Super Admin session", r.status === 200 && !!ADMIN, r);
  check("payment settings: no admin session -> 401", (await req("PUT", "/api/admin/billing/settings", { body: { pkrPrice: 560 } })).status === 401);
  check("payment settings: a normal USER login is refused (403, not an admin account)", (await req("PUT", "/api/admin/billing/settings", { user: U.a, body: { pkrPrice: 560 } })).status === 403);
  harness.adminStore[0].role = "monitor";
  r = await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { pkrPrice: 560 } });
  check("payment settings: an admin role without payments.settings (Monitor) -> 403", r.status === 403 && r.body.code === "ADMIN_FORBIDDEN", r);
  check("payments list: Monitor role -> 403", (await req("GET", "/api/admin/billing/payments", { admin: ADMIN })).status === 403);
  harness.adminStore[0].role = "superadmin";
  check("settings: a wrong Easypaisa number is refused", (await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { receivingNumber: "12345" } })).status === 400);
  check("settings: a negative price is refused", (await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { pkrPrice: -5 } })).status === 400);
  r = await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { pkrPrice: 560 } });
  check("manual Easypaisa submissions are OFF by default even with a price set", (await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TIDOFF0001", amountPkr: 560 } })).body.code === "PAYMENTS_PAUSED");
  r = await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { pkrPrice: 560, acceptingPayments: true, instructions: "Send the exact amount, then enter the TID." } });   // TEST value set by the "owner" in this test
  check("settings: the Super Admin sets an exact PKR price (test value)", r.status === 200 && r.body.amountPkr === 560 && r.body.configured && r.body.receivingNumber === "03245549695" && r.body.updatedBy === "Site Owner", r.body);
  r = await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { pkrPrice: null, usdToPkr: 280.5 } });
  check("settings: or a USD->PKR rate set by the owner (1 x 280.5 = 280.5 -> 281, whole rupees)", r.status === 200 && r.body.amountPkr === 281, r.body);
  r = await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { pkrPrice: 560, usdToPkr: null, receivingNumber: "03001234567" } });
  check("settings: the receiving number can be changed without code changes", r.body.receivingNumber === "03001234567", r.body);
  r = await req("PUT", "/api/admin/billing/settings", { admin: ADMIN, body: { receivingNumber: "03245549695" } });
  check("settings: changes are in the audit log with the administrator's name", harness.auditStore.some(l => l.action === "payments.settings_changed" && l.actorName === "Site Owner" && l.details.pkrPrice), harness.auditStore.filter(l => l.action === "payments.settings_changed").length);
  r = await req("GET", "/api/subscription/checkout", { user: U.a });
  check("checkout now shows the exact amount PKR 560 and the number", r.body.amountPkr === 560 && r.body.priceConfigured && r.body.receivingNumber === "03245549695", r.body);

  /* ---------- submission ---------- */
  check("payment: a malformed transaction ID is refused", (await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "<x>", amountPkr: 560 } })).status === 400);
  check("payment: a missing amount is refused", (await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TID100001", amountPkr: "abc" } })).status === 400);
  check("payment: a receipt that is not a picture is refused", (await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TID100001", amountPkr: 560, receipt: { data: Buffer.from("<script>alert(1)</script>").toString("base64") } } })).status === 400);
  check("payment: a receipt over 1.5 MB is refused", [413].includes((await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TID100001", amountPkr: 560, receipt: { data: Buffer.concat([PNG, Buffer.alloc(1700000)]).toString("base64") } } })).status));
  r = await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: " tid 100001 ", amountPkr: 560, userId: U.b, receipt: { data: "data:image/png;base64," + PNG.toString("base64") } } });
  check("payment submitted -> PENDING (normalised TID, receipt kept)", r.status === 201 && r.body.payment.status === "pending" && r.body.payment.transactionId === "TID100001" && r.body.payment.hasReceipt, r.body);
  const payA = r.body.payment && r.body.payment.id;
  check("payment: the account is the login's, a userId in the request is ignored", harness.paymentStore.find(p => String(p._id) === payA)?.userId === U.a);
  r = await req("GET", "/api/subscription/me", { user: U.a });
  check("a submitted payment does NOT activate Premium (still Basic, pending shown)", r.body.plan === "basic" && r.body.pendingPayment === true && r.body.payments[0].status === "pending", r.body);
  check("the customer's view has no admin note and no picture data", !("adminNote" in r.body.payments[0]) && !("receipt" in r.body.payments[0]));
  check("one pending payment at a time", (await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TID100002", amountPkr: 560 } })).body.code === "PAYMENT_PENDING");
  r = await req("POST", "/api/subscription/payments", { user: U.b, body: { transactionId: "tid100001", amountPkr: 560 } });
  check("duplicate transaction ID (another account, other spelling) is refused", r.status === 409 && r.body.code === "DUPLICATE_TRANSACTION", r);

  /* ---------- forging Premium from the browser does not work ---------- */
  r = await req("GET", "/api/subscription/me", { user: U.a, headers: { Cookie: "plan=premium", "X-Plan": "premium" } });
  check("headers / cookies claiming Premium change nothing", r.body.plan === "basic");
  const forged = jwt.sign({ id: U.a, plan: "premium", premium: true }, "test-secret");
  r = await fetch(BASE + "/api/subscription/me", { headers: { Authorization: "Bearer " + forged } }).then(x => x.json());
  check("a login token carrying plan=premium changes nothing (the database decides)", r.plan === "basic", r.plan);
  check("a forged token signed with another key is refused", (await fetch(BASE + "/api/subscription/me", { headers: { Authorization: "Bearer " + jwt.sign({ id: U.a }, "attacker") } })).status === 401);

  /* ---------- admin review ---------- */
  check("approve: a normal user is refused (401/403)", [401, 403].includes((await req("POST", `/api/admin/billing/payments/${payA}/approve`, { user: U.a, body: {} })).status));
  harness.adminStore[0].role = "auditor";
  check("approve: an admin role without payments.manage (Auditor) -> 403", (await req("POST", `/api/admin/billing/payments/${payA}/approve`, { admin: ADMIN, body: {} })).status === 403);
  harness.adminStore[0].role = "superadmin";
  r = await req("GET", "/api/admin/billing/payments?status=pending", { admin: ADMIN });
  const row = (r.body.payments || [])[0] || {};
  check("admin list: pending payment with account, TID, amounts, receipt info (no picture data in the list)", r.status === 200 && r.body.counts.pending === 1 && row.userEmail === "a@example.com" && row.transactionId === "TID100001" && row.amountPkr === 560 && row.expectedPkr === 560 && row.receiptType === "image/png" && !("receipt" in row), row);
  const rec = await req("GET", `/api/admin/billing/payments/${payA}/receipt`, { admin: ADMIN, raw: true });
  const recBuf = Buffer.from(await rec.arrayBuffer());
  check("admin can open the receipt: image/png, locked down (CSP none, nosniff)", rec.status === 200 && rec.headers.get("content-type") === "image/png" && /default-src 'none'/.test(rec.headers.get("content-security-policy") || "") && rec.headers.get("x-content-type-options") === "nosniff" && recBuf.equals(PNG));
  check("a user cannot open the receipt", [401, 403].includes((await req("GET", `/api/admin/billing/payments/${payA}/receipt`, { user: U.a })).status));
  const before = Date.now();
  r = await req("POST", `/api/admin/billing/payments/${payA}/approve`, { admin: ADMIN, body: { note: "Checked in Easypaisa app" } });
  const until = new Date(r.body.premiumUntil);
  const expect = sub.addOneMonth(new Date(r.body.subscriptionStart));
  check("approve -> Premium for exactly one calendar month", r.status === 200 && until.getTime() === expect.getTime() && new Date(r.body.subscriptionStart).getTime() >= before - 1000, r.body);
  r = await req("GET", "/api/subscription/me", { user: U.a });
  check("the account is now Premium (status active, end date, payment Verified)", r.body.plan === "premium" && r.body.status === "active" && new Date(r.body.premiumUntil).getTime() === until.getTime() && r.body.payments[0].status === "approved" && r.body.limits.meetingMinutes === null && r.body.limits.myIp, r.body);
  const stored = harness.paymentStore.find(p => String(p._id) === payA);
  check("payment record: verified date, administrator, note, subscription start + end", stored.status === "approved" && stored.decidedAt && stored.decidedByName === "Site Owner" && stored.adminNote === "Checked in Easypaisa app" && stored.subscriptionEnd.getTime() === until.getTime());
  r = await req("POST", `/api/admin/billing/payments/${payA}/approve`, { admin: ADMIN, body: {} });
  check("the same payment cannot be approved twice", r.status === 409 && r.body.code === "ALREADY_DECIDED", r);
  check("an approved payment cannot be rejected afterwards", (await req("POST", `/api/admin/billing/payments/${payA}/reject`, { admin: ADMIN, body: { note: "x" } })).status === 409);
  const twice = await Promise.all([1, 2].map(() => req("POST", `/api/admin/billing/payments/${payA}/approve`, { admin: ADMIN, body: {} })));
  check("parallel approvals of a decided payment are refused", twice.every(x => x.status === 409));
  check("approval is in the audit log with the administrator", harness.auditStore.some(l => l.action === "payment.approved" && l.actorName === "Site Owner" && l.details.transactionId === "TID100001"));

  /* ---------- amount mismatch ---------- */
  r = await req("POST", "/api/subscription/payments", { user: U.b, body: { transactionId: "TID200001", amountPkr: 500 } });
  const payB = r.body.payment && r.body.payment.id;
  check("a different amount is accepted only as PENDING and flagged (message says it will be checked)", r.status === 201 && /different/.test(r.body.message), r.body);
  r = await req("POST", `/api/admin/billing/payments/${payB}/approve`, { admin: ADMIN, body: { note: "ok" } });
  check("a mismatched amount cannot be approved by default", r.status === 409 && r.body.code === "AMOUNT_MISMATCH", r);
  r = await req("POST", `/api/admin/billing/payments/${payB}/approve`, { admin: ADMIN, body: { resolveMismatch: true } });
  check("... nor with 'accept' but without a note", r.status === 409, r);
  check("B is still Basic", (await req("GET", "/api/subscription/me", { user: U.b })).body.plan === "basic");
  r = await req("POST", `/api/admin/billing/payments/${payB}/approve`, { admin: ADMIN, body: { resolveMismatch: true, note: "Customer paid PKR 500 promo, owner agreed" } });
  check("an administrator can resolve it explicitly (accept + note) -> Premium", r.status === 200 && (await req("GET", "/api/subscription/me", { user: U.b })).body.plan === "premium");

  /* ---------- reject ---------- */
  r = await req("POST", "/api/subscription/payments", { user: U.c, body: { transactionId: "TID300001", amountPkr: 560 } });
  const payC = r.body.payment && r.body.payment.id;
  check("reject needs a note", (await req("POST", `/api/admin/billing/payments/${payC}/reject`, { admin: ADMIN, body: {} })).status === 400);
  r = await req("POST", `/api/admin/billing/payments/${payC}/reject`, { admin: ADMIN, body: { note: "TID not found in Easypaisa" } });
  const meC = (await req("GET", "/api/subscription/me", { user: U.c })).body;
  check("rejected payment: customer stays Basic, sees Rejected", r.status === 200 && meC.plan === "basic" && meC.payments[0].status === "rejected", meC);
  check("a rejected transaction ID cannot be submitted again (by anyone)", (await req("POST", "/api/subscription/payments", { user: U.d, body: { transactionId: "TID300001", amountPkr: 560 } })).body.code === "DUPLICATE_TRANSACTION");
  check("a transaction can never activate a second account: only A's record holds TID100001", harness.paymentStore.filter(p => p.transactionId === "TID100001").length === 1);

  /* ---------- renewal ---------- */
  const firstEnd = new Date((await req("GET", "/api/subscription/me", { user: U.a })).body.premiumUntil);
  r = await req("POST", "/api/subscription/payments", { user: U.a, body: { transactionId: "TID100099", amountPkr: 560 } });
  r = await req("POST", `/api/admin/billing/payments/${r.body.payment.id}/approve`, { admin: ADMIN, body: { note: "renewal" } });
  check("renewal while active: the new month starts when the current one ends", r.status === 200 && new Date(r.body.subscriptionStart).getTime() === firstEnd.getTime() && new Date(r.body.premiumUntil).getTime() === sub.addOneMonth(firstEnd).getTime(), r.body);

  /* ---------- month arithmetic ---------- */
  check("one month: 31 Jan -> 28 Feb (2027), 31 Jan -> 29 Feb (2028), 15 Mar -> 15 Apr", sub.addOneMonth(new Date("2027-01-31T10:00:00Z")).toISOString() === "2027-02-28T10:00:00.000Z" && sub.addOneMonth(new Date("2028-01-31T10:00:00Z")).toISOString() === "2028-02-29T10:00:00.000Z" && sub.addOneMonth(new Date("2027-03-15T08:30:00Z")).toISOString() === "2027-04-15T08:30:00.000Z");

  /* ---------- expiry + cancel ---------- */
  const ua = harness.userStore.find(u => u._id === U.a);
  ua.premiumUntil = new Date(Date.now() - 1000); sub.forget(U.a);
  r = await req("GET", "/api/subscription/me", { user: U.a });
  check("an ended month is Basic at once (status expired), even before the sweep", r.body.plan === "basic" && r.body.status === "expired", r.body);
  await sub.expireSweep();
  check("the expiry sweep marks it expired in the database", ua.subscriptionStatus === "expired");
  check("expired: My IP is no longer allowed by the plan", (await sub.planOf(U.a)) === "basic");
  check("cancel needs a note", (await req("POST", `/api/admin/billing/subscribers/${U.b}/cancel`, { admin: ADMIN, body: {} })).status === 400);
  r = await req("POST", `/api/admin/billing/subscribers/${U.b}/cancel`, { admin: ADMIN, body: { note: "refund requested" } });
  const meB = (await req("GET", "/api/subscription/me", { user: U.b })).body;
  check("an administrator can cancel Premium -> Basic, status cancelled", r.status === 200 && meB.plan === "basic" && meB.status === "cancelled", meB);
  r = await req("GET", "/api/admin/billing/subscribers", { admin: ADMIN });
  check("subscriber list shows the accounts with their status", r.status === 200 && r.body.subscribers.length === 2, r.body);

  /* ---------- website and desktop app: the same account, the same answer ---------- */
  const web = (await req("GET", "/api/subscription/me", { user: U.b, headers: { "User-Agent": "Mozilla/5.0 Chrome/140" } })).body;
  const app = (await req("GET", "/api/subscription/me", { user: U.b, headers: { "User-Agent": "Mozilla/5.0 CloudDesk/2.5.1 Electron/37" } })).body;
  check("the website and the desktop app get the same plan for the same account", web.plan === app.plan && web.status === app.status && web.payments.length === app.payments.length);

  /* ---------- My IP (asked by the owner's page) ---------- */
  harness.userStore.find(u => u._id === U.d).subscriptionStatus = "active";
  harness.userStore.find(u => u._id === U.d).premiumUntil = new Date(Date.now() + 86400000); sub.forget(U.d);
  harness.accessStore.push({ _id: "accbasic01", code: "SUBX", requesterUserId: U.c, requesterPid: "p1", ownerUserId: U.host, ownerPid: "p2", state: "active", mode: "chrome" });
  harness.accessStore.push({ _id: "accprem01", code: "SUBX", requesterUserId: U.d, requesterPid: "p1", ownerUserId: U.host, ownerPid: "p2", state: "active", mode: "desktop" });
  r = await req("GET", "/api/subscription/access/accbasic01/my-ip", { user: U.host });
  check("My IP: refused when the person in control is Basic", r.status === 200 && r.body.allowed === false && r.body.controllerPlan === "basic", r.body);
  r = await req("GET", "/api/subscription/access/accprem01/my-ip", { user: U.host });
  check("My IP: allowed when the person in control is Premium", r.body.allowed === true, r.body);
  check("My IP: someone outside the session cannot ask", (await req("GET", "/api/subscription/access/accprem01/my-ip", { user: U.a })).status === 404);
  harness.accessStore.find(s => s._id === "accprem01").state = "revoked";
  check("My IP: not allowed for an ended session", (await req("GET", "/api/subscription/access/accprem01/my-ip", { user: U.host })).body.allowed === false);

  /* ---------- meeting time limit (server) ---------- */
  async function join(code, user, pid, name) { return req("POST", "/api/signal/" + code, { user, body: { type: "peer-join", sender: pid, data: { name } } }); }
  const msgs = async (code, user, pid) => ((await req("GET", `/api/signal/${code}?after=0&me=${pid}`, { user })).body.messages || []);
  harness.roomStore.push({ _id: "rb1", name: "Basic meeting", code: "LIMB1", options: { browserControl: false }, ownerId: U.c, createdAt: new Date() });
  harness.roomStore.push({ _id: "rp1", name: "Premium meeting", code: "LIMP1", options: { browserControl: false }, ownerId: U.d, createdAt: new Date() });
  check("join a Basic host's meeting", (await join("LIMB1", U.c, "pc1", "Host C")).status === 200 && (await join("LIMB1", U.a, "pa1", "Guest A")).status === 200);
  await join("LIMP1", U.d, "pd1", "Host D");
  await sleep(4000);
  r = await req("GET", "/api/subscription/meeting/LIMB1", { user: U.a });
  check("meeting status: Basic host -> 3600 s limit, time is counted by the server", r.body.plan === "basic" && r.body.limitSeconds === 3600 && r.body.usedSeconds >= 1 && !r.body.ended, r.body);
  check("meeting status: Premium host -> no limit", (await req("GET", "/api/subscription/meeting/LIMP1", { user: U.d })).body.limitSeconds === null);
  limits._addUsed("LIMB1", 3600 - 115);                 // 58 minutes: 1 min 55 s left
  await sleep(2000);
  let m = await msgs("LIMB1", U.a, "pa1");
  check("58 minutes: the server warns everyone 'Your meeting will end in 2 minutes.' (plan-notice), nothing earlier", m.filter(x => x.type === "plan-notice").length === 1 && m.some(x => x.type === "plan-notice" && x.sender === "__server__" && x.data.message === "Your meeting will end in 2 minutes." && x.data.secondsLeft <= 120), m.filter(x => x.type === "plan-notice").map(x => x.data.message));
  r = await req("GET", "/api/subscription/meeting/LIMB1", { user: U.a });
  check("58 minutes: the server's counted time is kept (a page reload reads it back)", r.body.usedSeconds >= 3600 - 120 && !r.body.ended, r.body);
  limits._addUsed("LIMB1", 60);                         // 59 minutes
  await sleep(2000);
  m = await msgs("LIMB1", U.a, "pa1");
  check("59 minutes: 'Your meeting will end in 1 minute.' (the meeting is still on)", m.some(x => x.type === "plan-notice" && x.data.message === "Your meeting will end in 1 minute.") && !m.some(x => x.type === "plan-action"), m.filter(x => x.type === "plan-notice").map(x => x.data.message));
  limits._addUsed("LIMB1", 600);
  await sleep(2500);
  m = await msgs("LIMB1", U.a, "pa1");
  const endMsg = m.find(x => x.type === "plan-action");
  check("at 60 minutes the server ends the meeting for everyone (plan-action end, from the server)", !!endMsg && endMsg.sender === "__server__" && endMsg.data.action === "end" && /60-minute limit/.test(endMsg.data.message), m.map(x => x.type));
  check("warnings came before the end (2-minute and 1-minute notices only)", m.filter(x => x.type === "plan-notice").length === 2 && m.findIndex(x => x.type === "plan-notice") < m.findIndex(x => x.type === "plan-action"));
  r = await req("POST", "/api/signal/LIMB1", { user: U.a, body: { type: "offer", sender: "pa1", data: { to: "pc1", sdp: "x" } } });
  check("after the limit no signal is accepted (the call cannot be rebuilt by a modified page)", r.status === 410 && r.body.code === "PLAN_LIMIT_REACHED", r);
  r = await join("LIMB1", U.a, "pa2", "Guest A again");
  check("after the limit nobody can join the meeting again", r.status === 410 && r.body.code === "PLAN_LIMIT_REACHED", r);
  check("the end is saved on the meeting (survives a restart)", !!harness.roomStore.find(x => x.code === "LIMB1").options.endedByPlan && harness.roomStore.find(x => x.code === "LIMB1").options.planSeconds >= 3600);
  check("meeting status says ended", (await req("GET", "/api/subscription/meeting/LIMB1", { user: U.a })).body.ended === true);
  limits._addUsed("LIMP1", 5 * 3600);
  await sleep(2500);
  m = await msgs("LIMP1", U.d, "pd1");
  check("a Premium host's meeting goes on past 60 minutes (5 h counted, no end, no warning)", !m.some(x => x.type === "plan-action" || x.type === "plan-notice") && (await req("POST", "/api/signal/LIMP1", { user: U.d, body: { type: "peer-info", sender: "pd1", data: {} } })).status === 200);
  check("time is not reset by leaving and joining: the used time is kept per meeting code", (await req("GET", "/api/subscription/meeting/LIMP1", { user: U.d })).body.usedSeconds >= 5 * 3600);
  check("the limit is in the audit log", harness.auditStore.some(l => l.action === "meeting.plan_limit_reached" && l.targetId === "LIMB1"));

  /* ---------- Basic: at most 3 different meetings per account ---------- */
  const Q = "f30000000000000000000001", QP = "f30000000000000000000002";
  harness.userStore.push({ _id: Q, name: "Quota User", email: "quota@gmail.com", password: "x" },
    { _id: QP, name: "Quota Premium", email: "quotap@gmail.com", password: "x", subscriptionStatus: "active", premiumSince: new Date(), premiumUntil: new Date(Date.now() + 20 * 86400000) });
  for (let i = 1; i <= 8; i++) harness.roomStore.push({ _id: "rq" + i, name: "Quota " + i, code: "QUOTA" + i, options: { browserControl: false }, ownerId: U.host, createdAt: new Date() });
  let okJoins = 0;
  for (let i = 1; i <= 3; i++) if ((await join("QUOTA" + i, Q, "q" + i, "Quota User")).status === 200) okJoins++;
  check("Basic: 3 different meetings can be joined", okJoins === 3, okJoins);
  r = await req("GET", "/api/subscription/me", { user: Q });
  check("/me reports 3 of 3 meetings used", r.body.meetings && r.body.meetings.used === 3 && r.body.meetings.limit === 3, r.body.meetings);
  r = await join("QUOTA4", Q, "q4", "Quota User");
  check("Basic: the 4th meeting is refused with a Premium message (403 MEETING_QUOTA_REACHED)", r.status === 403 && r.body.code === "MEETING_QUOTA_REACHED" && /Premium/.test(r.body.message), r);
  check("refused meeting: the account did not enter it (not counted, not a member)", harness.userStore.find(u => u._id === Q).meetingAccessCodes.length === 3 && !harness.userStore.find(u => u._id === Q).meetingAccessCodes.includes("QUOTA4"));
  r = await join("QUOTA2", Q, "q2b", "Quota User");
  check("rejoining a meeting already counted (reconnect / another window) is allowed and not counted again", r.status === 200 && harness.userStore.find(u => u._id === Q).meetingAccessCodes.length === 3, r);
  check("the join page check refuses the 4th meeting too (GET /api/rooms/:code)", (await req("GET", "/api/rooms/QUOTA7", { user: Q })).body.code === "MEETING_QUOTA_REACHED");
  check("...but still opens a meeting already counted", (await req("GET", "/api/rooms/QUOTA3", { user: Q })).status === 200);
  r = await req("POST", "/api/rooms", { user: Q, body: { name: "Sixth own meeting", code: "QUOTAOWN", options: { browserControl: false } } });
  check("creating a new meeting is refused once 3 are used", r.status === 403 && r.body.code === "MEETING_QUOTA_REACHED", r);
  r = await req("POST", "/api/signal/QUOTA6", { user: Q, headers: { "User-Agent": "CloudDesk-Desktop/2.5.1 Electron", "X-Forwarded-For": "8.8.8.8", Cookie: "clouddesk-meetings=0" }, body: { type: "peer-join", sender: "other-device-1", data: { name: "Quota User" } } });
  check("another device / app / cleared browser (new participant id, other headers) is still refused: counted per account", r.status === 403 && r.body.code === "MEETING_QUOTA_REACHED", r);
  const raceRes = await Promise.all(["QUOTA7", "QUOTA8"].map((c, i) => join(c, U.b, "race" + i, "User B")));
  check("(other Basic account) is counted separately", raceRes.every(x => x.status === 200), raceRes.map(x => x.status));
  let pj = 0;
  for (let i = 1; i <= 8; i++) if ((await join("QUOTA" + i, QP, "qp" + i, "Quota Premium")).status === 200) pj++;
  check("Premium: no meeting limit (8 different meetings joined)", pj === 8, pj);
  // admin: reset a Basic account's meeting limit
  r = await req("GET", "/api/admin/users/" + Q, { admin: ADMIN });
  check("admin user details show meetings used 3 of 3", r.body.user && r.body.user.meetingsUsed === 3 && r.body.user.meetingsLimit === 3, r.body.user);
  check("reset meetings: no admin session -> 401", (await req("POST", "/api/admin/users/" + Q + "/reset-meetings", { body: { reason: "test reset" } })).status === 401);
  check("reset meetings: a normal user login is refused", [401, 403].includes((await req("POST", "/api/admin/users/" + Q + "/reset-meetings", { user: U.a, admin: ADMIN, body: { reason: "test reset" } })).status));
  r = await req("POST", "/api/admin/users/" + Q + "/reset-meetings", { admin: ADMIN, body: { reason: "" } });
  check("reset meetings: a reason is required (400)", r.status === 400 && r.body.code === "REASON_REQUIRED", r);
  r = await req("POST", "/api/admin/users/" + QP + "/reset-meetings", { admin: ADMIN, body: { reason: "test reset" } });
  check("reset meetings: refused for Premium (no limit)", r.status === 400 && r.body.code === "NO_LIMIT", r);
  r = await req("POST", "/api/admin/users/" + Q + "/reset-meetings", { admin: ADMIN, body: { reason: "test reset" } });
  check("reset meetings: OK, 3 used before, 0 now", r.status === 200 && r.body.usedBefore === 3 && r.body.used === 0, r);
  check("/me now reports 0 of 3 meetings used", (await req("GET", "/api/subscription/me", { user: Q })).body.meetings.used === 0);
  r = await join("QUOTA4", Q, "q4r", "Quota User");
  check("after the reset the 4th meeting can be joined", r.status === 200, r);
  for (const c of ["QUOTA5", "QUOTA6"]) await join(c, Q, "r" + c, "Quota User");
  check("...and the limit applies again after 3 new meetings", (await join("QUOTA7", Q, "q7r", "Quota User")).status === 403);

  // the user becomes Premium after an approved payment -> the 4th meeting opens
  Object.assign(harness.userStore.find(u => u._id === Q), { subscriptionStatus: "active", premiumSince: new Date(), premiumUntil: new Date(Date.now() + 20 * 86400000) });
  sub.forget(Q);
  check("after upgrading, the 4th meeting can be joined", (await join("QUOTA4", Q, "q6b", "Quota User")).status === 200);
  check("plans: Basic lists 3 meetings, Premium unlimited", (await req("GET", "/api/subscription/plans")).body.plans.map(x => x.limits.meetings).join(",") === "3,");

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
