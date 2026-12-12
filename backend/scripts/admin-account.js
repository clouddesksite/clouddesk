#!/usr/bin/env node
/*
 * The admin account (the admin username + admin password of the /admin page), on the SERVER, in the backend folder:
 *
 *     npm run admin-account                      shows which database the server uses and the admin username / email
 *     npm run admin-account -- set-password      sets a new admin password (and, if you want, a new admin username)
 *
 * It uses exactly the same database as the server (MONGO_URI in backend/.env), so the new password is the one the
 * /admin page checks. The password is asked for twice and never shown, logged or saved anywhere except as the scrypt
 * hash of the admin account. User accounts, meetings and everything else are not touched.
 * After set-password run "pm2 restart clouddesk" (or restart the server) so earlier wrong tries / locks are cleared.
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");
require("../lib/config");
const mongoose = require("mongoose");
const adminAuth = require("../lib/admin-auth");

const uri = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/clouddesk";
const shown = uri.replace(/\/\/([^:@/]+):[^@]*@/, "//$1:****@");

// one input reader for all questions; a hidden answer is not echoed (only the question is shown)
let rl = null, mutedQuestion = "", ended = false;
const lines = [], waiting = [];
function ask(question, hidden) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = s => { if (!mutedQuestion || s.includes(mutedQuestion)) write(s); else if (/[\r\n]/.test(s)) write("\n"); };
    rl.on("line", l => (waiting.length ? waiting.shift()(l) : lines.push(l)));
    rl.on("close", () => { ended = true; while (waiting.length) waiting.shift()(""); });
  }
  mutedQuestion = hidden ? question : "";
  rl.setPrompt(question);
  rl.prompt();
  return new Promise(resolve => {
    const done = a => { mutedQuestion = ""; if (hidden || !process.stdin.isTTY) process.stdout.write(process.stdin.isTTY ? "" : "\n"); resolve(a); };
    if (lines.length) done(lines.shift()); else if (ended) done(""); else waiting.push(done);
  });
}

(async () => {
  const mode = String(process.argv[2] || "status").toLowerCase();
  console.log("Database used by the server: " + shown);
  if (fs.existsSync(path.join(__dirname, "..", "data", "db"))) {
    console.log("Note: backend/data/db exists - the server once ran on its built-in database because MongoDB was not reachable.");
    console.log("      Accounts made during that time are in backend/data/db, not in the database above.");
  }
  try { await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 }); }
  catch (e) { console.error("Could not reach this database: " + e.message + "\nIs MongoDB running? (Linux: systemctl status mongod)"); process.exit(1); }

  const admin = await adminAuth.getAdmin();
  if (admin) console.log(`Admin account: username "${admin.username}"${admin.email ? `, email ${admin.email}` : ", no email"}${admin.lastLoginAt ? `, last sign-in ${new Date(admin.lastLoginAt).toLocaleString()}` : ", never signed in"}`);
  else console.log("There is NO admin account in this database yet.");

  if (mode === "set-password") {
    let username = admin ? admin.username : "";
    const typed = String(await ask(admin ? `New admin username (Enter = keep "${admin.username}"): ` : "Admin username: ", false)).trim();
    if (typed) username = typed;
    const problemName = adminAuth.checkUsername(username);
    if (problemName) throw new Error(problemName);
    let email = admin ? admin.email : "";
    if (!admin) email = String(await ask("Admin email for 'Forgot password' (Enter = none): ", false)).trim();
    const p1 = await ask("New admin password (hidden): ", true);
    const problem = adminAuth.checkPassword(p1, username);
    if (problem) throw new Error(problem);
    const p2 = await ask("Type the same password again (hidden): ", true);
    if (p1 !== p2) throw new Error("The two passwords are not the same. Nothing was changed.");
    if (admin) await adminAuth.updateAdmin({ username, password: p1 });
    else await adminAuth.createAdmin({ username, password: p1, email });
    const check = await adminAuth.verifyLogin(username, p1);
    console.log(check ? `Done. Sign in on /admin with the username "${username}" and the new password.` : "The password was saved but could not be checked - please try again.");
    console.log("Now run: pm2 restart clouddesk   (clears earlier wrong tries and locks)");
  } else if (mode !== "status") {
    console.log('Unknown command. Use: npm run admin-account   or   npm run admin-account -- set-password');
  }
  if (rl) rl.close();
  await mongoose.disconnect();
})().catch(async e => { console.error("Error: " + e.message); if (rl) rl.close(); try { await mongoose.disconnect(); } catch {} process.exit(1); });
