/*
 * Email delivery for CloudDesk (verification codes, password reset, Contact Us).
 *
 * Configure ONE of these in backend/.env (never in source code):
 *   A) Any SMTP provider (Gmail, Outlook/Office 365, Brevo, SendGrid, Mailgun, Zoho, your host's mail server):
 *        SMTP_HOST=smtp.example.com
 *        SMTP_PORT=587                 (587 = STARTTLS, 465 = TLS from the start)
 *        SMTP_SECURE=false             (true for port 465; default: true only when SMTP_PORT is 465)
 *        SMTP_USER=login-name
 *        SMTP_PASS=password-or-api-key
 *        MAIL_FROM="CloudDesk <no-reply@example.com>"   (must be an address the provider lets you send from)
 *   B) Gmail shortcut (kept from earlier versions):
 *        GMAIL_USER=name@gmail.com
 *        GMAIL_APP_PASSWORD=16-letter Google App Password   (NOT the normal Gmail password)
 *
 * Secrets are never logged. Verification codes are never logged.
 */
require("./config");
const nodemailer = require("nodemailer");

const clean = v => String(v == null ? "" : v).trim().replace(/^["']|["']$/g, "");

function mailConfig() {
    const env = process.env;
    const host = clean(env.SMTP_HOST);
    if (host) {
        const port = Number(clean(env.SMTP_PORT) || 587);
        const secure = clean(env.SMTP_SECURE) ? clean(env.SMTP_SECURE).toLowerCase() === "true" : port === 465;
        const user = clean(env.SMTP_USER);
        const pass = clean(env.SMTP_PASS);
        const from = clean(env.MAIL_FROM) || (user.includes("@") ? `"CloudDesk" <${user}>` : "");
        const missing = [];
        if (!from) missing.push("MAIL_FROM");
        if (user && !pass) missing.push("SMTP_PASS");
        return { provider: "smtp", host, port, secure, user, pass, from, missing };
    }
    const gUser = clean(env.GMAIL_USER), gPass = clean(env.GMAIL_APP_PASSWORD).replace(/\s+/g, "");   // Google shows the App Password in 4 groups
    if (gUser || gPass) {
        const missing = [];
        if (!gUser) missing.push("GMAIL_USER");
        if (!gPass) missing.push("GMAIL_APP_PASSWORD");
        return { provider: "gmail", host: "smtp.gmail.com", port: 465, secure: true, user: gUser, pass: gPass, from: clean(env.MAIL_FROM) || `"CloudDesk" <${gUser}>`, missing };
    }
    return null;
}

function isConfigured() {
    const c = mailConfig();
    return !!c && !c.missing.length;
}

// Explains what is missing, for the server log and the health page (no secret values).
function setupProblem() {
    const c = mailConfig();
    if (!c) return "Email is not set up: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM (or GMAIL_USER and GMAIL_APP_PASSWORD) in backend/.env, then restart the server.";
    if (c.missing.length) return "Email setup is incomplete: " + c.missing.join(", ") + " missing in backend/.env.";
    return "";
}

let transport = null, transportKey = "";
function getTransport() {
    const c = mailConfig();
    if (!c || c.missing.length) throw Object.assign(new Error(setupProblem()), { code: "ENOTCONFIGURED" });
    const key = [c.host, c.port, c.secure, c.user, c.pass].join("|");
    if (transport && key === transportKey) return { transport, config: c };
    transport = nodemailer.createTransport({
        host: c.host, port: c.port, secure: c.secure,
        requireTLS: !c.secure && clean(process.env.SMTP_REQUIRE_TLS).toLowerCase() !== "false",   // never send the password unencrypted
        auth: c.user ? { user: c.user, pass: c.pass } : undefined,
        connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000
    });
    transportKey = key;
    return { transport, config: c };
}

const status = { checkedAt: 0, ok: null, problem: "" };

// Turns a provider error into (a) a clear fix for the server owner (log) and (b) a short message for the visitor.
function explain(err) {
    const code = err && err.code;
    const rc = Number(err && err.responseCode) || 0;
    if (code === "ENOTCONFIGURED") return { log: err.message, visitor: "Email is not set up on this CloudDesk server yet, so verification codes cannot be sent. Please contact the site owner.", code: "MAIL_NOT_CONFIGURED" };
    if (code === "EAUTH" || rc === 535 || rc === 534) return { log: "The email server rejected the login. Check SMTP_USER / SMTP_PASS (for Gmail: GMAIL_APP_PASSWORD must be a Google App Password made by the same account, with 2-Step Verification on).", visitor: "The verification email could not be sent because the server's email login was rejected. Please contact the site owner.", code: "MAIL_AUTH_FAILED" };
    if (["ETIMEDOUT", "ECONNECTION", "ESOCKET", "ENOTFOUND", "ECONNREFUSED", "EDNS", "ECONNRESET"].includes(code)) return { log: "The email server could not be reached (" + code + "). Check SMTP_HOST / SMTP_PORT / SMTP_SECURE, the internet connection and the firewall.", visitor: "The verification email could not be sent because the email server could not be reached. Please try again later.", code: "MAIL_UNREACHABLE" };
    if (code === "EENVELOPE" || rc === 550 || rc === 553 || rc === 554 || rc === 551) return { log: "The email server refused the sender or the recipient (" + (rc || code) + "). MAIL_FROM must be an address/domain your provider allows (verified sender).", visitor: "The verification email was refused by the email server. Check the address, or contact the site owner.", code: "MAIL_REJECTED" };
    if (code === "ETLS" || /certificate|tls|ssl/i.test(String(err && err.message))) return { log: "TLS problem with the email server: check SMTP_PORT / SMTP_SECURE (465 = true, 587 = false).", visitor: "The verification email could not be sent (secure connection to the email server failed). Please contact the site owner.", code: "MAIL_TLS_FAILED" };
    return { log: "Sending failed: " + String(err && err.message || err).slice(0, 200), visitor: "The verification email could not be sent. Please try again in a moment.", code: "MAIL_SEND_FAILED" };
}

async function send({ to, subject, text, html, replyTo, attachments }) {
    let config;
    try {
        const t = getTransport();
        config = t.config;
        const info = await t.transport.sendMail({ from: config.from, to, subject, text, html, replyTo, ...(attachments && attachments.length ? { attachments } : {}) });
        status.ok = true; status.problem = ""; status.checkedAt = Date.now();
        return info;
    } catch (err) {
        const e = explain(err);
        console.error("[mail] " + e.log);
        status.ok = false; status.problem = e.log; status.checkedAt = Date.now();
        throw Object.assign(new Error(e.visitor), { code: e.code, status: e.code === "MAIL_NOT_CONFIGURED" ? 503 : 502 });
    }
}

async function verify() {
    if (!isConfigured()) {
        status.ok = false; status.problem = setupProblem(); status.checkedAt = Date.now();
        console.warn("[mail] " + status.problem);
        return false;
    }
    try {
        const { transport: t, config } = getTransport();
        await t.verify();
        status.ok = true; status.problem = ""; status.checkedAt = Date.now();
        console.log(`[mail] email login OK (${config.provider}, ${config.host}:${config.port}) - verification emails can be sent.`);
        return true;
    } catch (err) {
        const e = explain(err);
        status.ok = false; status.problem = e.log; status.checkedAt = Date.now();
        console.error("[mail] email check FAILED: " + e.log);
        return false;
    }
}

function publicStatus() {
    const c = mailConfig();
    return { configured: isConfigured(), provider: c ? c.provider : "", ok: status.ok, problem: status.problem || setupProblem() };
}

module.exports = { send, verify, isConfigured, setupProblem, publicStatus, mailConfig };
