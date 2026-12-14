/*
 * ADMIN API (2.2.0). The admin account is separate from user accounts (lib/admin-auth.js, models/admin.js).
 *
 *   GET    /api/admin/status        -> { adminExists, canSetup, canResetHere, mailReady }            (anyone)
 *   POST   /api/admin/setup         -> create the admin account (only while none exists, only on the server computer)
 *   POST   /api/admin/login         -> { token, expiresAt, admin }   username + password; 5 wrong = locked 15 min
 *   POST   /api/admin/forgot        -> emails a 6-digit code to the admin email (same answer whatever was typed)
 *   POST   /api/admin/reset         -> { code, newPassword } -> new password + signed in
 *   POST   /api/admin/reset-here    -> { newPassword } only on the server computer itself (when email is not set up)
 *   --- admin session (X-Admin-Token) needed below ---
 *   POST   /api/admin/logout        -> ends this admin session
 *   GET    /api/admin/me            -> { admin }
 *   POST   /api/admin/account       -> change name / username / email / password (needs the current password)
 *   GET    /api/admin/users         -> { users: [...], stats, now }
 *   GET    /api/admin/users/:id     -> { user, connections: [...] }
 *   DELETE /api/admin/users/:id     -> deletes the user, their connections, meetings history and owned rooms
 *
 * User logins never give access here, and IP addresses, places and MAC addresses never reach a normal user.
 */
require("../lib/config");
const express = require("express");
const User = require("../models/user");
const Connection = require("../models/connection");
const Meeting = require("../models/meeting");
const Room = require("../models/room");
const { requireAdmin, requireAdminUser, adminTokenOf } = require("../lib/admin");
const adminAuth = require("../lib/admin-auth");
const mailer = require("../lib/mailer");
const { clientIp } = require("../lib/client-info");
const audit = require("../lib/audit");                       // 2.3.0 audit log
const { requirePerm } = require("../lib/admin-roles");       // 2.3.0 role-based permissions
const sub = require("../lib/subscription");                  // plan + Premium days left in the user list

const router = express.Router();
const pause = ms => new Promise(r => setTimeout(r, ms));
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use(requireAdminUser);   // only the two admin accounts (lib/config.js) may use the admin sign-in at all
const str = (v, max = 256) => (typeof v === "string" && v.length <= max ? v : null);
const locked = (res, until) => {
  res.set("Retry-After", String(Math.ceil((until - Date.now()) / 1000)));
  return res.status(429).json({ message: `Too many wrong tries. Admin sign-in is locked until ${new Date(until).toLocaleTimeString()}.`, code: "ADMIN_LOCKED", lockedUntil: new Date(until).toISOString() });
};
const sendErr = (res, e) => res.status(e.status || 500).json({ message: e.status ? e.message : "Something went wrong on the server.", code: e.code || "ADMIN_ERROR" });

/* ---------- signed out: status, first-time setup, sign in, forgotten password ---------- */

router.get("/status", async (req, res) => {
  try {
    const adminExists = await adminAuth.exists();
    const local = adminAuth.isLocalRequest(req);
    res.json({ adminExists, canSetup: !adminExists && local, onServerComputer: local, canResetHere: adminExists && local, mailReady: mailer.isConfigured(), sessionMinutes: adminAuth.SESSION_MINUTES });
  } catch (e) { sendErr(res, e); }
});

router.post("/setup", async (req, res) => {
  try {
    if (await adminAuth.exists()) return res.status(403).json({ message: "The admin account already exists. Sign in instead.", code: "ADMIN_EXISTS" });
    if (!adminAuth.isLocalRequest(req)) return res.status(403).json({ message: "The admin account can only be created on the computer where the CloudDesk server runs (open http://localhost:3000/admin there), or with ADMIN_USERNAME / ADMIN_PASSWORD in the hosting settings.", code: "SETUP_NOT_HERE" });
    const b = req.body || {};
    const username = str(b.username, 64), password = str(b.password), email = str(b.email || "", 200), name = str(b.name || "", 60);
    if (username === null || password === null || email === null || name === null) return res.status(400).json({ message: "Fill in the username and password.", code: "ADMIN_INVALID" });
    const admin = await adminAuth.createAdmin({ username, password, email, name });
    adminAuth.resetTries();
    console.log(`[admin] admin account "${admin.username}" created on the server computer`);
    audit.log({ action: "admin.setup", req, actor: { type: "admin", id: "owner", name: admin.name || admin.username } });
    res.json({ ok: true, admin: adminAuth.publicAdmin(admin), ...adminAuth.issueSession(admin) });
  } catch (e) { sendErr(res, e); }
});

let wrongInARow = 0;
function alertOwner(ip, count, ua) {
  try {
    if (!mailer.isConfigured()) return;
    const cfg = mailer.mailConfig();
    const fromAddr = (String(cfg.from || "").match(/<([^>]+)>/) || [])[1] || String(cfg.from || "");
    const to = [...new Set([cfg.user, fromAddr, process.env.OFFICIAL_EMAIL].map(x => String(x || "").trim().toLowerCase()).filter(x => /@/.test(x)))];
    if (!to.length) return;
    const when = new Date().toLocaleString();
    mailer.send({
      to: to.join(", "),
      subject: "CloudDesk security alert: wrong admin password entered " + count + " times",
      text: `Warning: someone entered a WRONG admin password ${count} times in a row on your CloudDesk admin page.\n\nTime: ${when}\nIP address: ${ip}\nBrowser: ${String(ua || "").slice(0, 200)}\n\nIf this was not you, check your admin account. After 5 wrong tries admin sign-in is locked for 15 minutes.`,
      html: `<p><b>Warning:</b> someone entered a <b>wrong admin password ${count} times</b> in a row on your CloudDesk admin page.</p><p>Time: ${when}<br>IP address: ${ip}<br>Browser: ${String(ua || "").slice(0, 200).replace(/[<>&]/g, "")}</p><p>If this was not you, check your admin account. After 5 wrong tries admin sign-in is locked for 15 minutes.</p>`
    }).then(() => console.warn(`[admin] security alert email sent (${count} wrong admin passwords)`), e => console.error("[admin] alert email failed:", e.message));
  } catch (e) { console.error("[admin] alert email:", e.message); }
}

router.post("/login", async (req, res) => {   // username OR recovery email + password
  const ip = clientIp(req);
  const keys = ["ip:" + ip, "account"];
  try {
    const until = adminAuth.lockInfo(keys);
    if (until) return locked(res, until);
    const username = str((req.body || {}).username, 64), password = str((req.body || {}).password);
    if (!username || !password) return res.status(400).json({ message: "Enter the admin username and password.", code: "ADMIN_LOGIN_INVALID" });
    const admin = await adminAuth.verifyLogin(username, password);
    if (!admin) {
      adminAuth.failed(keys);
      console.warn(`[admin] wrong admin username/password from ${ip}`);
      audit.log({ action: "admin.login_failed", req, category: "admin", actor: { type: "system", name: "unknown" }, details: { username } });
      // every 2nd wrong try in a row: a warning email to the site's main email address (the email account the server
      // sends from: GMAIL_USER / SMTP_USER / MAIL_FROM), and OFFICIAL_EMAIL if set
      wrongInARow += 1;
      if (wrongInARow % 2 === 0) alertOwner(ip, wrongInARow, req.get("user-agent"));
      await pause(400 + Math.floor(Math.random() * 400));
      const lockedNow = adminAuth.lockInfo(keys);
      if (lockedNow) return locked(res, lockedNow);
      const left = adminAuth.failsLeft(keys);
      return res.status(401).json({ message: wrongInARow === 1 ? "Wrong username or password. Please try again." : `Wrong username or password. The site owner has been warned by email. ${left} ${left === 1 ? "try" : "tries"} left before admin sign-in is locked.`, code: "ADMIN_LOGIN_FAILED", triesLeft: left });
    }
    adminAuth.succeeded(keys);
    wrongInARow = 0;
    const Admin = require("../models/admin");
    await Admin.updateOne({ _id: "owner" }, { $set: { lastLoginAt: new Date(), lastLoginIp: ip } });
    console.log(`[admin] admin signed in from ${ip}`);
    audit.log({ action: "admin.login", req, actor: { type: "admin", id: "owner", name: admin.name || admin.username } });
    res.json({ ok: true, admin: adminAuth.publicAdmin(admin), ...adminAuth.issueSession(admin) });
  } catch (e) { sendErr(res, e); }
});

const forgotHits = new Map();
router.post("/forgot", async (req, res) => {
  const ip = clientIp(req);
  const generic = { ok: true, message: "If you typed the admin username or the admin's recovery email, a 6-digit code has been sent to that recovery email (check Spam too). It is valid for 15 minutes. Other emails get nothing." };
  try {
    const now = Date.now();
    const recent = (forgotHits.get(ip) || []).filter(t => now - t < 15 * 60 * 1000);
    if (recent.length >= 3) return res.status(429).json({ message: "Too many requests. Please wait 15 minutes.", code: "ADMIN_LOCKED" });
    recent.push(now); forgotHits.set(ip, recent);
    if (!mailer.isConfigured()) return res.status(503).json({ message: "Email is not set up on this server, so no code can be sent. On the server computer you can set a new password directly.", code: "MAIL_NOT_READY" });
    const who = String(str((req.body || {}).who, 200) || "").trim().toLowerCase();
    const admin = await adminAuth.getAdmin();
    if (admin && !admin.email) return res.status(400).json({ message: "No recovery email is saved for the admin account, so no code can be sent. On the server computer press 'Set a new password here' (or run: npm run reset-admin in the backend folder).", code: "ADMIN_NO_EMAIL" });
    await pause(300 + Math.floor(Math.random() * 300));
    if (!admin || !who || (who !== admin.usernameKey && who !== admin.email) || !admin.email) return res.json(generic);
    const r = await adminAuth.startReset();
    await mailer.send({
      to: r.email,
      subject: "CloudDesk admin - password reset code",
      text: `Your CloudDesk admin password reset code is ${r.code}\n\nIt is valid for ${r.minutes} minutes. If you did not ask for it, ignore this email - your password stays the same.`,
      html: `<p>Your CloudDesk admin password reset code is</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${r.code}</p><p>It is valid for ${r.minutes} minutes. If you did not ask for it, ignore this email - your password stays the same.</p>`
    });
    console.log(`[admin] password reset code sent to the admin email (asked from ${ip})`);
    res.json(generic);
  } catch (e) {
    console.error("[admin] forgot:", e.message);
    res.status(502).json({ message: "The code could not be sent. Check the email settings of the server.", code: "MAIL_FAILED" });
  }
});

router.post("/reset", async (req, res) => {
  const ip = clientIp(req);
  const keys = ["reset-ip:" + ip, "reset"];                 // own counter: a locked sign-in never blocks the emailed code
  try {
    const until = adminAuth.lockInfo(keys);
    if (until) return locked(res, until);
    const code = String(str((req.body || {}).code, 12) || "").trim(), newPassword = str((req.body || {}).newPassword);
    if (!(await adminAuth.checkResetCode(code))) {
      adminAuth.failed(keys);
      await pause(400);
      return res.status(401).json({ message: "The code is wrong or has expired. Ask for a new code.", code: "ADMIN_CODE_WRONG" });
    }
    const admin = await adminAuth.updateAdmin({ password: newPassword || "" });
    adminAuth.resetTries();                                  // a new password: earlier wrong tries and locks are gone
    console.log(`[admin] admin password reset with an email code from ${ip}`);
    res.json({ ok: true, admin: adminAuth.publicAdmin(admin), ...adminAuth.issueSession(admin) });
  } catch (e) { sendErr(res, e); }
});

// On the server computer itself (http://localhost:3000/admin) a forgotten password can be replaced directly.
router.post("/reset-here", async (req, res) => {
  try {
    if (!adminAuth.isLocalRequest(req)) return res.status(403).json({ message: "This only works on the computer where the CloudDesk server runs.", code: "SETUP_NOT_HERE" });
    if (!(await adminAuth.exists())) return res.status(404).json({ message: "There is no admin account yet.", code: "ADMIN_MISSING" });
    const b = req.body || {};
    const admin = await adminAuth.updateAdmin({ password: str(b.newPassword) || "", ...(str(b.username, 64) && b.username.trim() ? { username: b.username } : {}), ...(typeof b.email === "string" && b.email.trim() ? { email: b.email.slice(0, 200) } : {}) });
    adminAuth.resetTries();
    console.log("[admin] admin password replaced on the server computer");
    res.json({ ok: true, admin: adminAuth.publicAdmin(admin), ...adminAuth.issueSession(admin) });
  } catch (e) { sendErr(res, e); }
});

/* ---------- everything below needs an admin session ---------- */
router.use(requireAdmin);

router.post("/logout", (req, res) => {
  adminAuth.revokeSession(adminTokenOf(req));
  audit.log({ action: "admin.logout", req, actor: audit.adminActor(req) });
  res.json({ ok: true });
});

router.get("/me", (req, res) => res.json({ ok: true, admin: adminAuth.publicAdmin(req.admin) }));

// Change name / username / email / password. Needs the current password; a new password or username ends every
// other admin session (this one gets a fresh session).
router.post("/account", async (req, res) => {
  const ip = clientIp(req);
  const keys = ["ip:" + ip, "account"];
  try {
    const until = adminAuth.lockInfo(keys);
    if (until) return locked(res, until);
    const b = req.body || {};
    if (!(await adminAuth.passwordMatches(str(b.currentPassword) || "", req.admin.passwordHash))) {
      adminAuth.failed(keys);
      await pause(400);
      return res.status(401).json({ message: "The current password is wrong.", code: "ADMIN_LOGIN_FAILED" });
    }
    const fields = {};
    for (const k of ["username", "name", "email"]) if (typeof b[k] === "string") fields[k] = b[k].slice(0, 200);
    if (typeof b.newPassword === "string" && b.newPassword) fields.password = b.newPassword.slice(0, 256);
    const admin = await adminAuth.updateAdmin(fields);
    console.log(`[admin] admin account details changed from ${ip}`);
    audit.log({ action: "admin.account_changed", req, actor: audit.adminActor(req), details: { newLoginDetails: !!(req.body && req.body.newPassword) } });
    res.json({ ok: true, message: "Saved.", admin: adminAuth.publicAdmin(admin), ...adminAuth.issueSession(admin) });
  } catch (e) { sendErr(res, e); }
});

const time = d => (d ? new Date(d).getTime() : 0);
const clientLabel = c => (c.client === "desktop-app" ? "Desktop app" : (c.browserName || "Browser"));

function connView(c) {
  return {
    id: c._id, client: c.client, clientLabel: clientLabel(c), browserName: c.browserName || "",
    ip: c.ip || "", city: c.city || "", region: c.region || "", country: c.country || "", locSource: c.locSource || "", locAccuracy: c.locAccuracy || 0,
    sameNetworkAsServer: !!c.sameNetworkAsServer,
    mac: c.client === "desktop-app" ? (c.mac || "") : "", otherMacs: c.client === "desktop-app" ? (c.otherMacs || []) : [],
    adapter: c.adapter || "", localIp: c.localIp || "", computerName: c.computerName || "", windowsVersion: c.windowsVersion || "",
    appVersion: c.appVersion || "", page: c.page || "", meetingCode: c.meetingCode || "",
    connectedAt: c.connectedAt || null, lastSeenAt: c.lastSeenAt || null, disconnectedAt: c.disconnectedAt || null,
    endReason: c.endReason || "", open: !c.disconnectedAt
  };
}

function userView(u, open) {
  const live = open.filter(c => String(c.userId) === String(u._id)).sort((a, b) => time(b.lastSeenAt) - time(a.lastSeenAt));
  const desk = live.find(c => c.client === "desktop-app");
  const meeting = live.find(c => c.meetingCode);
  const loc = u.lastLocation || {};
  return {
    id: String(u._id), name: u.name || "", email: u.email || "", role: u.role || "user", suspended: !!u.suspended,
    online: live.length > 0,
    clients: [...new Set(live.map(clientLabel))],
    lastClient: u.lastClient || "",
    ip: (live[0] && live[0].ip) || u.lastIp || "",
    city: (live[0] && live[0].city) || loc.city || "",
    region: (live[0] && live[0].region) || loc.region || "",
    country: (live[0] && live[0].country) || loc.country || "",
    locSource: (live[0] && live[0].locSource) || loc.source || "",
    mac: desk ? (desk.mac || "") : (u.lastMac || ""),
    computerName: desk ? (desk.computerName || "") : (u.lastComputerName || ""),
    meetingCode: meeting ? meeting.meetingCode : "",
    connections: live.length,
    lastSeenAt: (live[0] && live[0].lastSeenAt) || u.lastSeenAt || null,
    createdAt: u.createdAt || null,
    ...planView(u)
  };
}
// premium | basic, status (active / expired / cancelled / none), end date and whole days left (server clock)
function planView(u) {
  const plan = sub.planOfDoc(u);
  const until = u.premiumUntil ? new Date(u.premiumUntil) : null;
  const daysLeft = plan === "premium" && until ? Math.max(0, Math.ceil((until - Date.now()) / 86400000)) : null;
  const used = Array.isArray(u.meetingAccessCodes) ? u.meetingAccessCodes.length : 0;
  const limited = plan !== "premium" && !sub.isAdmin(u);
  return { plan, planStatus: sub.statusOfDoc(u), premiumUntil: until, daysLeft, planAdmin: sub.isAdmin(u),
    meetingsUsed: used, meetingsLimit: limited ? sub.BASIC_MEETING_ACCESS : null };
}

router.get("/users", requirePerm("users.view"), async (req, res) => {
  try {
    const [users, open] = await Promise.all([User.find({}), Connection.find({ disconnectedAt: null })]);
    const rows = users.map(u => userView(u, open)).sort((a, b) => (b.online - a.online) || (time(b.lastSeenAt) - time(a.lastSeenAt)));
    const stats = {
      total: rows.length,
      online: rows.filter(r => r.online).length,
      desktop: open.filter(c => c.client === "desktop-app").length,
      browser: open.filter(c => c.client !== "desktop-app").length,
      inMeetings: rows.filter(r => r.meetingCode).length
    };
    res.json({ users: rows, stats, now: new Date() });
  } catch (err) {
    console.error("[admin] users:", err.message);
    res.status(500).json({ message: "Could not load the users" });
  }
});

router.get("/users/:id", requirePerm("users.view"), async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ message: "Invalid user" });
    const user = await User.findOne({ _id: id });
    if (!user) return res.status(404).json({ message: "User not found" });
    const conns = await Connection.find({ userId: id });
    const open = conns.filter(c => !c.disconnectedAt);
    const list = conns.sort((a, b) => (!!a.disconnectedAt - !!b.disconnectedAt) || (time(b.lastSeenAt) - time(a.lastSeenAt))).slice(0, 300).map(connView);
    res.json({ user: userView(user, open), connections: list });
  } catch (err) {
    console.error("[admin] user:", err.message);
    res.status(500).json({ message: "Could not load this user" });
  }
});

// Reset a Basic account's meeting limit: the meetings it has used are forgotten, so it can join
// BASIC_MEETING_ACCESS new meetings again. A reason is required and the reset is written to the audit log.
router.post("/users/:id/reset-meetings", requirePerm("users.manage"), async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ message: "Invalid user" });
    const reason = String((req.body || {}).reason || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
    if (reason.length < 3) return res.status(400).json({ code: "REASON_REQUIRED", message: "Please write a short reason for this reset." });
    const user = await User.findOne({ _id: id });
    if (!user) return res.status(404).json({ message: "User not found" });
    if (sub.planOfDoc(user) === "premium" || sub.isAdmin(user)) return res.status(400).json({ code: "NO_LIMIT", message: "This account has no meeting limit, so there is nothing to reset." });
    const before = Array.isArray(user.meetingAccessCodes) ? user.meetingAccessCodes.length : 0;
    await User.updateOne({ _id: id }, { $set: { meetingAccessCodes: [] } });
    audit.log({ action: "user.meeting_limit_reset", req, actor: audit.adminActor(req), target: { type: "user", id }, details: { email: user.email, reason, usedBefore: before } });
    res.json({ ok: true, usedBefore: before, used: 0, limit: sub.BASIC_MEETING_ACCESS });
  } catch (err) {
    console.error("[admin] reset meetings:", err.message);
    res.status(500).json({ message: "Could not reset the meeting limit" });
  }
});

// Delete a user account for good: the account, its online-status history, its meetings history and the meetings
// it created. The person is signed out on their next request.
router.delete("/users/:id", requirePerm("users.delete"), async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ message: "Invalid user" });
    const user = await User.findOne({ _id: id });
    if (!user) return res.status(404).json({ message: "User not found" });
    const [conns, meetings, rooms] = await Promise.all([
      Connection.deleteMany({ userId: id }),
      Meeting.deleteMany({ userId: id }).catch(() => ({ deletedCount: 0 })),
      Room.deleteMany({ ownerId: id }).catch(() => ({ deletedCount: 0 }))
    ]);
    await User.deleteMany({ _id: id });
    console.log(`[admin] user ${user.email} deleted by the admin from ${clientIp(req)}`);
    audit.log({ action: "user.delete", req, actor: audit.adminActor(req), target: { type: "user", id }, details: { email: user.email } });
    res.json({ ok: true, deleted: { user: user.email, connections: conns.deletedCount || 0, meetings: meetings.deletedCount || 0, rooms: rooms.deletedCount || 0 } });
  } catch (err) {
    console.error("[admin] delete user:", err.message);
    res.status(500).json({ message: "Could not delete this user" });
  }
});

module.exports = router;
