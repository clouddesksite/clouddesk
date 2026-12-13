/*
 * Admin account (2.2.0) - separate from user accounts.
 *
 * The admin page (/admin) has its own sign-in: admin username + admin password. Normal CloudDesk accounts can never
 * sign in there, and the admin account is not a user account. There is exactly one admin account (models/admin.js).
 *
 * Creating it (no terminal, no file editing):
 *  - On the computer where the server runs: open http://localhost:3000/admin -> "Create the admin account".
 *  - On live hosting: put ADMIN_USERNAME, ADMIN_PASSWORD (and ADMIN_EMAIL) in the hosting dashboard's environment
 *    settings once; the server creates the admin account at start-up (then the password can be removed there).
 * Forgotten password: "Forgot password?" sends a 6-digit code to the admin email (or, on the server computer itself,
 * a new password can be set directly). Changing name / email / password: "Account" on the admin page.
 *
 * Security:
 *  - Only a scrypt hash of the password is stored (random salt, N=32768). Strong passwords only.
 *  - 5 wrong tries lock the admin sign-in for 15 minutes (per IP address and for the account; doubling each time,
 *    up to 24 h); every wrong try waits a moment; a wrong username and a wrong password give the same answer.
 *  - Admin sessions: signed with their own key, 30 days, ended by "Sign out", and ALL end when the password changes.
 *  - "Create the admin account" only works while none exists AND only on the server computer (never through a dev
 *    tunnel / proxy).
 */
require("./config");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const Admin = require("../models/admin");

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const SESSION_MINUTES = 30 * 24 * 60;   // 30 days: the owner asked not to sign in again every 2 hours
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const MAX_LOCK_MS = 24 * 60 * 60 * 1000;
const RESET_MINUTES = 15;

/* ---------- passwords ---------- */
const scrypt = (password, salt, o = SCRYPT) => new Promise((resolve, reject) =>
  crypto.scrypt(String(password).normalize("NFKC"), Buffer.from(salt, "hex"), o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: SCRYPT.maxmem }, (e, k) => (e ? reject(e) : resolve(k))));

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = (await scrypt(password, salt)).toString("hex");
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen, salt, hash].join("$");
}
const DUMMY = "scrypt$32768$8$1$64$00000000000000000000000000000000$" + "0".repeat(128);
async function passwordMatches(password, stored) {
  const parts = String(stored || DUMMY).split("$");
  const [, N, r, p, keylen, salt, hash] = parts.length === 7 ? parts : DUMMY.split("$");
  const key = await scrypt(String(password || "").slice(0, 256), salt, { N: +N, r: +r, p: +p, keylen: +keylen });
  const want = Buffer.from(hash, "hex");
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}

const COMMON = ["password", "admin", "clouddesk", "qwerty", "123456", "letmein", "welcome", "iloveyou", "abc123", "pakistan"];
const USERNAME = /^[A-Za-z0-9._-]{3,32}$/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

function checkUsername(u) {
  return USERNAME.test(String(u || "").trim()) ? "" : "The admin username must be 3-32 characters: letters, numbers, dot, dash or underscore.";
}
function checkPassword(password, username) {
  const p = String(password || "");
  const u = String(username || "").trim().toLowerCase();
  if (p !== p.trim()) return "The admin password must not start or end with a space.";
  if (p.length < 12) return "The admin password must be at least 12 characters long.";
  if (p.length > 128) return "The admin password can be at most 128 characters long.";
  if (!/[a-z]/.test(p) || !/[A-Z]/.test(p) || !/[0-9]/.test(p) || !/[^A-Za-z0-9]/.test(p)) return "The admin password needs a capital letter, a small letter, a number and a symbol (for example ! @ # $).";
  if (u && p.toLowerCase().includes(u)) return "The admin password must not contain the admin username.";
  const plain = p.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (COMMON.some(w => plain.includes(w) && (plain.length - w.length < 6 || /^\d*$/.test(plain.replace(w, ""))))) return "This admin password is too easy to guess. Choose another one.";
  if (/^(.)\1+$/.test(p)) return "This admin password is too easy to guess. Choose another one.";
  return "";
}
function checkEmail(e) {
  const v = String(e || "").trim();
  return !v || (EMAIL.test(v) && v.length <= 200) ? "" : "Enter a valid email address (it is used for 'Forgot password').";
}
const fail = (message, code = "ADMIN_INVALID") => { const e = new Error(message); e.code = code; e.status = 400; return e; };

/* ---------- the admin account ---------- */
const getAdmin = () => Admin.findOne({ _id: "owner" });
const exists = async () => !!(await getAdmin());

async function createAdmin({ username, name, email, password }) {
  const problem = checkUsername(username) || checkPassword(password, username) || checkEmail(email);
  if (problem) throw fail(problem, "WEAK_ADMIN_PASSWORD");
  if (await exists()) throw fail("The admin account already exists.", "ADMIN_EXISTS");
  const u = String(username).trim();
  const admin = await Admin.create({
    _id: "owner", username: u, usernameKey: u.toLowerCase(), name: String(name || "").trim().slice(0, 60) || u,
    email: String(email || "").trim().toLowerCase(), passwordHash: await hashPassword(password),
    sessionVersion: crypto.randomBytes(16).toString("hex")
  });
  revoked.clear();
  return admin;
}

// fields: { username?, name?, email?, password? }. A new password or username ends every admin session.
async function updateAdmin(fields) {
  const admin = await getAdmin();
  if (!admin) throw fail("There is no admin account yet.", "ADMIN_MISSING");
  const set = {};
  const username = fields.username !== undefined && String(fields.username).trim() ? String(fields.username).trim() : admin.username;
  if (username !== admin.username) {
    const p = checkUsername(username); if (p) throw fail(p);
    set.username = username; set.usernameKey = username.toLowerCase();
  }
  if (fields.name !== undefined) set.name = String(fields.name || "").trim().slice(0, 60) || username;
  if (fields.email !== undefined) {
    const p = checkEmail(fields.email); if (p) throw fail(p);
    set.email = String(fields.email || "").trim().toLowerCase();
  }
  if (fields.password !== undefined && fields.password !== "") {
    const p = checkPassword(fields.password, username); if (p) throw fail(p, "WEAK_ADMIN_PASSWORD");
    set.passwordHash = await hashPassword(fields.password);
  }
  if (set.passwordHash || set.usernameKey) { set.sessionVersion = crypto.randomBytes(16).toString("hex"); revoked.clear(); }
  set.resetCodeHash = ""; set.resetExpires = null; set.resetTries = 0;
  await Admin.updateOne({ _id: "owner" }, { $set: set });
  return getAdmin();
}

// Always does the slow scrypt work, so a wrong username and a wrong password look exactly the same to an attacker.
// 2.2.2: the admin can sign in with the admin username OR the admin's recovery email (people often type their email),
// and a password copied with a space at the start or end still works.
const sameText = (a, b) => crypto.timingSafeEqual(crypto.createHash("sha256").update(String(a || "")).digest(), crypto.createHash("sha256").update(String(b || "")).digest());
async function verifyLogin(username, password) {
  const admin = await getAdmin();
  const who = String(username || "").trim().toLowerCase();
  const nameOk = !!admin && (sameText(who, admin.usernameKey) || (!!admin.email && sameText(who, String(admin.email).toLowerCase())));
  let passOk = await passwordMatches(password, admin ? admin.passwordHash : DUMMY);
  if (!passOk && admin && String(password || "") !== String(password || "").trim()) passOk = await passwordMatches(String(password).trim(), admin.passwordHash);
  return admin && nameOk && passOk ? admin : null;
}

// Live hosting without a terminal: ADMIN_USERNAME + ADMIN_PASSWORD (+ ADMIN_EMAIL) in the hosting's environment
// settings create the admin account once at start-up. Never overwrites an existing admin account.
async function bootstrapFromEnv() {
  const u = String(process.env.ADMIN_USERNAME || "").trim(), p = String(process.env.ADMIN_PASSWORD || "");
  if (!u || !p || u === "your-admin-username") return false;
  if (await exists()) return false;
  try {
    await createAdmin({ username: u, password: p, email: process.env.ADMIN_EMAIL || "", name: process.env.ADMIN_NAME || "" });
    console.log(`[admin] admin account "${u}" created from the ADMIN_USERNAME / ADMIN_PASSWORD settings. You can remove ADMIN_PASSWORD from the settings now.`);
    return true;
  } catch (e) {
    console.warn("[admin] could not create the admin account from ADMIN_USERNAME / ADMIN_PASSWORD: " + e.message);
    return false;
  }
}

// "npm run reset-admin" (scripts/reset-admin.js) leaves data/reset-admin.flag: the admin account is deleted at the next
// start, so a new one can be created on the server computer. Nothing else is touched.
async function resetFromFlag() {
  const fs = require("fs"), path = require("path");
  const flag = path.join(__dirname, "..", "data", "reset-admin.flag");
  if (!fs.existsSync(flag)) return false;
  await Admin.deleteMany({ _id: "owner" });
  revoked.clear();
  try { fs.unlinkSync(flag); } catch {}
  console.log("[admin] admin account removed (npm run reset-admin). Open http://localhost:3000/admin on this computer to create a new one.");
  return true;
}

// An admin name + password made with the earlier test build (backend/data/admin-credentials.json) becomes the admin
// account, so nothing has to be set up twice. The file is renamed afterwards.
async function migrateOldFile() {
  const fs = require("fs"), path = require("path");
  const file = path.join(__dirname, "..", "data", "admin-credentials.json");
  try {
    if (!fs.existsSync(file) || (await exists())) return false;
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!c || !c.username || !c.hash || !c.salt) return false;
    const u = String(c.username).trim();
    await Admin.create({
      _id: "owner", username: u, usernameKey: u.toLowerCase(), name: u, email: String(c.ownerEmail || "").toLowerCase(),
      passwordHash: ["scrypt", c.N || SCRYPT.N, c.r || SCRYPT.r, c.p || SCRYPT.p, c.keylen || SCRYPT.keylen, c.salt, c.hash].join("$"),
      sessionVersion: crypto.randomBytes(16).toString("hex")
    });
    fs.renameSync(file, file + ".migrated");
    console.log(`[admin] admin account "${u}" taken over from backend/data/admin-credentials.json`);
    return true;
  } catch (e) { console.warn("[admin] could not take over admin-credentials.json: " + e.message); return false; }
}

/* ---------- forgotten password: a 6-digit code to the admin email ---------- */
const codeHash = (admin, code) => crypto.createHmac("sha256", process.env.JWT_SECRET).update(`admin-reset:${admin.sessionVersion}:${code}`).digest("hex");
async function startReset() {
  const admin = await getAdmin();
  if (!admin || !admin.email) return null;
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  await Admin.updateOne({ _id: "owner" }, { $set: { resetCodeHash: codeHash(admin, code), resetExpires: new Date(Date.now() + RESET_MINUTES * 60000), resetTries: 0 } });
  return { code, email: admin.email, minutes: RESET_MINUTES };
}
// true when the code is right (and still valid); 5 wrong codes cancel it
async function checkResetCode(code) {
  const admin = await getAdmin();
  if (!admin || !admin.resetCodeHash || !admin.resetExpires || new Date(admin.resetExpires).getTime() < Date.now()) return false;
  const ok = /^\d{6}$/.test(String(code || "")) && crypto.timingSafeEqual(Buffer.from(codeHash(admin, String(code))), Buffer.from(admin.resetCodeHash));
  if (!ok) {
    const tries = (admin.resetTries || 0) + 1;
    await Admin.updateOne({ _id: "owner" }, { $set: tries >= 5 ? { resetCodeHash: "", resetExpires: null, resetTries: 0 } : { resetTries: tries } });
  }
  return ok;
}

/* ---------- the server computer itself (http://localhost:3000), never through a dev tunnel or proxy ---------- */
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
function isLocalRequest(req) {
  const remote = String((req.socket && req.socket.remoteAddress) || "");
  if (!LOOPBACK.test(remote)) return false;
  const h = req.headers || {};
  if (h["x-forwarded-for"] || h["x-forwarded-host"] || h["forwarded"] || h["x-real-ip"] || h["via"] || h["x-ms-client-tracking-id"]) return false;
  const host = String(h.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/* ---------- guessing protection ---------- */
const tries = new Map();   // key -> { fails, until, locks }
function lockInfo(keys) {
  const now = Date.now();
  let until = 0;
  for (const k of keys) { const t = tries.get(k); if (t && t.until > now) until = Math.max(until, t.until); }
  return until;
}
function failed(keys) {
  const now = Date.now();
  for (const k of keys) {
    const t = tries.get(k) || { fails: 0, until: 0, locks: 0 };
    t.fails += 1;
    if (t.fails >= MAX_FAILS) {
      t.locks += 1;
      t.until = now + Math.min(MAX_LOCK_MS, LOCK_MS * 2 ** (t.locks - 1));
      t.fails = 0;
    }
    tries.set(k, t);
  }
}
const succeeded = keys => keys.forEach(k => tries.delete(k));   // a correct sign-in / reset clears the wrong tries and any lock
const failsLeft = keys => Math.min(...keys.map(k => MAX_FAILS - ((tries.get(k) || {}).fails || 0)));
const resetTries = () => tries.clear();

/* ---------- admin sessions ---------- */
const revoked = new Map();   // jti -> expiry (ms)
const sessionKey = admin => crypto.createHmac("sha256", process.env.JWT_SECRET).update("clouddesk-admin-session:" + admin.sessionVersion).digest();

function issueSession(admin) {
  const jti = crypto.randomBytes(12).toString("hex");
  const token = jwt.sign({ typ: "admin", aid: "owner", jti }, sessionKey(admin), { algorithm: "HS256", expiresIn: SESSION_MINUTES * 60, audience: "clouddesk-admin" });
  return { token, expiresAt: new Date(Date.now() + SESSION_MINUTES * 60000).toISOString() };
}

// The admin account when the session token is valid, otherwise null.
async function checkSession(token) {
  if (!token) return null;
  const admin = await getAdmin();
  if (!admin) return null;
  try {
    const p = jwt.verify(String(token), sessionKey(admin), { algorithms: ["HS256"], audience: "clouddesk-admin" });
    if (p.typ !== "admin" || p.aid !== "owner" || revoked.has(p.jti)) return null;
    return admin;
  } catch { return null; }
}

function revokeSession(token) {
  const p = jwt.decode(String(token || ""));
  if (!p || !p.jti) return;
  revoked.set(p.jti, (p.exp || 0) * 1000);
  const now = Date.now();
  for (const [k, exp] of revoked) if (exp < now) revoked.delete(k);
}

const publicAdmin = a => (a ? { username: a.username, name: a.name || a.username, email: a.email || "", lastLoginAt: a.lastLoginAt || null, role: a.role || "superadmin", roleLabel: require("./admin-roles").roleLabel(a), permissions: require("./admin-roles").permissionsOf(a) } : null);

module.exports = {
  getAdmin, exists, createAdmin, updateAdmin, verifyLogin, passwordMatches, bootstrapFromEnv, migrateOldFile, resetFromFlag,
  checkUsername, checkPassword, checkEmail, startReset, checkResetCode, isLocalRequest,
  lockInfo, failed, succeeded, failsLeft, resetTries,
  issueSession, checkSession, revokeSession, publicAdmin, SESSION_MINUTES, MAX_FAILS, RESET_MINUTES
};
