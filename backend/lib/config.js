/*
 * Loads backend/.env and makes sure the server can always start and log people in.
 *
 *  - .env is read from the backend folder no matter where "node server.js" is started from.
 *  - A missing JWT_SECRET used to make every login / signup fail with "Login failed".
 *    Now a random secret is created once and kept in backend/data/jwt-secret.txt, so
 *    people stay logged in across restarts. Set JWT_SECRET in .env to use your own.
 *  - Values that are still the placeholders from .env.example are treated as "not set".
 *
 * This file is safe to require many times; it only does its work once.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

if (!global.__clouddeskConfigLoaded) {
  global.__clouddeskConfigLoaded = true;

  const backendDir = path.join(__dirname, "..");
  require("dotenv").config({ path: path.join(backendDir, ".env"), quiet: true });

  const PLACEHOLDERS = {
    JWT_SECRET: ["replace-with-a-long-random-secret"],
    GMAIL_USER: ["your-address@gmail.com"],
    ADMIN_USERNAME: ["your-admin-username"],
    ADMIN_PASSWORD: ["your-strong-admin-password"],
    ADMIN_EMAIL: ["your-admin-email@gmail.com"],
    GMAIL_APP_PASSWORD: ["your-gmail-app-password"],
    OFFICIAL_EMAIL: ["your-inbox@example.com"],
    SMTP_HOST: ["smtp.example.com"],
    SMTP_USER: ["your-smtp-login"],
    SMTP_PASS: ["your-smtp-password-or-api-key"],
    MAIL_FROM: ["CloudDesk <no-reply@your-domain.com>"],
    TURN_URLS: ["turn:your-turn-host:3478,turns:your-turn-host:5349"],
    TURN_USERNAME: ["your-turn-username"],
    TURN_CREDENTIAL: ["your-turn-password"]
  };

  for (const [key, bad] of Object.entries(PLACEHOLDERS)) {
    const value = String(process.env[key] || "").trim().replace(/^["']|["']$/g, "");
    if (!value || bad.includes(value)) delete process.env[key];
    else process.env[key] = value;
  }

  if (!process.env.JWT_SECRET) {
    const dataDir = path.join(backendDir, "data");
    const file = path.join(dataDir, "jwt-secret.txt");
    // 2.2.1: a copy is also kept in the user's home folder (~/.clouddesk/jwt-secret.txt), so a NEW project folder
    // (a newer CloudDesk version unzipped next to the old one) keeps everybody logged in, the desktop app included.
    const homeFile = path.join(require("os").homedir(), ".clouddesk", "jwt-secret.txt");
    let secret = "";
    try { secret = fs.readFileSync(file, "utf8").trim(); } catch { /* first run */ }
    if (secret.length < 32 && !process.env.CLOUDDESK_TEST_NO_SECRET) { try { secret = fs.readFileSync(homeFile, "utf8").trim(); } catch {} }
    if (secret.length < 32) secret = crypto.randomBytes(48).toString("hex");
    for (const f of process.env.CLOUDDESK_TEST_NO_SECRET ? [file] : [file, homeFile]) {
      try {
        if (fs.existsSync(f) && fs.readFileSync(f, "utf8").trim() === secret) continue;
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, secret, { mode: 0o600 });
      } catch (err) {
        if (f === file) console.warn("[config] could not save the login secret (" + err.message + "). Logins will end when the server restarts.");
      }
    }
    process.env.JWT_SECRET = secret;
    console.log("[config] JWT_SECRET is not set in backend/.env - using an automatically created one (backend/data/jwt-secret.txt).");
  }
}

/*
 * Admin access: ONLY these two accounts (the verified email of the logged-in user account) are admins.
 * This is the one and only place the admin emails are kept; everything else uses isAdmin() / isAdminEmail().
 * Admins have no plan limits (no subscription needed, no meeting cap, no meeting time limit).
 */
const ADMIN_EMAILS = Object.freeze(["haramatif330@gmail.com", "hamayilfiza@gmail.com"]);
const isAdminEmail = email => ADMIN_EMAILS.includes(String(email || "").trim().toLowerCase());
const isAdmin = user => !!user && !user.suspended && isAdminEmail(user.email);

module.exports = { ADMIN_EMAILS, isAdminEmail, isAdmin };
