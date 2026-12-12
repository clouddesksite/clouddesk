/*
 * Admin access: every admin API call needs the login token of a CloudDesk user account whose VERIFIED email is one
 * of the two admin emails (lib/config.js ADMIN_EMAILS). The token is checked on the server (signature, expiry,
 * revoked / logged-out sessions) and the email is read from the database, never from anything the browser sends.
 * The admin page sends that login token in the X-Admin-Token header (or Authorization: Bearer).
 * Not logged in -> 401. Logged in as any other account -> 403.
 */
const { isAdmin } = require("./config");
const User = require("../models/user");
const userSessions = require("./user-sessions");

const adminTokenOf = req => {
  const h = String(req.get("authorization") || "");
  return String(req.get("x-admin-token") || (h.startsWith("Bearer ") ? h.slice(7) : ""));
};

// the admin (as req.admin) for an allowlisted, verified user login; null otherwise
async function adminFromRequest(req) {
  const id = userSessions.userIdFromToken(adminTokenOf(req));
  if (!id) return { status: 401 };
  const user = await User.findOne({ _id: id }).lean();
  if (!user) return { status: 401 };
  if (!isAdmin(user)) return { status: 403 };
  return { admin: { _id: String(user._id), username: user.email, name: user.name || user.email, email: user.email, role: "superadmin", lastLoginAt: null } };
}

async function requireAdmin(req, res, next) {
  res.set("Cache-Control", "no-store");
  try {
    const r = await adminFromRequest(req);
    if (r.status === 401) return res.status(401).json({ message: "Please log in with an admin account.", code: "ADMIN_LOGIN_REQUIRED" });
    if (r.status === 403) return res.status(403).json({ message: "This account is not an admin.", code: "ADMIN_FORBIDDEN" });
    req.admin = r.admin;
    next();
  } catch {
    res.status(500).json({ message: "Could not check the admin session" });
  }
}

module.exports = { requireAdmin, adminTokenOf, adminFromRequest };
