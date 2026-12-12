/*
 * Admin access needs BOTH, checked on the server for every admin API call:
 *  1. the CloudDesk login (Authorization: Bearer <user token>) of one of the two admin accounts. The email is read
 *     from the database for the verified token (lib/config.js ADMIN_EMAILS), never from anything the browser sends.
 *     Not logged in -> 401, any other account -> 403. Even the admin sign-in form below is refused to everyone else.
 *  2. a valid admin session (X-Admin-Token header) from the admin account's own sign-in: admin username + admin
 *     password (lib/admin-auth.js).
 */
const { isAdmin } = require("./config");
const adminAuth = require("./admin-auth");
const User = require("../models/user");
const userSessions = require("./user-sessions");

const adminTokenOf = req => String(req.get("x-admin-token") || "");
const userTokenOf = req => { const h = String(req.get("authorization") || ""); return h.startsWith("Bearer ") ? h.slice(7) : ""; };

// 401 / 403 / null(ok) for the logged-in CloudDesk account of this request
async function allowlistRefusal(req) {
  const id = userSessions.userIdFromToken(userTokenOf(req));
  const user = id ? await User.findOne({ _id: id }).lean() : null;
  if (!user) return { status: 401, body: { message: "Please log in with an admin account.", code: "ADMIN_USER_LOGIN_REQUIRED" } };
  if (!isAdmin(user)) return { status: 403, body: { message: "This account is not an admin.", code: "ADMIN_FORBIDDEN" } };
  return null;
}

// only the two admin accounts may even use the admin sign-in (status, login, forgotten password, ...)
async function requireAdminUser(req, res, next) {
  res.set("Cache-Control", "no-store");
  try {
    const refusal = await allowlistRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    next();
  } catch {
    res.status(500).json({ message: "Could not check the login" });
  }
}

async function requireAdmin(req, res, next) {
  res.set("Cache-Control", "no-store");
  try {
    const refusal = await allowlistRefusal(req);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    const admin = await adminAuth.checkSession(adminTokenOf(req));
    if (!admin) return res.status(401).json({ message: "Please sign in as admin.", code: "ADMIN_LOGIN_REQUIRED" });
    req.admin = admin;
    next();
  } catch {
    res.status(500).json({ message: "Could not check the admin session" });
  }
}

module.exports = { requireAdmin, requireAdminUser, adminTokenOf };
