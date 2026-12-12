/*
 * Chrome Access: request -> decision -> session, enforced by the server.
 *
 * Two kinds of callers:
 *   1. CloudDesk meeting pages (logged-in user, JWT). Every call names the caller's participant id ("me") in the
 *      meeting; the server checks that this id belongs to the logged-in user and that the user is in the meeting.
 *   2. The owner's CloudDesk Browser Control extension (no login). It proves itself with the session id + the secret
 *      session token that only the owner's page received on Accept. Every answer it gets is signed
 *      (lib/access-keys.js) and echoes its random challenge.
 *
 * "owner" = the person whose Chrome window is shared (the one who decides), "requester" = the person who asked
 * and controls after approval. Either meeting participant can be the requester (two-way access).
 *
 * The database document (models/accessSession.js) is the source of truth. All state changes are conditional
 * updates ("only if the state is still X"), so a revoked / rejected / expired session can never become valid again,
 * and a reconnect never restores it: a new request and a new approval are always needed.
 */
const express = require("express");
const crypto = require("crypto");
const mongoose = require("mongoose");
const AccessSession = require("../models/accessSession");
const User = require("../models/user");
const Room = require("../models/room");
const keys = require("../lib/access-keys");
const { validateExtensionProof } = require("../lib/extension");

const num = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};
const REQUEST_TTL_MS = num("ACCESS_REQUEST_SECONDS", 120) * 1000;    // an unanswered request expires
const SESSION_MAX_MS = num("ACCESS_MAX_MINUTES", 60) * 60 * 1000;    // an approved session ends by itself
const ACTIVATE_MS = num("ACCESS_START_SECONDS", 60) * 1000;          // approved -> the owner's Chrome must start in time
const EXTENSION_SILENCE_MS = num("ACCESS_EXTENSION_SILENCE_SECONDS", 45) * 1000;   // active session without a check -> disconnected (45 s: short network drops are survived)
const REQUEST_GAP_MS = num("ACCESS_REQUEST_GAP_SECONDS", 3) * 1000;       // rate limit per account
const REQUEST_WINDOW_MS = 10 * 60 * 1000;
const REQUEST_MAX_PER_WINDOW = num("ACCESS_REQUESTS_PER_10_MIN", 8);
const CHECK_MIN_GAP_MS = 300;

const OPEN = ["pending", "approved", "active"];
const FINAL = new Set(["rejected", "revoked", "expired", "disconnected"]);
const openQuery = extra => ({ $or: OPEN.map(state => ({ state, ...extra })) });

const sha256 = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);

module.exports = function createAccessRouter({ getRoom, isActive, pushServerMessage, onSessionEnded }) {
  const router = express.Router();
  const requestLog = new Map();      // userId -> [timestamps]   (rate limit for requests)
  const lastCheck = new Map();       // sid -> timestamp          (rate limit for extension checks)
  const locks = new Map();           // sid -> promise            (one state change at a time per session)

  function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return run;
  }

  // ---------------------------------------------------------------- views + notifications
  function view(s, me) {
    const role = me === s.ownerPid ? "owner" : me === s.requesterPid ? "requester" : "";
    return {
      id: s._id,
      state: s.state,
      role,
      scope: s.scope || "window",
      mode: s.mode || "chrome",
      requesterPid: s.requesterPid,
      requesterName: s.requesterName,
      requesterEmail: s.requesterEmail,
      ownerPid: s.ownerPid,
      ownerName: s.ownerName,
      createdAt: s.createdAt,
      requestExpiresAt: s.requestExpiresAt,
      serverNow: Date.now(),                 // lets each page show times in its own clock (computers' clocks differ)
      expiresAt: s.expiresAt,
      endedBy: s.endedBy || "",
      endReason: s.endReason || ""
    };
  }
  function notify(s) {
    for (const pid of [s.ownerPid, s.requesterPid]) pushServerMessage(s.code, "access-state", { to: pid, ...view(s, pid) });
  }

  // Conditional state change. Returns the updated session, or null when the session was no longer in `from`.
  async function transition(id, from, set) {
    return withLock(id, async () => {
      const found = await AccessSession.findOne({ _id: id }).lean();
      if (!found || !from.includes(found.state)) return null;
      const cur = { ...found };
      const r = await AccessSession.updateOne({ _id: id, state: cur.state }, { $set: set });
      const changed = r && (r.modifiedCount === undefined ? r.nModified : r.modifiedCount);
      if (!changed) return null;
      const next = { ...cur, ...set };
      if (set.state && set.state !== cur.state) {
        console.log(`[access] ${id.slice(0, 8)} ${cur.state} -> ${set.state}${set.endReason ? " (" + set.endReason + ")" : ""}`);
        notify(next);
        // 2.2.1: a session that really ran gets its Activity Report (PDF) when it ends, however it ends
        if (FINAL.has(set.state) && next.activatedAt && typeof onSessionEnded === "function") onSessionEnded(next);
      }
      return next;
    });
  }
  const end = (id, from, state, by, reason) =>
    transition(id, from, { state, endedAt: new Date(), endedBy: by, endReason: clip(reason, 200) });   // the token hash stays: the extension then learns WHY it ended

  // ---------------------------------------------------------------- page authentication
  function pageUser(req) {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    if (!token) return null;
    return require("../lib/user-sessions").userIdFromToken(token);
  }
  // The caller must be logged in, own participant id `me` in meeting `code`, and be active in that meeting.
  function member(req, res) {
    const userId = pageUser(req);
    if (!userId) { res.status(401).json({ message: "Login required", code: "LOGIN_REQUIRED" }); return null; }
    const src = req.method === "GET" ? req.query : (req.body || {});
    const code = clip(src.code, 40).toUpperCase();
    const me = clip(src.me, 100);
    const room = code ? getRoom(code, false) : null;      // never creates a room for a caller who is not in one
    if (!room || !me || room.owners.get(me) !== userId || !isActive(room, me)) {
      res.status(403).json({ message: "Join the meeting first", code: "NOT_A_MEMBER" });
      return null;
    }
    return { userId, code, me, room };
  }
  async function accountOf(userId) {
    try {
      if (!mongoose.isValidObjectId || mongoose.isValidObjectId(userId)) {
        const u = await User.findOne({ _id: userId }).lean();
        if (u) return { name: clip(u.name, 80), email: clip(u.email, 120) };
      }
    } catch {}
    return { name: "Unknown account", email: "" };
  }
  async function loadFor(req, res, ctx) {
    const s = await AccessSession.findOne({ _id: clip(req.params.id, 64) }).lean();
    if (!s || s.code !== ctx.code || (s.ownerPid !== ctx.me && s.requesterPid !== ctx.me)) {
      res.status(404).json({ message: "No such Chrome Access request in this meeting", code: "NOT_FOUND" });
      return null;
    }
    const uid = s.ownerPid === ctx.me ? s.ownerUserId : s.requesterUserId;
    if (uid !== ctx.userId) { res.status(403).json({ message: "Not your request", code: "FORBIDDEN" }); return null; }
    return s;
  }

  // ---------------------------------------------------------------- one session at a time
  const modeName = mode => mode === "desktop" ? "Desktop Access" : "Chrome Access";
  const runningNow = s => s.state === "approved" || s.state === "active";
  // Desktop Access takes over the whole computer, so it never runs next to another session of the same owner, in any
  // meeting. (Several Chrome Access sessions in separate meetings and Chrome profiles stay possible, as before.)
  async function ownerConflict(ownerUserId, mode, exceptId) {
    const list = await AccessSession.find(openQuery({ ownerUserId })).lean();
    return list.find(o => o._id !== exceptId && runningNow(o) && (mode === "desktop" || o.mode === "desktop")) || null;
  }

  // ---------------------------------------------------------------- 1. request (requester)
  router.post("/request", async (req, res) => {
    const ctx = member(req, res);
    if (!ctx) return;
    if (req.body.mode !== undefined && req.body.mode !== "chrome" && req.body.mode !== "desktop") return res.status(400).json({ message: "Unknown access type", code: "BAD_MODE" });
    const mode = req.body.mode === "desktop" ? "desktop" : "chrome";
    const to = clip(req.body.to, 100);
    if (!to || to === ctx.me) return res.status(400).json({ message: "Choose who to ask", code: "BAD_TARGET" });
    if (!ctx.room.owners.has(to) || !isActive(ctx.room, to)) return res.status(404).json({ message: "That participant is not in this meeting", code: "NOT_IN_MEETING" });
    const ownerUserId = ctx.room.owners.get(to);
    if (ownerUserId === ctx.userId) return res.status(400).json({ message: "You cannot ask your own account for access", code: "SAME_ACCOUNT" });
    const roomDoc = await Room.findOne({ code: ctx.code }).lean();
    if (!roomDoc) return res.status(404).json({ message: "Meeting not found", code: "NOT_FOUND" });
    if (require("../lib/platform").isRestricted(ctx.userId)) return res.status(403).json({ message: "Your account cannot ask for remote access. Ask the administrator.", code: "ACCOUNT_RESTRICTED" });
    if (roomDoc.options && roomDoc.options.browserControl === false) return res.status(403).json({ message: modeName(mode) + " is turned off for this meeting", code: "DISABLED" });

    const open = await AccessSession.find(openQuery({ code: ctx.code })).lean();
    const mine = open.find(s => s.state === "pending" && s.requesterPid === ctx.me && s.ownerPid === to);
    if (mine) return res.status(409).json({ message: "Your request is already waiting for an answer", code: "ALREADY_PENDING", session: view(mine, ctx.me) });
    const running = open.find(runningNow);
    if (running) return res.status(409).json({ message: modeName(running.mode) + " is already active in this meeting. End it first.", code: "SESSION_ACTIVE", session: running.requesterPid === ctx.me || running.ownerPid === ctx.me ? view(running, ctx.me) : undefined });
    const busy = await ownerConflict(ownerUserId, mode);
    if (busy) return res.status(409).json({ message: "That computer is already in a " + modeName(busy.mode) + " session. It must end first.", code: "SESSION_ACTIVE" });

    const now = Date.now();
    const log = (requestLog.get(ctx.userId) || []).filter(t => now - t < REQUEST_WINDOW_MS);
    if (log.length && now - log[log.length - 1] < REQUEST_GAP_MS) return res.status(429).json({ message: "Please wait a moment before asking again", code: "RATE_LIMITED" });
    if (log.length >= REQUEST_MAX_PER_WINDOW) return res.status(429).json({ message: "Too many requests. Try again in a few minutes.", code: "RATE_LIMITED" });
    log.push(now);
    requestLog.set(ctx.userId, log);

    const [requester, owner] = await Promise.all([accountOf(ctx.userId), accountOf(ownerUserId)]);
    const s = await AccessSession.create({
      _id: crypto.randomUUID(),
      code: ctx.code,
      requesterUserId: ctx.userId, requesterPid: ctx.me, requesterName: requester.name, requesterEmail: requester.email,
      ownerUserId, ownerPid: to, ownerName: owner.name,
      state: "pending", scope: mode === "desktop" ? "desktop" : "window", mode, tokenHash: "",
      createdAt: new Date(now), requestExpiresAt: new Date(now + REQUEST_TTL_MS)
    });
    const doc = typeof s.toObject === "function" ? s.toObject() : { ...s };
    console.log(`[access] ${doc._id.slice(0, 8)} ${mode} requested in ${ctx.code}`);
    notify(doc);
    res.status(201).json({ session: view(doc, ctx.me) });
  });

  // ---------------------------------------------------------------- 2. decision (owner only)
  router.post("/:id/decision", async (req, res) => {
    const ctx = member(req, res);
    if (!ctx) return;
    // Answers in one meeting, and for one owner account, run one after the other: two Accepts can never both win.
    return withLock("room:" + ctx.code, () => decide(req, res, ctx));
  });
  async function decide(req, res, ctx) {
    const s = await loadFor(req, res, ctx);
    if (!s) return;
    const mode = s.mode === "desktop" ? "desktop" : "chrome";
    if (s.ownerPid !== ctx.me) return res.status(403).json({ message: "Only the person whose computer would be shared can answer this request", code: "NOT_OWNER" });
    if (s.state !== "pending") return res.status(409).json({ message: "This request is no longer waiting for an answer (" + s.state + ")", code: "NOT_PENDING", session: view(s, ctx.me) });
    if (Date.now() > new Date(s.requestExpiresAt).getTime()) {
      const e = await end(s._id, ["pending"], "expired", "server", "No answer in time");
      return res.status(409).json({ message: "This request expired. Ask them to send it again.", code: "EXPIRED", session: e ? view(e, ctx.me) : undefined });
    }

    if (req.body.accept !== true) {
      const r = await end(s._id, ["pending"], "rejected", "owner", "Declined");
      return r ? res.json({ session: view(r, ctx.me) }) : res.status(409).json({ message: "This request is no longer waiting for an answer", code: "NOT_PENDING" });
    }

    if (!isActive(ctx.room, s.requesterPid)) {
      await end(s._id, ["pending"], "disconnected", "server", "The person who asked left the meeting");
      return res.status(409).json({ message: "The person who asked has left the meeting", code: "REQUESTER_GONE" });
    }
    const roomDoc = await Room.findOne({ code: ctx.code }).lean();
    if (!roomDoc || (roomDoc.options && roomDoc.options.browserControl === false)) return res.status(403).json({ message: modeName(mode) + " is turned off for this meeting", code: "DISABLED" });
    // Accepting starts control of THIS person's computer. Chrome: their browser must run the CloudDesk extension (new
    // enough). Desktop: the page must be inside the CloudDesk desktop app, whose own process then asks the server to activate.
    if (mode === "chrome") {
      const check = validateExtensionProof(req.body.extensionProof);
      if (!check.ok) return res.status(412).json({ message: check.message, code: "EXTENSION_REQUIRED" });
    } else if (req.body.desktopApp !== true) {
      return res.status(412).json({ message: "Desktop Access can only be accepted in the CloudDesk desktop app.", code: "DESKTOP_APP_REQUIRED" });
    }
    const others = await AccessSession.find(openQuery({ code: ctx.code })).lean();
    if (others.some(o => o._id !== s._id && runningNow(o))) {
      return res.status(409).json({ message: "Another access session is already active in this meeting", code: "SESSION_ACTIVE" });
    }
    return withLock("owner:" + s.ownerUserId, async () => {
      if (await ownerConflict(s.ownerUserId, mode, s._id)) return res.status(409).json({ message: "This computer is already in another access session. End it first.", code: "SESSION_ACTIVE" });
      return approve(req, res, ctx, s, mode);
    });
  }
  async function approve(req, res, ctx, s, mode) {

    const token = crypto.randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAt = new Date(now + SESSION_MAX_MS);
    const approved = await transition(s._id, ["pending"], { state: "approved", decidedAt: new Date(now), expiresAt, tokenHash: sha256(token) });
    if (!approved) return res.status(409).json({ message: "This request is no longer waiting for an answer", code: "NOT_PENDING" });
    // The grant goes ONLY to the owner's page, which hands it to the owner's extension. The requester never sees it.
    const grant = keys.sign({
      v: 1, typ: "grant", sid: s._id, code: s.code, ownerPid: s.ownerPid, requesterPid: s.requesterPid,
      requesterName: s.requesterName, requesterEmail: s.requesterEmail, scope: mode === "desktop" ? "desktop" : "window", mode,
      capabilities: mode === "desktop" ? ["view", "input"] : ["view", "input", "navigate", "tabs"], iat: now, exp: expiresAt.getTime(), startBy: now + ACTIVATE_MS
    });
    res.json({ session: view(approved, ctx.me), grant, token });
  }

  // ---------------------------------------------------------------- 3. end (either side)
  router.post("/:id/end", async (req, res, next) => {
    if (req.params.id === "ext") return next();             // /ext/end is the extension's call (below)
    const ctx = member(req, res);
    if (!ctx) return;
    const s = await loadFor(req, res, ctx);
    if (!s) return;
    const by = s.ownerPid === ctx.me ? "owner" : "requester";
    const reason = clip(req.body.reason, 200) || (s.state === "pending" ? "Request cancelled" : by === "owner" ? "Access revoked" : "Ended by the person in control");
    const r = await end(s._id, OPEN, "revoked", by, reason);
    if (!r) return res.json({ session: view(s, ctx.me), already: true });
    res.json({ session: view(r, ctx.me) });
  });

  // ---------------------------------------------------------------- 4. current state (recovery after a missed message)
  router.get("/current", async (req, res) => {
    const ctx = member(req, res);
    if (!ctx) return;
    const list = await AccessSession.find({ code: ctx.code }).lean();
    const mine = list.filter(s => s.ownerPid === ctx.me || s.requesterPid === ctx.me)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ sessions: mine.slice(0, 5).map(s => view(s, ctx.me)) });
  });

  // ---------------------------------------------------------------- 5. extension calls (session token, signed answers)
  function extAuth(req, res) {
    const sid = clip(req.body && req.body.sid, 64);
    const token = clip(req.body && req.body.token, 200);
    const nonce = clip(req.body && req.body.nonce, 64);
    if (!sid || !token || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) { res.status(400).json({ message: "Invalid request" }); return null; }
    return { sid, token, nonce };
  }
  const signedAnswer = (res, status, a, extra) => res.status(status).json({ answer: keys.sign({ typ: "check", sid: a.sid, nonce: a.nonce, at: Date.now(), ...extra }) });
  async function tokenSession(a) {
    const s = await AccessSession.findOne({ _id: a.sid }).lean();
    if (!s || !s.tokenHash || !safeEqual(s.tokenHash, sha256(a.token))) return null;
    return s;
  }
  const notStartedReason = s => s.mode === "desktop" ? "The CloudDesk app did not start the session in time" : "Chrome did not start the session in time";
  // Why an approved / active session is not usable any more (or "" when it is).
  function invalidReason(s, now) {
    if (s.expiresAt && now > new Date(s.expiresAt).getTime()) return ["expired", "The session time limit was reached"];
    const room = getRoom(s.code, false);
    if (!room) return ["disconnected", "The meeting is no longer running"];
    if (!isActive(room, s.ownerPid)) return ["disconnected", s.ownerName + " left the meeting or lost the connection"];
    if (!isActive(room, s.requesterPid)) return ["disconnected", s.requesterName + " left the meeting or lost the connection"];
    return null;
  }

  router.post("/ext/activate", async (req, res) => {
    const a = extAuth(req, res);
    if (!a) return;
    const s = await tokenSession(a);
    if (!s) return signedAnswer(res, 403, a, { valid: false, state: "invalid", reason: "This Chrome Access session is not valid" });
    const now = Date.now();
    if (s.state !== "approved") return signedAnswer(res, 409, a, { valid: false, state: s.state, reason: s.endReason || "This session cannot be started again" });
    if (now > new Date(s.decidedAt).getTime() + ACTIVATE_MS) {
      await end(s._id, ["approved"], "expired", "server", notStartedReason(s));
      return signedAnswer(res, 409, a, { valid: false, state: "expired", reason: notStartedReason(s) });
    }
    const bad = invalidReason(s, now);
    if (bad) {
      await end(s._id, ["approved"], bad[0], "server", bad[1]);
      return signedAnswer(res, 409, a, { valid: false, state: bad[0], reason: bad[1] });
    }
    const act = await transition(s._id, ["approved"], { state: "active", activatedAt: new Date(now), lastExtensionAt: new Date(now) });
    if (!act) return signedAnswer(res, 409, a, { valid: false, state: "invalid", reason: "This session cannot be started again" });
    lastCheck.set(s._id, now);
    signedAnswer(res, 200, a, { valid: true, state: "active", exp: new Date(s.expiresAt).getTime(), code: s.code, ownerPid: s.ownerPid, requesterPid: s.requesterPid });
  });

  router.post("/ext/check", async (req, res) => {
    const a = extAuth(req, res);
    if (!a) return;
    const now = Date.now();
    if (now - (lastCheck.get(a.sid) || 0) < CHECK_MIN_GAP_MS) return res.status(429).json({ message: "Too many checks" });
    lastCheck.set(a.sid, now);
    const s = await tokenSession(a);
    if (!s) return signedAnswer(res, 403, a, { valid: false, state: "invalid", reason: "This Chrome Access session is not valid" });
    if (s.state !== "active") return signedAnswer(res, 200, a, { valid: false, state: s.state, reason: s.endReason || "Chrome Access ended" });
    const bad = invalidReason(s, now);
    if (bad) {
      const e = await end(s._id, ["active"], bad[0], "server", bad[1]);
      return signedAnswer(res, 200, a, { valid: false, state: e ? e.state : bad[0], reason: bad[1] });
    }
    await AccessSession.updateOne({ _id: s._id, state: "active" }, { $set: { lastExtensionAt: new Date(now) } });
    signedAnswer(res, 200, a, { valid: true, state: "active", exp: new Date(s.expiresAt).getTime() });
  });

  // The owner's extension ends the session itself (stop button in the extension, Chrome's "Cancel" bar, a failure).
  router.post("/ext/end", async (req, res) => {
    const a = extAuth(req, res);
    if (!a) return;
    const s = await tokenSession(a);
    if (!s) return signedAnswer(res, 403, a, { valid: false, state: "invalid" });
    const failed = req.body.kind === "failed";
    const r = await end(s._id, ["approved", "active"], failed ? "disconnected" : "revoked", failed ? "server" : "owner",
      clip(req.body.reason, 200) || (failed ? "Chrome stopped the session" : "Access revoked in Chrome"));
    signedAnswer(res, 200, a, { valid: false, state: r ? r.state : s.state });
  });

  // The page compares this with the key its extension holds (an extension from another / reset server is refused).
  router.get("/key", (req, res) => res.json({ kid: keys.keyId() }));

  // ---------------------------------------------------------------- lifecycle hooks used by the signaling code
  // A participant left, the call ended, or the same account joined again with a new page: end what involves them.
  async function participantGone(code, pid, reason) {
    const list = await AccessSession.find(openQuery({ code })).lean();
    for (const s of list) {
      if (s.ownerPid === pid || s.requesterPid === pid) await end(s._id, OPEN, s.state === "pending" ? "expired" : "disconnected", "server", reason);
    }
  }
  async function userRejoined(code, userId, newPid) {
    const list = await AccessSession.find(openQuery({ code })).lean();
    for (const s of list) {
      const oldPid = s.ownerUserId === userId ? s.ownerPid : s.requesterUserId === userId ? s.requesterPid : "";
      if (oldPid && oldPid !== newPid) await end(s._id, OPEN, s.state === "pending" ? "expired" : "disconnected", "server", "The meeting page was reloaded or reconnected - ask again");
    }
  }

  // The same account continues the meeting in another window (app -> Chrome): an UNANSWERED request moves with it,
  // so it can be accepted there. An approved / running session never moves (a new request is needed).
  async function userMoved(code, userId, oldPid, newPid) {
    const list = await AccessSession.find(openQuery({ code })).lean();
    for (const s of list) {
      if (s.state !== "pending") continue;
      const set = s.ownerUserId === userId && s.ownerPid === oldPid ? { ownerPid: newPid }
        : s.requesterUserId === userId && s.requesterPid === oldPid ? { requesterPid: newPid } : null;
      if (!set) continue;
      const moved = await transition(s._id, ["pending"], set);
      if (moved) { console.log(`[access] ${String(s._id).slice(0, 8)} moved to the same user's new window`); notify(moved); }
    }
  }

  // Periodic sweep: expiry, people who left, owner extension gone quiet.
  async function sweep() {
    const now = Date.now();
    let list;
    try { list = await AccessSession.find(openQuery({})).lean(); } catch { return; }
    for (const s of list) {
      if (s.state === "pending") {
        if (now > new Date(s.requestExpiresAt).getTime()) await end(s._id, ["pending"], "expired", "server", "No answer in time");
        else {
          const room = getRoom(s.code, false);
          if (!room || !isActive(room, s.ownerPid) || !isActive(room, s.requesterPid)) await end(s._id, ["pending"], "expired", "server", "A participant left the meeting");
        }
        continue;
      }
      if (s.state === "approved" && now > new Date(s.decidedAt).getTime() + ACTIVATE_MS) {
        await end(s._id, ["approved"], "expired", "server", notStartedReason(s));
        continue;
      }
      const bad = invalidReason(s, now);
      if (bad) { await end(s._id, ["approved", "active"], bad[0], "server", bad[1]); continue; }
      if (s.state === "active" && now - new Date(s.lastExtensionAt || s.activatedAt).getTime() > EXTENSION_SILENCE_MS) {
        await end(s._id, ["active"], "disconnected", "server", s.ownerName + (s.mode === "desktop" ? "'s CloudDesk app stopped responding" : "'s Chrome extension stopped responding"));
      }
    }
    for (const [sid, t] of lastCheck) if (now - t > 10 * 60 * 1000) lastCheck.delete(sid);
  }

  // After a server restart nothing that was open may continue (the meetings themselves are gone).
  async function closeLeftovers() {
    try {
      const list = await AccessSession.find(openQuery({})).lean();
      for (const s of list) await end(s._id, OPEN, "disconnected", "server", "The CloudDesk server restarted");
    } catch {}
  }

  keys.load();
  return { router, sweep, participantGone, userRejoined, userMoved, closeLeftovers, FINAL };
};
