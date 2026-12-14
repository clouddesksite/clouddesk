require("../lib/config");   // makes sure .env / JWT_SECRET are loaded before anything below uses them
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const User = require("../models/user");
const mailer = require("../lib/mailer");
const { userIdFromRequest } = require("../lib/auth");
const userSessions = require("../lib/user-sessions");   // 2.3.0 login sessions (admins can see and revoke them)
const audit = require("../lib/audit");

const router = express.Router();

/* =====================================================
   SIGN-UP WITH EMAIL VERIFICATION
     1. POST /api/auth/register         { name, email, password }  -> pending sign-up + code emailed
     2. POST /api/auth/register/verify  { email, code }             -> account created, logged in
        POST /api/auth/register/resend  { email }                   -> new code (cooldown + limits)
   The account exists only after the emailed code was checked. The password is hashed (bcrypt) at step 1 and
   kept only on the server; the code is stored as an HMAC, never logged, expires, allows 5 attempts and is single use.

   PASSWORD RESET
     POST /api/auth/send-code       { email, purpose: "reset" }
     POST /api/auth/verify-code     { email, code, purpose: "reset" } -> one-time verifyToken
     POST /api/auth/reset-password  { email, verifyToken, password }

   Email settings: see lib/mailer.js and backend/.env.example.
===================================================== */

const CODE_TTL_MS = Number(process.env.VERIFY_CODE_TTL_MS || 10 * 60 * 1000);      // a code is valid for 10 minutes
const RESEND_WAIT_MS = Number(process.env.VERIFY_RESEND_WAIT_MS || 60 * 1000);      // 60 s between two codes for one email
const MAX_SENDS_PER_HOUR = 5;           // codes per email per hour
const MAX_ATTEMPTS = 5;                 // wrong guesses allowed per code
const TOKEN_TTL_MS = 15 * 60 * 1000;    // reset verifyToken is valid for 15 minutes
const IP_SENDS_PER_HOUR = 30;           // all code emails from one visitor address per hour

const SECRET = process.env.MAIL_SECRET || crypto.randomBytes(32).toString("hex");

const pendingSignups = new Map();   // email -> { name, passwordHash, codeHash, expires, attempts, sends:[ts], busy }
const resetCodes = new Map();       // email -> { codeHash, expires, attempts, sends:[ts] }
const tokens = new Map();           // verifyToken -> { email, purpose, expires }
const hits = new Map();             // "bucket:ip" -> [timestamps]

/* ---------- helpers ---------- */

// 6-30 chars, letters/numbers/dots, @gmail.com (same rule as the frontend)
const isGmail = value =>
    /^(?!.*\.\.)[a-z0-9][a-z0-9.]{4,28}[a-z0-9]@gmail\.com$/i.test(String(value || "").trim());
const isEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
const normalize = email => String(email || "").trim().toLowerCase();
const oneLine = text => String(text || "").replace(/[\r\n]+/g, " ").trim();   // blocks header injection
const escapeHtml = text =>
    String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const escapeRegex = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// case-insensitive lookup, so older accounts saved with capital letters still work
const findByEmail = async email => {
    const user = await User.findOne({ email });
    if (user) return user;
    return User.findOne({ email: new RegExp("^" + escapeRegex(email) + "$", "i") });
};

const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");      // unpredictable (CSPRNG)
const hashCode = (purpose, email, code) => crypto.createHmac("sha256", SECRET).update(`${purpose}:${email}:${code}`).digest("hex");
const codeMatches = (purpose, email, code, hash) => {
    if (!hash || !/^\d{6}$/.test(code)) return false;
    const a = Buffer.from(hashCode(purpose, email, code)), b = Buffer.from(hash);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

function tooManyRequests(bucket, ip, limit, windowMs) {
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
    recent.push(now);
    hits.set(key, recent);
    return recent.length > limit;
}

// Per-email cooldown and hourly limit. Returns an error message, or "" when a new code may be sent now.
function sendLimit(entry) {
    if (!entry) return "";
    const now = Date.now();
    entry.sends = (entry.sends || []).filter(t => now - t < 60 * 60 * 1000);
    const last = entry.sends[entry.sends.length - 1] || 0;
    if (now - last < RESEND_WAIT_MS) return `Please wait ${Math.ceil((RESEND_WAIT_MS - (now - last)) / 1000)}s before requesting another code.`;
    if (entry.sends.length >= MAX_SENDS_PER_HOUR) return "Too many codes were requested for this email. Please try again in an hour.";
    return "";
}

setInterval(() => {                       // clean up expired entries
    const now = Date.now();
    for (const [k, v] of pendingSignups) if (v.expires < now && now - (v.sends[v.sends.length - 1] || 0) > 60 * 60 * 1000) pendingSignups.delete(k);
    for (const [k, v] of resetCodes) if (v.expires < now && now - (v.sends[v.sends.length - 1] || 0) > 60 * 60 * 1000) resetCodes.delete(k);
    for (const [k, v] of tokens) if (v.expires < now) tokens.delete(k);
    for (const [k, v] of hits) {
        const recent = v.filter(t => now - t < 60 * 60 * 1000);
        if (recent.length) hits.set(k, recent); else hits.delete(k);
    }
}, 5 * 60 * 1000).unref();

function codeEmail(code, reason) {
    const minutes = Math.round(CODE_TTL_MS / 60000);
    return {
        subject: "Your CloudDesk verification code",
        text: `Your CloudDesk verification code is ${code}.\n\nUse it to ${reason}. It expires in ${minutes} minutes.\nIf you did not ask for this, you can ignore this email.`,
        html: `
            <div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;border:1px solid #e5e7eb;border-radius:16px">
                <h2 style="margin:0 0 8px;color:#1f2937">CloudDesk</h2>
                <p style="color:#4b5563">Use this code to ${escapeHtml(reason)}:</p>
                <p style="font-size:34px;letter-spacing:10px;font-weight:700;color:#6366f1;margin:18px 0">${code}</p>
                <p style="color:#6b7280;font-size:13px">It expires in ${minutes} minutes. If you did not ask for this, you can ignore this email.</p>
            </div>`
    };
}

// "Remember me": a 30-day login; otherwise one day. The browser keeps a remembered login after it is closed.
// 2.3.0: every login is a recorded session (lib/user-sessions.js); the token carries its random session id
const loginToken = (user, remember, req, method) => {
    if (req) audit.log({ action: method === "signup" ? "user.signup" : "user.login", req, actor: { type: "user", id: String(user._id), name: user.name || user.email }, details: { method: method || "password", email: user.email } });
    return userSessions.issue(user, { remember: !!remember, req, method: method || "password" });
};
// isAdmin: decided by the server from the account's verified email (lib/config.js), only used to show the Admin links
const userView = user => ({ id: user._id, name: user.name, email: user.email, isAdmin: require("../lib/config").isAdmin(user) });
const mailNotReady = res => res.status(503).json({ message: "Email is not set up on this CloudDesk server yet, so verification codes cannot be sent. Please contact the site owner.", code: "MAIL_NOT_CONFIGURED" });


/* =====================================================
   1) REGISTER   POST /api/auth/register   { name, email, password }
===================================================== */
router.post("/register", async (req, res) => {
    try {
        const name = oneLine(req.body?.name).slice(0, 80);
        const email = normalize(req.body?.email);
        const password = String(req.body?.password || "");

        if (!name || !email || !password) return res.status(400).json({ message: "All fields are required." });
        if (!isGmail(email)) return res.status(400).json({ message: "Only Gmail addresses (name@gmail.com) are allowed." });
        if (password.length < 8 || password.length > 128) return res.status(400).json({ message: "Password must be 8 to 128 characters." });
        if (!mailer.isConfigured()) return mailNotReady(res);
        if (await findByEmail(email)) return res.status(409).json({ message: "This email is already registered. Please log in.", code: "EMAIL_TAKEN" });

        const existing = pendingSignups.get(email);
        const limit = sendLimit(existing);
        if (limit) return res.status(429).json({ message: limit, code: "RESEND_LIMIT" });
        if (tooManyRequests("send", req.ip, IP_SENDS_PER_HOUR, 60 * 60 * 1000)) return res.status(429).json({ message: "Too many requests. Please try again later." });

        const code = newCode();
        const entry = {
            name, passwordHash: await bcrypt.hash(password, 10),
            codeHash: hashCode("signup", email, code), expires: Date.now() + CODE_TTL_MS, attempts: 0,
            sends: [...(existing ? existing.sends : []), Date.now()]
        };
        try {
            await mailer.send({ to: email, ...codeEmail(code, "finish creating your CloudDesk account") });
        } catch (err) {
            if (existing) existing.sends = entry.sends;   // the attempt still counts against the limits
            return res.status(err.status || 502).json({ message: err.message, code: err.code });
        }
        pendingSignups.set(email, entry);
        res.json({ ok: true, email, expiresIn: Math.round(CODE_TTL_MS / 1000), resendIn: Math.round(RESEND_WAIT_MS / 1000) });
    } catch (error) {
        console.error("[auth] register error:", error.message);
        res.status(500).json({ message: "Sign-up failed: the server had a problem. See the Backend window for details." });
    }
});

/* =====================================================
   1b) RESEND   POST /api/auth/register/resend   { email }
===================================================== */
router.post("/register/resend", async (req, res) => {
    try {
        const email = normalize(req.body?.email);
        const entry = pendingSignups.get(email);
        if (!entry) return res.status(404).json({ message: "There is no sign-up waiting for this email. Please sign up again.", code: "NO_PENDING" });
        if (!mailer.isConfigured()) return mailNotReady(res);
        const limit = sendLimit(entry);
        if (limit) return res.status(429).json({ message: limit, code: "RESEND_LIMIT" });
        if (tooManyRequests("send", req.ip, IP_SENDS_PER_HOUR, 60 * 60 * 1000)) return res.status(429).json({ message: "Too many requests. Please try again later." });

        const code = newCode();
        entry.sends.push(Date.now());
        try {
            await mailer.send({ to: email, ...codeEmail(code, "finish creating your CloudDesk account") });
        } catch (err) {
            return res.status(err.status || 502).json({ message: err.message, code: err.code });
        }
        entry.codeHash = hashCode("signup", email, code);     // the previous code stops working
        entry.expires = Date.now() + CODE_TTL_MS;
        entry.attempts = 0;
        res.json({ ok: true, expiresIn: Math.round(CODE_TTL_MS / 1000), resendIn: Math.round(RESEND_WAIT_MS / 1000) });
    } catch (error) {
        console.error("[auth] resend error:", error.message);
        res.status(500).json({ message: "Could not send a new code. Please try again." });
    }
});

/* =====================================================
   2) VERIFY + CREATE THE ACCOUNT   POST /api/auth/register/verify   { email, code }
===================================================== */
router.post("/register/verify", async (req, res) => {
    const email = normalize(req.body?.email);
    const code = String(req.body?.code || "").trim();
    const entry = pendingSignups.get(email);
    try {
        if (!entry || !entry.codeHash) {
            return res.status(400).json({ message: entry ? "This code can no longer be used. Request a new code." : "There is no sign-up waiting for this email (the code may already have been used). Please sign up again.", code: "NO_PENDING" });
        }
        if (entry.busy) return res.status(409).json({ message: "Your account is being created. Please wait a moment." });
        if (entry.expires < Date.now()) {
            entry.codeHash = null;
            return res.status(400).json({ message: "This code has expired. Request a new code.", code: "CODE_EXPIRED" });
        }
        if (!codeMatches("signup", email, code, entry.codeHash)) {
            entry.attempts += 1;
            if (entry.attempts >= MAX_ATTEMPTS) {
                entry.codeHash = null;
                return res.status(429).json({ message: "Too many wrong attempts. Request a new code.", code: "TOO_MANY_ATTEMPTS" });
            }
            return res.status(400).json({ message: `Incorrect code. ${MAX_ATTEMPTS - entry.attempts} attempt(s) left.`, code: "CODE_WRONG" });
        }

        entry.busy = true;                                    // one account per verified sign-up, even with double clicks
        if (await findByEmail(email)) {
            pendingSignups.delete(email);
            return res.status(409).json({ message: "This email is already registered. Please log in.", code: "EMAIL_TAKEN" });
        }
        let user;
        try {
            user = await User.create({ name: entry.name, email, password: entry.passwordHash });
        } catch (err) {
            if (err && err.code === 11000) { pendingSignups.delete(email); return res.status(409).json({ message: "This email is already registered. Please log in.", code: "EMAIL_TAKEN" }); }
            throw err;
        }
        pendingSignups.delete(email);                         // the code is used up
        res.status(201).json({ message: "Signup successful", token: loginToken(user, false, req, "signup"), user: { id: user._id, name: user.name, email: user.email } });
    } catch (error) {
        console.error("[auth] verify error:", error.message);
        res.status(500).json({ message: "Sign-up failed: the server had a problem. See the Backend window for details." });
    } finally {
        if (entry) entry.busy = false;
    }
});


/* =====================================================
   PASSWORD RESET: send a code   POST /api/auth/send-code   { email, purpose: "reset" }
===================================================== */
router.post("/send-code", async (req, res) => {
    try {
        const email = normalize(req.body?.email);
        if (req.body?.purpose !== "reset") return res.status(400).json({ message: "Invalid request." });
        if (!isGmail(email)) return res.status(400).json({ message: "Only Gmail addresses (name@gmail.com) are allowed." });
        if (!mailer.isConfigured()) return mailNotReady(res);
        const existing = resetCodes.get(email);
        const limit = sendLimit(existing);
        if (limit) return res.status(429).json({ message: limit, code: "RESEND_LIMIT" });
        if (tooManyRequests("send", req.ip, IP_SENDS_PER_HOUR, 60 * 60 * 1000)) return res.status(429).json({ message: "Too many requests. Please try again later." });

        const sends = [...(existing ? existing.sends : []), Date.now()];
        const user = await findByEmail(email);
        if (!user) {
            // Same answer as success, so nobody can find out which emails have accounts.
            resetCodes.set(email, { codeHash: null, expires: 0, attempts: 0, sends });
            return res.json({ ok: true, resendIn: Math.round(RESEND_WAIT_MS / 1000) });
        }
        const code = newCode();
        try {
            await mailer.send({ to: email, ...codeEmail(code, "reset your CloudDesk password") });
        } catch (err) {
            if (existing) existing.sends = sends;
            return res.status(err.status || 502).json({ message: err.message, code: err.code });
        }
        resetCodes.set(email, { codeHash: hashCode("reset", email, code), expires: Date.now() + CODE_TTL_MS, attempts: 0, sends });
        res.json({ ok: true, resendIn: Math.round(RESEND_WAIT_MS / 1000) });
    } catch (error) {
        console.error("[auth] send-code error:", error.message);
        res.status(500).json({ message: "Something went wrong. Please try again." });
    }
});

/* =====================================================
   PASSWORD RESET: check the code   POST /api/auth/verify-code   { email, code, purpose: "reset" }
===================================================== */
router.post("/verify-code", (req, res) => {
    const email = normalize(req.body?.email);
    const code = String(req.body?.code || "").trim();
    if (req.body?.purpose !== "reset") return res.status(400).json({ message: "Invalid request." });
    const record = resetCodes.get(email);
    if (!record || !record.codeHash || record.expires < Date.now()) {
        if (record) record.codeHash = null;
        return res.status(400).json({ message: "This code has expired or was already used. Please request a new one.", code: "CODE_EXPIRED" });
    }
    if (!codeMatches("reset", email, code, record.codeHash)) {
        record.attempts += 1;
        if (record.attempts >= MAX_ATTEMPTS) { record.codeHash = null; return res.status(429).json({ message: "Too many wrong attempts. Please request a new code.", code: "TOO_MANY_ATTEMPTS" }); }
        return res.status(400).json({ message: "Incorrect code. Please check your email and try again.", code: "CODE_WRONG" });
    }
    record.codeHash = null;                                   // single use
    const verifyToken = crypto.randomBytes(32).toString("hex");
    tokens.set(verifyToken, { email, purpose: "reset", expires: Date.now() + TOKEN_TTL_MS });
    res.json({ ok: true, verifyToken });
});

function consumeVerifyToken(email, token, purpose) {
    const entry = tokens.get(String(token || ""));
    if (!entry) return false;
    tokens.delete(String(token));         // single use
    return entry.expires > Date.now() && entry.purpose === purpose && entry.email === normalize(email);
}

/* =====================================================
   PASSWORD RESET: new password   POST /api/auth/reset-password   { email, verifyToken, password }
===================================================== */
router.post("/reset-password", async (req, res) => {
    try {
        const email = normalize(req.body?.email);
        const password = String(req.body?.password || "");
        if (password.length < 8 || password.length > 128) return res.status(400).json({ message: "Password must be 8 to 128 characters." });
        if (!consumeVerifyToken(email, req.body?.verifyToken, "reset")) return res.status(400).json({ message: "Your verification expired. Please start again." });
        const user = await findByEmail(email);
        if (!user) return res.status(400).json({ message: "Your verification expired. Please start again." });
        user.password = await bcrypt.hash(password, 10);
        await user.save();
        res.json({ ok: true, message: "Password updated" });
    } catch (error) {
        console.error("[auth] reset-password error:", error.message);
        res.status(500).json({ message: "Could not update the password. Please try again." });
    }
});


/* =====================================================
   CONTACT US -> official inbox   POST /api/auth/contact   { name, email, message, screenshots? }
   screenshots: up to 3 pictures [{ data: base64 or data URL }], PNG / JPEG / WebP, 1.5 MB each,
   sent to the inbox as email attachments (not stored on the server)
===================================================== */
const MAX_CONTACT_SHOTS = 3, MAX_CONTACT_SHOT = 1.5 * 1024 * 1024;
// picture type from its first bytes (the type the browser claims is not trusted)
function imageType(buf) {
    if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return "";
}
router.post("/contact", async (req, res) => {
    try {
        const name = oneLine(req.body?.name).slice(0, 100);
        const email = oneLine(req.body?.email).slice(0, 200);
        const message = String(req.body?.message || "").trim().slice(0, 5000);
        if (!name || !isEmail(email) || message.length < 10) return res.status(400).json({ message: "Please fill in your name, a valid email and a message." });
        const shots = req.body?.screenshots == null ? [] : req.body.screenshots;
        if (!Array.isArray(shots) || shots.length > MAX_CONTACT_SHOTS) return res.status(400).json({ message: `You can attach up to ${MAX_CONTACT_SHOTS} screenshots.`, code: "TOO_MANY_SCREENSHOTS" });
        const attachments = [];
        for (const s of shots) {
            const data = s && typeof s.data === "string" ? s.data.replace(/^data:[^,]*,/, "") : "";
            if (!data || !/^[A-Za-z0-9+/=\s]+$/.test(data)) return res.status(400).json({ message: "A screenshot could not be read. Please choose it again.", code: "BAD_SCREENSHOT" });
            const buf = Buffer.from(data, "base64");
            if (!buf.length || buf.length > MAX_CONTACT_SHOT) return res.status(413).json({ message: "Each screenshot must be smaller than 1.5 MB.", code: "SCREENSHOT_TOO_LARGE" });
            const type = imageType(buf);
            if (!type) return res.status(400).json({ message: "Screenshots must be PNG, JPEG or WebP pictures.", code: "BAD_SCREENSHOT" });
            attachments.push({ filename: `screenshot-${attachments.length + 1}.${type.split("/")[1].replace("jpeg", "jpg")}`, content: buf, contentType: type });
        }
        if (tooManyRequests("contact", req.ip, 5, 60 * 60 * 1000)) return res.status(429).json({ message: "Too many messages. Please try again later." });
        if (!mailer.isConfigured()) return res.status(503).json({ message: "Email is not set up on this server yet. Please contact the site owner another way." });
        const cfg = mailer.mailConfig();
        const to = process.env.OFFICIAL_EMAIL || cfg.user || "";
        if (!to) return res.status(503).json({ message: "No inbox is configured for Contact Us messages (OFFICIAL_EMAIL)." });
        await mailer.send({
            to,
            replyTo: `"${name.replace(/"/g, "")}" <${email}>`,       // pressing Reply answers the visitor directly
            subject: `[CloudDesk Contact] New message from ${name}`,
            text: `Name: ${name}\nEmail: ${email}\n\n${message}` + (attachments.length ? `\n\nScreenshots attached: ${attachments.length}` : ""),
            attachments,
            html: `
                <div style="font-family:Arial,sans-serif;max-width:560px">
                    <h3 style="margin:0 0 12px">New Contact Us message</h3>
                    <p><b>Name:</b> ${escapeHtml(name)}<br><b>Email:</b> ${escapeHtml(email)}</p>
                    <p style="white-space:pre-wrap;padding:12px;background:#f3f4f6;border-radius:8px">${escapeHtml(message)}</p>
                    ${attachments.length ? `<p><b>Screenshots attached:</b> ${attachments.length}</p>` : ""}
                </div>`
        });
        res.json({ ok: true });
    } catch (error) {
        res.status(error.status || 500).json({ message: error.code ? error.message : "Could not send your message right now. Please try again later." });
    }
});


/* =====================================================
   LOGIN   POST /api/auth/login   { email, password }
===================================================== */
router.post("/login", async (req, res) => {
    try {
        const { password } = req.body || {};
        const email = normalize(req.body?.email);
        if (!email || !password) return res.status(400).json({ message: "Email and password are required" });
        if (!isEmail(email)) return res.status(400).json({ message: "Please enter a valid email address." });
        if (tooManyRequests("login", req.ip + ":" + email, 20, 15 * 60 * 1000)) return res.status(429).json({ message: "Too many login attempts. Please wait a few minutes." });
        const user = await findByEmail(email);
        if (!user || !(await bcrypt.compare(String(password), user.password))) {
            audit.log({ action: "user.login_failed", req, actor: { type: "user", id: user ? String(user._id) : "", name: email }, details: { email } });
            return res.status(401).json({ message: "Invalid email or password" });
        }
        if (user.suspended) {   // 2.3.0 suspended by the Super Admin
            audit.log({ action: "user.login_refused", req, actor: { type: "user", id: String(user._id), name: user.email }, details: { reason: "suspended" } });
            return res.status(403).json({ message: "This account is suspended. Please contact the CloudDesk administrator.", code: "ACCOUNT_SUSPENDED" });
        }
        res.json({ message: "Login successful", token: loginToken(user, !!req.body?.remember, req, "password"), remember: !!req.body?.remember, user: userView(user) });
    } catch (error) {
        console.error("[auth] login error:", error.message);
        res.status(500).json({ message: "Login failed: the server had a problem. See the Backend window for details." });
    }
});


/* =====================================================
   SESSION CHECK   GET /api/auth/me   (Bearer)  -> the logged-in user, or 401 when the login expired
===================================================== */
router.get("/me", async (req, res) => {
    const id = userIdFromRequest(req);
    if (!id) return res.status(401).json({ message: "Your login has expired. Please log in again.", code: "SESSION_EXPIRED" });
    try {
        const user = await User.findOne({ _id: id }).lean();
        if (!user) return res.status(401).json({ message: "This account no longer exists.", code: "SESSION_EXPIRED" });
        res.json({ user: userView(user) });
    } catch { res.status(500).json({ message: "Could not check the login" }); }
});

/* =====================================================
   LOG OUT   POST /api/auth/logout   (Bearer)  -> 2.3.0: the session is closed on the server too
===================================================== */
router.post("/logout", async (req, res) => {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    const p = userSessions.verify(token);
    if (!p) return res.json({ ok: true });
    try { await userSessions.endByToken(token); } catch {}
    audit.log({ action: "user.logout", req, actor: { type: "user", id: String(p.id) } });
    res.json({ ok: true });
});

/* =====================================================
   ONE-TIME LOGIN HAND-OFF (desktop app -> Google Chrome)
   POST /api/auth/handoff          (Bearer)  -> { code }   valid 2 minutes, usable once
   POST /api/auth/handoff/redeem   { code }  -> { token, user }
   The app uses it to open a meeting in Chrome already logged in (Chrome Access is accepted from Chrome).
   The code is random (32 bytes), short-lived and single-use; no password is ever passed around.
===================================================== */
const handoffs = new Map();                  // code -> { userId, remember, until }
const sweepMap = map => { const now = Date.now(); for (const [k, v] of map) if (v.until < now) map.delete(k); };
router.post("/handoff", (req, res) => {
    const id = userIdFromRequest(req);
    if (!id) return res.status(401).json({ message: "Please log in again.", code: "SESSION_EXPIRED" });
    sweepMap(handoffs);
    if (handoffs.size > 5000) return res.status(429).json({ message: "Too many hand-offs. Try again in a minute." });
    const code = crypto.randomBytes(32).toString("base64url");
    handoffs.set(code, { userId: id, remember: !!req.body?.remember, until: Date.now() + 2 * 60 * 1000 });
    res.json({ code, expiresIn: 120 });
});
router.post("/handoff/redeem", async (req, res) => {
    const code = String(req.body?.code || "");
    const h = handoffs.get(code);
    handoffs.delete(code);
    if (!h || h.until < Date.now()) return res.status(400).json({ message: "This link has expired. Go back to the CloudDesk app and try again.", code: "HANDOFF_EXPIRED" });
    let user = null;
    try { user = await User.findOne({ _id: h.userId }).lean(); } catch {}
    if (!user) return res.status(400).json({ message: "Account not found", code: "HANDOFF_EXPIRED" });
    if (user.suspended) return res.status(403).json({ message: "This account is suspended.", code: "ACCOUNT_SUSPENDED" });
    res.json({ token: loginToken(user, h.remember, req, "handoff"), remember: h.remember, user: userView(user) });
});

/* =====================================================
   GOOGLE SIGN-IN (OAuth 2.0 / OpenID Connect, authorization-code flow)
   Turned on by GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET in backend/.env (Google Cloud Console > APIs & Services >
   Credentials > OAuth client ID > Web application, redirect URI: <your server>/api/auth/google/callback).
   Google shows its own account chooser (prompt=select_account): accounts already signed in to the browser are listed.
   The password is only ever typed on Google's page; CloudDesk receives the verified email address and name.
   Website: Google -> /callback -> google-done.html (logged in).
   Desktop app: Google's page opens in the normal browser (Google does not allow sign-in inside embedded app windows,
   and that is where the accounts are signed in); the app waits on /google/desktop-poll with its own random nonce.
===================================================== */
const GOOGLE = () => ({
    id: process.env.GOOGLE_CLIENT_ID || "", secret: process.env.GOOGLE_CLIENT_SECRET || "",
    authUrl: process.env.GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
    issuers: ["https://accounts.google.com", "accounts.google.com", ...(process.env.GOOGLE_TEST_ISSUER ? [process.env.GOOGLE_TEST_ISSUER] : [])]
});
const googleOn = () => !!(GOOGLE().id && GOOGLE().secret);
const publicBase = req => (process.env.PUBLIC_URL || `${req.protocol}://${req.get("x-forwarded-host") || req.get("host")}`).replace(/\/+$/, "");
const desktopLogins = new Map();             // nonce -> { token, user, remember, until } (filled by the callback)
const NONCE_RE = /^[A-Za-z0-9_-]{32,128}$/;

router.get("/google/config", (req, res) => res.json({ enabled: googleOn() }));

router.get("/google/start", (req, res) => {
    if (!googleOn()) return res.status(503).send("Google sign-in is not set up on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in backend/.env).");
    const nonce = String(req.query.nonce || "");
    const desktop = req.query.desktop === "1";
    if (desktop && !NONCE_RE.test(nonce)) return res.status(400).send("Invalid sign-in request. Start again from the CloudDesk app.");
    const state = jwt.sign({ k: "google", r: req.query.remember === "1" ? 1 : 0, d: desktop ? nonce : "", n: crypto.randomBytes(12).toString("hex") }, process.env.JWT_SECRET, { expiresIn: "10m" });
    const g = GOOGLE();
    const url = new URL(g.authUrl);
    url.search = new URLSearchParams({ client_id: g.id, redirect_uri: publicBase(req) + "/api/auth/google/callback", response_type: "code",
        scope: "openid email profile", prompt: "select_account", state }).toString();
    res.redirect(url.toString());
});

router.get("/google/callback", async (req, res) => {
    const fail = msg => res.redirect("/google-done.html#error=" + encodeURIComponent(msg));
    let st;
    try { st = jwt.verify(String(req.query.state || ""), process.env.JWT_SECRET, { algorithms: ["HS256"] }); } catch { return fail("The sign-in took too long or was not started here. Please try again."); }
    if (st.k !== "google") return fail("Invalid sign-in request.");
    if (req.query.error) return fail(req.query.error === "access_denied" ? "Google sign-in was cancelled." : "Google sign-in failed: " + String(req.query.error).slice(0, 80));
    if (!googleOn()) return fail("Google sign-in is not set up on this server.");
    try {
        const g = GOOGLE();
        const r = await fetch(g.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ code: String(req.query.code || ""), client_id: g.id, client_secret: g.secret, redirect_uri: publicBase(req) + "/api/auth/google/callback", grant_type: "authorization_code" }) });
        const body = await r.json().catch(() => ({}));
        if (!r.ok || !body.id_token) return fail("Google did not confirm the sign-in (" + (body.error || r.status) + ").");
        // The ID token came straight from Google's token endpoint over HTTPS with our client secret (OpenID Connect
        // Core 3.1.3.7), so its claims are checked here without a separate signature download.
        const claims = JSON.parse(Buffer.from(String(body.id_token).split(".")[1] || "", "base64url").toString("utf8"));
        if (!g.issuers.includes(claims.iss) || claims.aud !== g.id || !(claims.exp * 1000 > Date.now())) return fail("Google's answer could not be verified.");
        if (!claims.email || claims.email_verified === false || claims.email_verified === "false") return fail("Your Google account's email address is not verified.");
        const email = normalize(claims.email);
        let user = await findByEmail(email);
        if (!user) {
            const name = oneLine(claims.name || email.split("@")[0]).slice(0, 80) || "CloudDesk user";
            // A Google account has no CloudDesk password: a random one is stored (hashed) and can be changed with Forgot password.
            user = await User.create({ name, email, password: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10) });
        }
        if (user.suspended) return fail("This CloudDesk account is suspended. Please contact the administrator.");   // 2.3.0
        const remember = !!st.r;
        const token = loginToken(user, remember, req, "google");
        if (st.d) {
            sweepMap(desktopLogins);
            desktopLogins.set(st.d, { token, user: userView(user), remember, until: Date.now() + 5 * 60 * 1000 });
            return res.redirect("/google-done.html#desktop=1");
        }
        res.redirect("/google-done.html#token=" + encodeURIComponent(token) + "&remember=" + (remember ? 1 : 0) + "&name=" + encodeURIComponent(user.name));
    } catch (err) {
        console.error("[auth] google sign-in error:", err.message);
        fail("Could not reach Google. Check the server's internet connection and try again.");
    }
});

// The desktop app asks every few seconds whether its sign-in in the browser has finished (once; then it is gone).
router.post("/google/desktop-poll", (req, res) => {
    const nonce = String(req.body?.nonce || "");
    if (!NONCE_RE.test(nonce)) return res.status(400).json({ message: "Invalid request" });
    const d = desktopLogins.get(nonce);
    if (!d || d.until < Date.now()) return res.status(202).json({ pending: true });
    desktopLogins.delete(nonce);
    res.json({ token: d.token, user: d.user, remember: d.remember });
});

// Quick check: open http://localhost:3000/api/auth/ping
router.get("/ping", (req, res) => {
    res.json({ ok: true, routes: ["register", "register/verify", "register/resend", "send-code", "verify-code", "reset-password", "contact", "login", "me", "handoff", "google"], google: googleOn(), mail: mailer.publicStatus() });
});

// When the server starts, test the email login once and write the result in the Backend window.
mailer.verify();

console.log("[auth] routes loaded: register, register/verify, register/resend, send-code, verify-code, reset-password, contact, login, me, handoff, google (" + (googleOn() ? "on" : "off: set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET") + ")");

module.exports = router;
