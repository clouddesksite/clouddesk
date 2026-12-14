// Contact Us with screenshots: up to 3 PNG / JPEG / WebP pictures (1.5 MB each) are emailed as attachments.
// Email is not really sent: nodemailer's transport is replaced and the sent message is checked.
const path = require("path");
const BACKEND = path.resolve(__dirname, "..", "backend");
process.env.PORT = "3131";
process.env.SMTP_HOST = "smtp.test.invalid"; process.env.SMTP_PORT = "2525";
process.env.SMTP_USER = "inbox@test.invalid"; process.env.SMTP_PASS = "x";
process.env.MAIL_FROM = "CloudDesk <inbox@test.invalid>"; process.env.OFFICIAL_EMAIL = "inbox@test.invalid";
const sent = [];
const nodemailer = require(path.join(BACKEND, "node_modules/nodemailer"));
nodemailer.createTransport = () => ({ sendMail: async m => { sent.push(m); return { messageId: "t" }; }, verify: async () => true });
require("./harness");

const BASE = "http://127.0.0.1:3131";
let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name + (detail !== undefined ? "  [" + JSON.stringify(detail).slice(0, 300) + "]" : "")); } };
const post = async (body, ip) => {
  const r = await fetch(BASE + "/api/auth/contact", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: JSON.stringify(body) });
  let b = {}; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
};
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 2)]);
const base = { name: "Test Person", email: "person@example.com", message: "My meeting did not connect at 5pm." };

(async () => {
  await new Promise(r => setTimeout(r, 800));
  let r = await post(base, "10.0.0.1");
  check("message without screenshots still works", r.status === 200 && sent.length === 1 && !sent[0].attachments, r);
  r = await post({ ...base, screenshots: [{ data: "data:image/png;base64," + PNG.toString("base64") }, { data: JPG.toString("base64") }] }, "10.0.0.2");
  const m = sent[1] || {};
  check("2 screenshots are sent as email attachments", r.status === 200 && m.attachments && m.attachments.length === 2, r);
  check("attachments keep the picture bytes and the real type", m.attachments && m.attachments[0].content.equals(PNG) && m.attachments[0].contentType === "image/png" && m.attachments[1].filename === "screenshot-2.jpg");
  check("the email says how many screenshots are attached", /Screenshots attached: 2/.test(m.text || ""));
  r = await post({ ...base, screenshots: [1, 2, 3, 4].map(() => ({ data: PNG.toString("base64") })) }, "10.0.0.3");
  check("more than 3 screenshots are refused", r.status === 400 && r.body.code === "TOO_MANY_SCREENSHOTS", r);
  r = await post({ ...base, screenshots: [{ data: Buffer.from("<script>alert(1)</script>").toString("base64") }] }, "10.0.0.4");
  check("a file that is not a picture is refused", r.status === 400 && r.body.code === "BAD_SCREENSHOT", r);
  r = await post({ ...base, screenshots: [{ data: Buffer.concat([PNG, Buffer.alloc(1.6 * 1024 * 1024)]).toString("base64") }] }, "10.0.0.5");
  check("a picture over 1.5 MB is refused", r.status === 413 && r.body.code === "SCREENSHOT_TOO_LARGE", r);
  r = await post({ ...base, screenshots: [1, 2, 3].map(() => ({ data: Buffer.concat([PNG, Buffer.alloc(1.4 * 1024 * 1024)]).toString("base64") })) }, "10.0.0.6");
  check("3 large screenshots (1.4 MB each) fit in one message", r.status === 200 && sent[sent.length - 1].attachments.length === 3, r);
  r = await post({ ...base, screenshots: "nope" }, "10.0.0.7");
  check("a wrong screenshots value is refused", r.status === 400, r);
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
