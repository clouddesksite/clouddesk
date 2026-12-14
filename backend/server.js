
const express = require("express");
const path = require("path");
const fs = require("fs");
const mongoose = require("mongoose");
const cors = require("cors");
require("./lib/config");   // loads backend/.env and guarantees a JWT_SECRET (see lib/config.js)

const app = express();
// Behind a Dev Tunnel / reverse proxy on this computer, take the visitor's address from X-Forwarded-For
// (otherwise every visitor looks like 127.0.0.1 and shares one rate limit).
// TRUST_PROXY in .env can name other trusted proxies (Express "trust proxy" syntax, e.g. "loopback, uniquelocal"
// or a number of hops); without it only a proxy on this same computer is trusted, so a visitor cannot fake an address.
if (typeof app.set === "function") {
    const tp = String(process.env.TRUST_PROXY || "").trim();
    app.set("trust proxy", !tp ? "loopback" : /^\d+$/.test(tp) ? Number(tp) : tp === "true" ? true : tp);
}

// Other websites may not call this API from a visitor's browser. Allowed: this site itself, the local machine, the
// CloudDesk Chrome extension, and anything listed in CORS_ORIGINS in backend/.env. (Calls without an Origin are not
// browser cross-site calls.)
const extraOrigins = String(process.env.CORS_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
app.use(cors((req, callback) => {
    const origin = req.headers.origin;
    let allowed = !origin;
    if (origin) {
        try {
            const u = new URL(origin);
            allowed = u.protocol === "chrome-extension:" || u.host === req.headers.host || u.host === req.headers["x-forwarded-host"]
                || u.hostname === "localhost" || u.hostname === "127.0.0.1" || extraOrigins.includes(origin);
        } catch { allowed = false; }
    }
    callback(null, { origin: allowed });
}));

// Security headers on every answer. 2.5.2: no inline scripts (all page scripts are files in js/), so script-src is
// 'self' only. Inline styles stay allowed: the pages and scripts set style attributes.
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://images.unsplash.com",   // 2.2.1: the people in the home page's meeting picture
    "media-src 'self' blob:",
    "connect-src 'self' https: wss: data: blob:",   // Chrome Access decodes its pictures with fetch("data:...")
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
].join("; ");
// 2.5.3: browser features. Only what CloudDesk uses is allowed, and only for its own pages ("self"): camera and
// microphone (meetings), display-capture (Share / Desktop Access), geolocation (optional location in the presence
// view), fullscreen (Desktop Access view), clipboard-write (copy the meeting code), autoplay (remote video and audio),
// picture-in-picture (the browser's own video button). Everything else is switched off for every frame.
const PERMISSIONS_POLICY = [
    "camera=(self)", "microphone=(self)", "display-capture=(self)", "geolocation=(self)", "fullscreen=(self)",
    "clipboard-write=(self)", "autoplay=(self)", "picture-in-picture=(self)",
    "clipboard-read=()", "payment=()", "usb=()", "serial=()", "hid=()", "bluetooth=()", "midi=()",
    "accelerometer=()", "gyroscope=()", "magnetometer=()", "screen-wake-lock=()", "xr-spatial-tracking=()",
    "idle-detection=()", "publickey-credentials-get=()", "browsing-topics=()"
].join(", ");
app.disable("x-powered-by");
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    res.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
    // 2.5.3: COOP - other sites' windows cannot keep a handle to CloudDesk pages (no page here relies on window.opener;
    // Google sign-in is a redirect, the extension talks through the page's own window). CORP - CloudDesk's files can
    // be loaded only by CloudDesk itself (www. included); navigations and CORS API calls are not affected.
    // Not sent: COEP (require-corp would block the home page pictures and Google Fonts, which are
    // served without CORP / CORS headers).
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=15552000");
    if (req.path === "/admin.html" || req.path === "/admin" || req.path.startsWith("/api/admin")) {   // admin data never cached; never in search engines
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        res.setHeader("Cache-Control", "no-store");
    }
    next();
});
// 2.6.0 the Premium payment form may carry a receipt picture (max 1.5 MB as base64): a larger body for that route only
app.use("/api/subscription/payments", express.json({ limit: "2.5mb" }));
app.use("/api/subscription/safepay/webhook", express.json({ limit: "64kb", verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use("/api/auth/contact", express.json({ limit: "7mb" }));   // Contact Us: up to 3 screenshots (1.5 MB each)
app.use(express.json());

// General limit per visitor for the whole API (signaling polls several times a second, so it has its own higher limit).
// Login, sign-up and access requests have their own, much stricter limits in their routes.
const apiHits = new Map();
const API_LIMIT_PER_MIN = 1200, SIGNAL_LIMIT_PER_MIN = 3000;
app.use("/api", (req, res, next) => {
    const isSignal = req.path.startsWith("/signal");
    const key = (isSignal ? "s:" : "a:") + req.ip;
    const now = Date.now();
    let e = apiHits.get(key);
    if (!e || now - e.start > 60000) { e = { start: now, n: 0 }; apiHits.set(key, e); }
    if (++e.n > (isSignal ? SIGNAL_LIMIT_PER_MIN : API_LIMIT_PER_MIN)) return res.status(429).json({ message: "Too many requests. Please wait a moment.", code: "RATE_LIMITED" });
    next();
});
setInterval(() => { const t = Date.now() - 60000; for (const [k, e] of apiHits) if (e.start < t) apiHits.delete(k); }, 60000).unref();

// The extension download is built on request from the extension/ folder, so it always carries this server's
// public signing key (extension/server-key.js, see lib/access-keys.js).
const { zipFolder } = require("./lib/zip");
require("./lib/access-keys").load();
app.get("/downloads/clouddesk-browser-control.zip", (req, res) => {
    try {
        const zip = zipFolder(path.join(__dirname, "..", "extension"));
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", 'attachment; filename="clouddesk-browser-control.zip"');
        res.setHeader("Cache-Control", "no-store");
        res.end(zip);
    } catch (err) {
        res.status(500).json({ message: "Could not build the extension download: " + err.message });
    }
});

// Serve the CloudDesk frontend from the same server so the app never needs file://
// or a second frontend server.
// Only the website itself is public: an allow-list checked on the raw address, so encoded spellings such as
// /%62ackend/... can never reach server code, secrets or keys. Everything else falls through to the API or a 404.
const PUBLIC_FILE = /^\/(?:$|[A-Za-z0-9_-]+\.html$|sw\.js$|manifest\.webmanifest$|css\/[A-Za-z0-9_.-]+$|js\/[A-Za-z0-9_.-]+$|img\/[A-Za-z0-9_-]+\.(?:png|svg|jpg|webp)$|extension\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$)/;
const serveWebsite = express.static(path.join(__dirname, ".."), { etag: true, dotfiles: "deny", setHeaders: res => res.setHeader("Cache-Control", "no-cache, must-revalidate") });   // always fetch the current page scripts
// Text files (pages, scripts, styles) are sent gzip-compressed when the browser accepts it: app.js and styles.css shrink
// to about a quarter, which matters most on slow or lossy connections. Built-in zlib (no extra package); each file is
// compressed once and kept in memory until it changes. Same caching rules as before (no-cache + ETag revalidation).
const zlib = require("zlib");
const GZIP_TYPES = { ".html": "text/html; charset=UTF-8", ".js": "application/javascript; charset=UTF-8", ".css": "text/css; charset=UTF-8", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json; charset=UTF-8" };
const gzipCache = new Map();               // file -> { mtimeMs, size, etag, gz }
const WEB_ROOT = path.join(__dirname, "..");
function serveGzip(req, res, next) {
    if ((req.method !== "GET" && req.method !== "HEAD") || !/\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""))) return next();
    const rel = req.path === "/" ? "/index.html" : req.path;
    const type = GZIP_TYPES[path.extname(rel).toLowerCase()];
    if (!type) return next();
    const file = path.join(WEB_ROOT, rel);
    if (!file.startsWith(WEB_ROOT + path.sep)) return next();
    let st;
    try { st = fs.statSync(file); } catch { return next(); }
    if (!st.isFile() || st.size < 1024) return next();
    let c = gzipCache.get(file);
    if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
        try { c = { mtimeMs: st.mtimeMs, size: st.size, etag: `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-gz"`, gz: zlib.gzipSync(fs.readFileSync(file), { level: 9 }) }; }
        catch { return next(); }
        gzipCache.set(file, c);
    }
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.setHeader("ETag", c.etag);
    res.setHeader("Last-Modified", st.mtime.toUTCString());
    if (String(req.headers["if-none-match"] || "").split(/\s*,\s*/).includes(c.etag)) return res.status(304).end();
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Length", String(c.gz.length));
    if (req.method === "HEAD") return res.end();
    res.end(c.gz);
}
app.use((req, res, next) => (PUBLIC_FILE.test(req.path) ? serveGzip(req, res, () => serveWebsite(req, res, next)) : next()));

// Desktop app installers, once built with BUILD-INSTALLER (desktop/dist). The page desktop-app.html links here.
const DESKTOP_DIST = path.join(__dirname, "..", "desktop", "dist");
const DESKTOP_FILES = { windows: /^CloudDesk-Setup-(\d+)\.(\d+)\.(\d+)\.exe$/ };   // Windows is the only desktop build offered
const versionKey = (pattern, f) => (f.match(pattern) || []).slice(1, 4).map(n => String(n).padStart(5, "0")).join(".");
function desktopInstaller(platform) {
    const pattern = DESKTOP_FILES[platform];
    if (!pattern) return "";
    try { return fs.readdirSync(DESKTOP_DIST).filter(f => pattern.test(f)).sort((a, b) => versionKey(pattern, a).localeCompare(versionKey(pattern, b))).pop() || ""; } catch { return ""; }
}
const installerHashes = new Map();          // file -> { mtime, sha256 }: shown on the download page so a download can be checked
function installerInfo(file) {
    const full = path.join(DESKTOP_DIST, file);
    const st = fs.statSync(full);
    let h = installerHashes.get(file);
    if (!h || h.mtime !== st.mtimeMs) {
        h = { mtime: st.mtimeMs, sha256: require("crypto").createHash("sha256").update(fs.readFileSync(full)).digest("hex") };
        installerHashes.set(file, h);
    }
    return { file, size: st.size, sha256: h.sha256, version: (file.match(DESKTOP_FILES.windows) || []).slice(1, 4).join(".") };
}
// Microsoft Store listing (optional): set MSSTORE_URL in backend/.env to the REAL listing once Microsoft has published
// it, e.g. https://apps.microsoft.com/detail/9XXXXXXXXXXX. Not set (or not an apps.microsoft.com address): no Store button.
const MSSTORE_URL = /^https:\/\/apps\.microsoft\.com\/detail\/[A-Za-z0-9]+(?:[/?][^\s"'<>]*)?$/.test(process.env.MSSTORE_URL || "") ? process.env.MSSTORE_URL : "";
app.get("/api/desktop/available", (req, res) => {
    const file = desktopInstaller("windows");
    let info = {};
    try { if (file) info = installerInfo(file); } catch {}
    res.json({ windows: !!file, mac: false, ...info, ...(MSSTORE_URL ? { store: MSSTORE_URL } : {}) });
});
app.get("/downloads/desktop/:platform", (req, res) => {
    const file = desktopInstaller(String(req.params.platform));
    if (!file) return res.status(404).send("This installer has not been built yet on this server.");
    // A real download (not a page): the browser saves the .exe directly and offers to open it.
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.download(path.join(DESKTOP_DIST, file), "CloudDesk-Setup.exe", { headers: { "Content-Type": "application/vnd.microsoft.portable-executable" } });   // no version in the downloaded file name
});

// Fail fast with a clear message while the database is not connected (instead of hanging ~10s).
app.use("/api", (req, res, next) => {
    if (req.path.startsWith("/signal") || req.path === "/health" || req.path === "/desktop/available" || req.path === "/access/key" || req.path === "/rtc-config") return next();   // these do not need the database
    if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({ message: "Database is not connected yet. Wait a few seconds and try again (check the backend window)." });
    }
    next();
});

async function connectDb() {
    const uri = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/clouddesk";
    // A MONGO_URI set in backend/.env is the real database: after a reboot MongoDB can start a little after this server,
    // so it is tried for up to a minute before the built-in database is used. (Switching to the built-in database too
    // early put accounts - the admin account too - into a second, different database.)
    const deadline = Date.now() + (process.env.MONGO_URI ? 60000 : 0);
    for (;;) {
        try {
            await mongoose.connect(uri, { serverSelectionTimeoutMS: 4000 });
            console.log("MongoDB Connected:", uri.replace(/\/\/([^:@/]+):[^@]*@/, "//$1:****@"));
            return;
        } catch (err) {
            console.log("Could not reach MongoDB at the configured address:", err.message);
        }
        if (Date.now() >= deadline) break;
        await new Promise(r => setTimeout(r, 3000));
    }

    // No MongoDB installed/running -> start a built-in one (data is kept in backend/data/db)
    try {
        const { MongoMemoryServer } = require("mongodb-memory-server");
        const dbPath = path.join(__dirname, "data", "db");
        fs.mkdirSync(dbPath, { recursive: true });
        console.log("Starting the built-in database... (first run downloads MongoDB once, please wait a few minutes)");
        const mongod = await MongoMemoryServer.create({ instance: { dbPath, storageEngine: "wiredTiger" } });
        await mongoose.connect(mongod.getUri("clouddesk"));
        console.log("Built-in MongoDB is running. Your accounts are saved in backend\\data\\db");
    } catch (err) {
        console.log("\n*** NO DATABASE AVAILABLE ***");
        console.log("Reason:", err.message);
        console.log("Fix: run 'npm install' inside the backend folder (needs internet once),");
        console.log("     or install MongoDB Community Server and start the 'MongoDB' service.\n");
    }
}
const dbReady = connectDb();

const authRoutes = require("./routes/auth");
const roomRoutes = require("./routes/rooms");
const Meeting = require("./models/meeting");
const Room = require("./models/room");
const meetingRoutes = require("./routes/meetings");
const mailer = require("./lib/mailer");

// Open http://localhost:3000/api/health to see at a glance why login might not work.
app.get("/api/health", (req, res) => {
    const states = ["disconnected", "connected", "connecting", "disconnecting"];
    res.json({
        ok: mongoose.connection.readyState === 1,
        database: states[mongoose.connection.readyState] || "unknown",
        loginSecret: Boolean(process.env.JWT_SECRET),
        mailConfigured: mailer.isConfigured(),
        mail: mailer.publicStatus(),
        accessKey: require("./lib/access-keys").keyId()
    });
});

// WebRTC servers for the meeting page. TURN (needed between many different networks) comes from backend/.env, so
// its password is never in the website code. Logged-in users only: the TURN password is a usage credential.
app.get("/api/rtc-config", (req, res) => {
    const h = req.headers.authorization || "";
    if (!require("./lib/user-sessions").userIdFromToken(h.startsWith("Bearer ") ? h.slice(7) : "")) return res.status(401).json({ message: "Login required" });
    res.json(require("./lib/rtc").iceServers());
});

app.use("/api/auth", authRoutes);
app.use("/api/consent", require("./routes/consent"));   // 2.3.1 cookie consent (website + desktop app)
// 2.2.0: online status of every open page, and the admin API (separate admin account, see lib/admin-auth.js)
const presence = require("./routes/presence");
app.use("/api/presence", presence.router);
// 2.3.0: live meeting monitoring (with consent), recordings (with consent), sessions, logs, system data
const live = require("./lib/live-rooms");
const monitorRoutes = require("./routes/monitor");
const recordingRoutes = require("./routes/recordings");
monitorRoutes.setRecordings(recordingRoutes);
const adminSystem = require("./routes/admin-system")({ live, monitor: monitorRoutes, recordings: recordingRoutes });
app.use("/api/admin/monitor", monitorRoutes.adminRouter);
app.use("/api/admin/recordings", recordingRoutes.adminRouter);
app.use("/api/admin", adminSystem.router);
app.use("/api/monitor", monitorRoutes.participantRouter);
app.use("/api/recordings", recordingRoutes.participantRouter);
// 2.6.0 Basic / Premium plans + manual Easypaisa payment verification (routes/subscription.js)
const subscriptionRoutes = require("./routes/subscription");
app.use("/api/subscription", subscriptionRoutes.router);
app.use("/api/admin/billing", subscriptionRoutes.adminRouter);
app.use("/api/admin", require("./routes/admin"));
dbReady.then(() => require("./lib/user-sessions").loadRevoked()).catch(err => console.error("[sessions] start:", err.message));
dbReady.then(() => recordingRoutes.closeLeftovers()).catch(err => console.error("[recordings] start:", err.message));
const runRetention = () => adminSystem.purge().then(n => { if (n.logs || n.recordings || n.sessions) console.log(`[retention] deleted ${n.logs} log line(s), ${n.recordings} recording(s), ${n.sessions} old session(s)`); }).catch(err => console.error("[retention]", err.message));
dbReady.then(runRetention);
setInterval(runRetention, 60 * 60 * 1000).unref();
dbReady.then(() => presence.resetOnStart()).catch(err => console.error("[presence] start:", err.message));
// Admin account from the hosting settings (ADMIN_USERNAME / ADMIN_PASSWORD), when there is none yet.
dbReady.then(async () => { const a = require("./lib/admin-auth"); await a.resetFromFlag(); await a.migrateOldFile(); await a.bootstrapFromEnv(); }).catch(err => console.error("[admin] start:", err.message));
setInterval(() => { presence.sweep().catch(err => console.error("[presence] sweep:", err.message)); }, Number(process.env.PRESENCE_SWEEP_MS) || 10000).unref();
const runCleanup = () => presence.cleanupHistory().then(n => { if (n) console.log(`[presence] removed ${n} old connection record(s)`); }).catch(err => console.error("[presence] cleanup:", err.message));
dbReady.then(runCleanup);
setInterval(runCleanup, 60 * 60 * 1000).unref();
app.use("/api/rooms", roomRoutes);
app.use("/api/meetings", meetingRoutes);
app.get("/test", (req, res) => {
    res.send("Test route working");
});

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "..", "index.html"));
});
// The admin page has its own short address: /admin (separate from the user website).
app.get("/admin", (req, res) => {
    if (req.path.endsWith("/")) return res.redirect(301, "/admin");      // /admin/ -> /admin (keeps css/js links right)
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.sendFile(path.join(__dirname, "..", "admin.html"));
});

/* ---------- MEETING SIGNALING ----------
   Every call needs a logged-in user (JWT). A participant id ("sender") is bound to the user that first used it, so
   nobody can speak as somebody else. Messages addressed to one participant ("data.to") are only returned to that
   participant, and only participants of THIS meeting can read its messages. A meeting holds at most 2 people.
   Chrome Access (request / decision / session) has its own server-enforced API in routes/access.js; the server
   tells both participants about every state change with an "access-state" message on this channel. */

const signalRooms = new Map();           // code -> { messages, owners: Map<pid,userId>, members: Set<pid>, seen: Map<pid,ts>, left: Set<pid>, touched }
let signalSequence = 0;
// a participant who polled in the last 45 s is "in the meeting". (20 s was too short: on a slow / lossy connection a few
// stalled polls made a person who was still in the meeting count as gone, which also ended their Chrome / Desktop
// Access with "... left the meeting or lost the connection". Leaving on purpose still ends at once via peer-left.)
const ACTIVE_MS = 45000;
const MAX_PARTICIPANTS = 2;
// The 1.x browser-access signals were replaced by /api/access (server-enforced). They are refused, never relayed.
const RETIRED_TYPES = new Set(["access-request", "access-response", "remote-browser-close", "access-state"]);

function signalUser(req) {
    let token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null;
    if (!token && req.query.token) token = String(req.query.token);   // sendBeacon cannot set headers
    if (!token) return null;
    return require("./lib/user-sessions").userIdFromToken(token);   // 2.3.0: revoked sessions are refused
}
function roomOf(code, create = true) {
    if (!signalRooms.has(code)) {
        if (!create) return null;
        signalRooms.set(code, { messages: [], owners: new Map(), members: new Set(), seen: new Map(), left: new Set(), touched: Date.now() });
    }
    const r = signalRooms.get(code);
    r.touched = Date.now();
    return r;
}
function claimParticipant(room, participantId, userId) {         // false = this id already belongs to another user
    const owner = room.owners.get(participantId);
    if (owner && owner !== userId) return false;
    room.owners.set(participantId, userId);
    return true;
}
function isActive(room, pid) {
    return !!room && room.members.has(pid) && !room.left.has(pid) && Date.now() - (room.seen.get(pid) || 0) < ACTIVE_MS;
}
function pushMessage(room, type, data, sender) {
    room.messages.push({ id: ++signalSequence, type, data, sender });
    if (room.messages.length > 200) room.messages.splice(0, room.messages.length - 200);
}
// Messages written by the server itself (sender "__server__", which no client may use).
function pushServerMessage(code, type, data) {
    const room = signalRooms.get(code);
    if (room) pushMessage(room, type, data, "__server__");
}

// 2.2.1: an Activity Report (PDF) for every access session, for both participants (routes/reports.js)
const reports = require("./routes/reports")({ pushServerMessage });
app.use("/api/reports", reports.router);
const access = require("./routes/access")({ getRoom: roomOf, isActive, pushServerMessage, onSessionEnded: s => reports.sessionEnded(s) });
app.use("/api/access", access.router);
setInterval(() => { access.sweep().catch(err => console.error("[access] sweep:", err.message)); }, 1500).unref();
live.init({ signalRooms, isActive });          // 2.3.0 admin monitoring / recordings read the signaling state
// 2.6.0 meeting time limit of the host's plan, counted and enforced here on the server (lib/meeting-limits.js)
const meetingLimits = require("./lib/meeting-limits");
meetingLimits.init({ signalRooms, isActive, pushMessage, access });
setInterval(() => { meetingLimits.tick().catch(err => console.error("[limits] tick:", err.message)); }, 1000).unref();
// an ended Premium month turns the account back into Basic (the plan check itself never trusts an old date either)
const subscriptionLib = require("./lib/subscription");
dbReady.then(() => subscriptionLib.expireSweep()).catch(err => console.error("[subscription] expiry:", err.message));
setInterval(() => { subscriptionLib.expireSweep().catch(err => console.error("[subscription] expiry:", err.message)); }, 10 * 60 * 1000).unref();
// 2.3.0 Super Admin: platform-wide meeting + account control (never through the host)
const platform = require("./lib/platform");
dbReady.then(() => platform.load()).catch(err => console.error("[platform] start:", err.message));
app.use("/api/admin", require("./routes/admin-platform")({ signalRooms, isActive, pushMessage, access, live, monitor: monitorRoutes, recordings: recordingRoutes }).router);
setInterval(() => { try { live.sweep(); monitorRoutes.sweep(); recordingRoutes.sweep(); } catch (err) { console.error("[live] sweep:", err.message); } }, 1000).unref();
dbReady.then(() => access.closeLeftovers());

function requireSignalUser(req, res, next) {
    const userId = signalUser(req);
    if (!userId) return res.status(401).json({ message: "Login required" });
    req.signalUserId = userId;
    next();
}

app.post("/api/signal/:code", requireSignalUser, async (req, res) => {
    const code = String(req.params.code).toUpperCase();
    const { type, data, sender } = req.body || {};
    if (typeof type !== "string" || typeof sender !== "string" || !type || !sender || sender.length > 100 || sender === "__server__") {
        return res.status(400).json({ message: "Invalid signal" });
    }
    if (type === "admin-action") return res.status(403).json({ message: "Only the server sends administrator actions", code: "FORBIDDEN" });   // 2.3.0
    if (RETIRED_TYPES.has(type)) return res.status(410).json({ message: "Use Request Chrome Access (this page is out of date - reload it)", code: "RETIRED" });
    if (code.length > 40) return res.status(400).json({ message: "Invalid meeting code" });
    // Only a real join may open the signaling for a meeting, so random codes cannot fill the server's memory.
    const room = roomOf(code, type === "peer-join");
    if (!room) return (type === "peer-left" || type === "call-ended") ? res.json({ ok: true }) : res.status(403).json({ message: "Join the meeting first" });
    if (room.owners.has(sender) && room.owners.get(sender) !== req.signalUserId) {
        return res.status(403).json({ message: "This participant id belongs to another user" });
    }
    // Only people who joined this meeting (peer-join accepted below) may send anything else into it.
    // 2.6.0 a meeting ended by its plan's time limit accepts nothing more (no new offers / ICE: the call cannot be rebuilt)
    if ((room.planEnded || meetingLimits.isEnded(code)) && type !== "peer-left" && type !== "call-ended" && type !== "peer-join") {
        return res.status(410).json({ message: "This meeting reached its time limit and has ended.", code: "PLAN_LIMIT_REACHED" });
    }
    if (type !== "peer-join" && !room.members.has(sender)) {
        if (type === "peer-left" || type === "call-ended") return res.json({ ok: true });
        return res.status(403).json({ message: "Join the meeting first" });
    }
    const payload = data && typeof data === "object" ? { ...data } : {};
    // which CloudDesk client this participant uses (badge "Desktop app" / "Chrome"): decided by the server from the
    // request itself, never taken from the page. Only the client type, never an IP or MAC address.
    delete payload.client;
    if (type === "peer-join" || type === "peer-info") payload.client = presence.publicClient(req);
    if (type === "peer-join" || type === "peer-info") {           // 2.3.0: names + clients for the admin's live meeting list
        if (!room.names) { room.names = new Map(); room.clients = new Map(); }
        if (typeof payload.name === "string") room.names.set(sender, payload.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60) || "Participant");
        if (payload.client) room.clients.set(sender, payload.client.label || (payload.client.client === "desktop-app" ? "Desktop app" : "Browser"));
    }
    const now = Date.now();

    if (type === "peer-join") {
        // Membership is decided here, not only in the browsers: the meeting must exist and hold at most 2 people.
        if (mongoose.connection.readyState === 1) {
            const roomDoc = await Room.findOne({ code }).lean();
            if (!roomDoc) return res.status(404).json({ message: "Meeting not found" });
            // 2.3.0: ended / locked by the Super Admin, or this person was removed by the Super Admin
            const refusal = require("./lib/platform").joinRefusal(roomDoc, req.signalUserId);
            const alreadyIn = [...room.owners.entries()].some(([pid, uid]) => uid === req.signalUserId && room.members.has(pid) && !room.left.has(pid));
            if (refusal && !(refusal.code === "MEETING_LOCKED" && alreadyIn)) return res.status(refusal.status).json({ message: refusal.message, code: refusal.code });
            // 2.6.0: CloudDesk Basic - at most 3 different meetings per account (counted once per meeting, on the server)
            const quota = await subscriptionLib.meetingAccessRecord(req.signalUserId, code);
            if (quota) return res.status(quota.status).json({ message: quota.message, code: quota.code, limit: quota.limit });
        }
        const otherUsers = new Set();
        for (const pid of room.members) {
            if (pid !== sender && isActive(room, pid) && room.owners.get(pid) !== req.signalUserId) otherUsers.add(room.owners.get(pid));
        }
        if (otherUsers.size >= MAX_PARTICIPANTS) return res.status(409).json({ message: "This meeting is full (at most 2 people).", code: "ROOM_FULL" });
        // The same person continues in another window of theirs (desktop app -> Google Chrome for Chrome Access, or
        // back): the old window's id must belong to the SAME account and be in this meeting. Its unanswered request
        // moves to the new window; the old window steps aside when it sees this join.
        const takeover = typeof payload.takeover === "string" ? payload.takeover.slice(0, 100) : "";
        delete payload.takeover;
        if (takeover && takeover !== sender && room.owners.get(takeover) === req.signalUserId && room.members.has(takeover)) {
            payload.takeover = takeover;
            room.left.add(takeover);
            await access.userMoved(code, req.signalUserId, takeover, sender).catch(() => {});
        }
        claimParticipant(room, sender, req.signalUserId);
        room.members.add(sender);
        room.left.delete(sender);
        // The same account joined again (reload, second tab, reconnect): its earlier Chrome Access never continues.
        await access.userRejoined(code, req.signalUserId, sender).catch(() => {});
    }
    room.seen.set(sender, now);

    if (type === "peer-left" || type === "call-ended") {
        room.left.add(sender);
        await access.participantGone(code, sender, type === "call-ended" ? "The meeting ended" : "A participant left the meeting").catch(() => {});
    }

    pushMessage(room, type, payload, sender);
    res.json({ ok: true });
});

app.get("/api/signal/:code/latest", requireSignalUser, (req, res) => {
    const code = String(req.params.code).toUpperCase();
    const messages = signalRooms.get(code)?.messages || [];
    const latestId = messages.length ? messages[messages.length - 1].id : 0;
    res.json({ latestId });
});

app.get("/api/signal/:code", requireSignalUser, (req, res) => {
    const code = String(req.params.code).toUpperCase();
    const after = Number(req.query.after || 0);
    const room = signalRooms.get(code);
    const me = String(req.query.me || "");
    // Only a participant of THIS meeting (an id this user really owns here) can read its messages.
    if (!room || !me || room.owners.get(me) !== req.signalUserId || !room.members.has(me)) return res.status(403).json({ message: "Join the meeting first", messages: [] });
    room.seen.set(me, Date.now());
    // Directed messages (offers, answers, ICE, access requests/answers) are visible only to the participant they are for.
    const messages = room.messages.filter(m => m.id > after && (!m.data?.to || m.data.to === me));
    res.json({ messages });
});

setInterval(() => {                       // forget rooms nobody has used for 3 hours
    const limit = Date.now() - 3 * 60 * 60 * 1000;
    for (const [code, room] of signalRooms) if (room.touched < limit) signalRooms.delete(code);
}, 10 * 60 * 1000).unref();

const PORT = process.env.PORT || 3000;

async function cleanupStaleMeetingSessions() {
  try {
    const now = new Date();
    const staleBefore = new Date(Date.now() - 30000);
    const stale = await Meeting.find({
      endedAt: null,
      $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: staleBefore } }]
    });
    for (const meeting of stale) {
      meeting.endedAt = now;
      meeting.durationSeconds = Math.max(0, Math.round((now - new Date(meeting.startedAt)) / 1000));
      await meeting.save();
    }
  } catch (err) {
    console.error("Meeting cleanup error:", err.message);
  }
}

setInterval(cleanupStaleMeetingSessions, 15000);
cleanupStaleMeetingSessions();

app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});
