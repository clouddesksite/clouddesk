/*
 * 2.6.0 Meeting time limit of the host's plan, enforced by the SERVER (never by a page timer):
 *   - the time a meeting is used (anyone active in it) is counted here, per meeting code, and saved on the Room
 *     (options.planSeconds) every 30 s, so leaving and joining again, a reload or a server restart do not reset it
 *   - the limit comes from the plan of the person who created the meeting (Room.ownerId): Basic 60 minutes,
 *     Premium none (or PREMIUM_MEETING_MAX_MINUTES). An upgrade lifts the limit of a running meeting
 *   - 2 minutes and 1 minute before the end (at 58 and 59 minutes) the server writes a "plan-notice" into the meeting (every page shows it)
 *   - at the limit the server ends the meeting: options.endedByPlan is saved (nobody can join or send signals any
 *     more, server.js + lib/platform.js), every participant gets a "plan-action" end message and the access sessions
 *     end. An unchanged page of EITHER person hangs up, which closes the direct (peer-to-peer) connection for both.
 */
const Room = require("../models/room");
const audit = require("./audit");
const sub = require("./subscription");

const WARN_AT = [120, 60];                // seconds left: at 58 and 59 minutes of a 60-minute meeting
const SAVE_EVERY_MS = 30000;
const state = new Map();                 // code -> { loaded, loading, ownerId, used, last, warned:Set, savedAt, ended, limit, plan }
let deps = null;                         // { signalRooms, isActive, pushMessage, access, live }

function init(d) { deps = d; }

async function load(code, st) {
  st.loading = true;
  try {
    const doc = await Room.findOne({ code }).lean();
    st.ownerId = doc && doc.ownerId ? String(doc.ownerId) : "";
    const o = (doc && doc.options) || {};
    st.used = Math.max(st.used, Number(o.planSeconds) || 0);
    st.ended = !!o.endedByPlan;
    st.loaded = true;
  } catch { /* try again on the next tick */ }
  st.loading = false;
}
async function save(code, st, extra = {}) {
  st.savedAt = Date.now();
  try {
    const doc = await Room.findOne({ code }).lean();          // fresh options: never overwrite an admin change
    if (!doc) return;
    const options = { ...(doc.options || {}), planSeconds: Math.round(st.used), ...extra };
    await Room.updateOne({ _id: doc._id }, { $set: { options } });
  } catch (err) { console.error("[limits] save:", err.message); }
}

async function endMeeting(code, st) {
  st.ended = true;
  const minutes = Math.round(st.limit / 60);
  const message = `This meeting reached the ${minutes}-minute limit of CloudDesk Basic and has ended. Upgrade to Premium for longer meetings.`;
  await save(code, st, { endedByPlan: new Date().toISOString(), endedByPlanMinutes: minutes });
  const room = deps.signalRooms.get(code);
  if (room) {
    room.planEnded = true;
    const pids = [...room.members].filter(pid => deps.isActive(room, pid));
    deps.pushMessage(room, "plan-action", { action: "end", reason: "meeting-limit", limitMinutes: minutes, message }, "__server__");
    for (const pid of pids) { room.left.add(pid); await deps.access.participantGone(code, pid, "The meeting reached its time limit").catch(() => {}); }
  }
  audit.log({ action: "meeting.plan_limit_reached", target: { type: "meeting", id: code }, details: { limitMinutes: minutes, plan: st.plan } });
}

// called every second by server.js
let ticking = false;
async function tick() {
  if (!deps || ticking) return;           // never two sweeps at once (no double counting / double end)
  ticking = true;
  try { await sweep(); } finally { ticking = false; }
}
async function sweep() {
  const now = Date.now();
  for (const [code, room] of deps.signalRooms) {
    const active = [...room.members].some(pid => deps.isActive(room, pid));
    let st = state.get(code);
    if (!active) { if (st && st.last) { st.last = 0; if (st.loaded && !st.ended) save(code, st); } continue; }
    if (!st) { st = { loaded: false, loading: false, ownerId: "", used: 0, last: 0, warned: new Set(), savedAt: now, ended: false, limit: null, plan: "basic" }; state.set(code, st); }
    if (!st.loaded) { if (!st.loading) load(code, st); continue; }
    if (st.ended) { room.planEnded = true; continue; }
    if (st.last) st.used += Math.min(5, (now - st.last) / 1000);           // at most 5 s per tick (server pauses)
    st.last = now;
    st.plan = await sub.planOf(st.ownerId);
    const minutes = await sub.meetingLimitMinutesOf(st.ownerId);   // admins: no time limit
    st.limit = minutes ? minutes * 60 : null;
    if (st.limit) {
      const left = st.limit - st.used;
      for (const w of WARN_AT) {
        if (left <= w && left > 0 && !st.warned.has(w)) {
          st.warned.add(w);
          deps.pushMessage(room, "plan-notice", { kind: "meeting-limit", secondsLeft: Math.round(left), limitMinutes: minutes, message: `Your meeting will end in ${w / 60} minute${w === 60 ? "" : "s"}.` }, "__server__");
        }
      }
      if (left <= 0) { await endMeeting(code, st); continue; }
    }
    if (now - st.savedAt > SAVE_EVERY_MS) save(code, st);
  }
}

// for the meeting page: { plan, limitSeconds, usedSeconds, ended } (server numbers, read-only)
async function status(code) {
  const st = state.get(code);
  if (st && st.loaded) return { plan: st.plan, limitSeconds: st.limit, usedSeconds: Math.round(st.used), ended: !!st.ended };
  const doc = await Room.findOne({ code }).lean();
  if (!doc) return null;
  const plan = await sub.planOf(doc.ownerId ? String(doc.ownerId) : "");
  const minutes = await sub.meetingLimitMinutesOf(doc.ownerId ? String(doc.ownerId) : "");
  const o = doc.options || {};
  return { plan, limitSeconds: minutes ? minutes * 60 : null, usedSeconds: Math.round(Number(o.planSeconds) || 0), ended: !!o.endedByPlan };
}
const isEnded = code => { const st = state.get(code); return !!(st && st.ended); };
// tests only: pretend `seconds` of use already happened
function _addUsed(code, seconds) { const st = state.get(code); if (st) st.used += seconds; return !!st; }

module.exports = { init, tick, status, isEnded, _addUsed };
