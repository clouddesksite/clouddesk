# CloudDesk

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/17999/badge)](https://www.bestpractices.dev/en/projects/17999/passing)

## What is CloudDesk

CloudDesk is a one-to-one video meeting service with remote help built in. Two people meet in the browser or in the
CloudDesk desktop app (Windows) with camera, microphone, chat and screen sharing. With the other person's permission,
one participant can also control their Chrome browser (Chrome Access, through the CloudDesk Chrome extension) or their
whole Windows desktop (Desktop Access, through the desktop app). Every access session ends with an activity report for
both people. The live service is at https://clouddesksite.com.

The project contains the website (HTML/CSS/JS in the root folder), the Node.js + Express + MongoDB backend
(`backend/`), the Electron desktop app (`desktop/`), the Chrome extension (`extension/`) and the automated tests
(`tests/`). The REST API is described in [docs/API.md](docs/API.md).

## Getting started

**Use it:** open https://clouddesksite.com, create an account and start or join a meeting. For Desktop Access, install
the Windows app from the Download page.

**Run your own server (development):**

1. Install the current Node.js LTS (and MongoDB, or let the backend start its built-in database).
2. Create `backend/.env` with your settings (the table in section 7 "Configuration" below lists them; the email
   settings are needed for sign-up codes). On Windows, `CREATE-ENV-FILE.bat` creates and opens it.
3. Start the server:
   ```
   cd backend
   npm install
   npm start
   ```
   On Windows you can also double-click `START-CLOUDDESK.bat`.
4. Open http://localhost:3000. http://localhost:3000/api/health shows the database and email status.
5. Desktop app (optional): `cd desktop && npm install && npm start`.

More detail: sections 2–8 below and `INSTALL-WINDOWS.md`.

## Reporting bugs and requesting features

Please use GitHub Issues: https://github.com/fizahamayil/cloudesk/issues. Describe what you did, what you expected
and what happened (with your browser / app version). Security problems: please write to clouddesksite@gmail.com
instead of opening a public issue.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the process (fork, branch, pull request,
review) and the requirements (code style, tests, no secrets in commits). CloudDesk is released under the
[MIT License](LICENSE).

---

# Plans: Basic and Premium (subscription.html)

- **Basic** (free, every account by default): at most 5 different meetings per account (counted on the server per
  account; rejoining the same meeting is not counted again), meetings up to 60 minutes (a notice at the start, warnings at 58 and 59 minutes; then the
  meeting ends cleanly). "My IP" is locked.
- **Premium** ($1/month): unlimited meetings, no CloudDesk meeting time limit for meetings the account creates, and "My IP" during Chrome
  Access / Desktop Access. The plan is stored and checked on the server only (`/api/subscription/*`); website and
  Windows app read the same account.
- **subscription.html** (Plans & Billing): current subscription (plan, status, start, expiry, days remaining), plans and
  comparison, "Subscribe to Premium", payment history, FAQ. The dashboard only shows a small summary card.
- **Card checkout: Safepay hosted checkout** (`backend/lib/safepay.js`, routes in `backend/routes/subscription.js`).
  "Subscribe Now" → `POST /api/subscription/safepay/session` (server decides amount = the PKR price set in Admin →
  Payments & Premium, currency PKR, account = login) → Safepay's page → `POST /api/subscription/safepay/webhook`
  (HMAC-SHA512 `x-sfpy-signature` checked; tracker, order id, amount and currency must match; duplicates ignored) →
  Premium for ONE month. Returning to `subscription.html?checkout=return` only shows the server's status; it never
  activates anything. Unpaid sessions become "expired" after 2 hours; failed / cancelled payments are recorded.
  Premium does **not** renew automatically (one-time monthly payment; Safepay subscription plans are not wired in).
  Checkout stays unavailable until these are set (environment only, never in the repository):
  `SAFEPAY_ENV` (`sandbox` default, `production` only when set), `SAFEPAY_API_KEY`, `SAFEPAY_WEBHOOK_SECRET`,
  `SAFEPAY_SECRET_KEY` (kept for later API use), `APP_BASE_URL` (e.g. `https://your-domain`). In the Safepay dashboard
  set the webhook URL to `APP_BASE_URL/api/subscription/safepay/webhook`. Test: `cd tests && npm run test:safepay`.
- **Manual Easypaisa verification (backend + Admin → Payments & Premium)** remains available for the owner but is OFF by
  default ("Accept new payment submissions") and is not offered on the customer page. Approval gives exactly one month.
- **Optional environment variables:** `EASYPAISA_NUMBER` (default `03245549695`), `PREMIUM_MEETING_MAX_MINUTES`.

---

# CloudDesk 2.4.0 — Three admin live views + every meeting discoverable

**New in 2.4.0:** Admin → Live Meeting Monitoring shows, for each meeting you open, *Camera 1 | Camera 2 | System view*
(the shared screen, Desktop Access or Chrome Access, labelled **CHROME VIEW** or **DESKTOP VIEW**). The meeting list has
search, filters and pages over **all** running meetings (no fixed limit). Recording was removed (no Record button, no
Meeting Recordings page). Details: CHANGES.md.

## Earlier: CloudDesk 2.3.1 — Cookie consent + measured performance

- **Cookie consent** on the website and in the desktop app ("We Value Your Privacy"; Cookie settings in the footer, the
  account menu and the app menu). Optional setting: `COOKIE_POLICY_VERSION`.

# CloudDesk 2.3.0 — Super Admin, live monitoring (with consent), recordings, sessions, audit logs

Open **/admin** and sign in as before. The admin page now has five sections:
**Dashboard Overview · Live Meeting Monitoring · Meeting Recordings · System Data & Security · Audit Logs**.

- **Super Admin:** the admin account has the highest platform role, independent of meeting hosts: end any meeting,
  remove participants, lock a meeting, turn remote access / recording off for a meeting, see every meeting's history,
  suspend / reactivate accounts, set account roles (User / Restricted), log a user out everywhere.
- **Live Meeting Monitoring:** every running meeting with participants, camera / mic / screen-share state, duration,
  and monitoring / recording state. "Request live view" asks *every* participant in the meeting; the cameras are shown
  only after all of them press Allow, they see an indicator the whole time, and anyone can stop it. Video only, never
  sound. Several meetings at once.
- **Meeting Recordings:** "Record" in a meeting asks everyone; recording runs only with everyone's consent and shows a
  red "Recording" bar to all. Admins play / download / delete recordings here (no public links).
- **System Data & Security:** server and database health, login sessions (revoke), cookies, system logs, data retention.
- **Audit Logs:** every admin action — who, what, when, from where.
- Nothing to migrate: the new collections are created automatically; existing logins keep working.
- Optional settings (backend/.env): `RECORDINGS_DIR`, `RECORDING_MAX_MB`, `RECORDING_RETENTION_DAYS`,
  `LOG_RETENTION_DAYS`, `MONITOR_CONSENT_SECONDS`, `RECORDING_CONSENT_SECONDS` — see the settings table below.
  Details: CHANGES.md.

# CloudDesk 2.2.1 — Activity Report (PDF)

Every Chrome Access / Desktop Access session ends with one PDF for both people: pages and tabs opened, every click,
typed text, key shortcuts, scrolling and screenshots. It appears on the meeting page (side card + chat), at End Call,
and on the dashboard (View / Download). Details: CHANGES.md. The PDFs are kept in `backend/data/reports`.

# CloudDesk 2.2.0

> **2.2.0 — what is new:**
> - **Online status:** every open CloudDesk page (website tab or desktop app window) sends a heartbeat every 25 s. The same
>   account open in the app AND in Chrome counts as two live connections. 60 s without a heartbeat = closed; closing the
>   page or logging out = offline at once.
> - **Admin page — its own account:** open **/admin** (e.g. `http://localhost:3000/admin`). The admin signs in with an
>   **admin username + password** that is completely separate from user accounts: no user account can sign in there,
>   and the user website has no Admin link. Every user with status, client (Desktop app / Chrome / other browser),
>   IP address, city / region / country ("precise" or "approx."), MAC address and computer name (desktop app only),
>   current meeting and "last seen"; search, filters, sorting, a detail panel with all connections (current +
>   history), refresh every 8 s, and **Delete this user** (type DELETE to confirm).
>   - **First time (no terminal, no file):** on the computer where the server runs open `http://localhost:3000/admin`
>     → "Create the admin account". This form never appears through a dev tunnel / from other computers.
>   - **Live hosting:** set `ADMIN_USERNAME`, `ADMIN_PASSWORD` (and `ADMIN_EMAIL`) once in the hosting dashboard's
>     environment settings; the server creates the admin account at start-up (never overwrites an existing one).
>   - **Reset from the terminal:** `npm run reset-admin` in `backend`, then restart the server and create a new admin
>     account at `http://localhost:3000/admin` (users stay).
>   - **Forgot password:** a 6-digit code goes to the admin email (needs the email settings), or on the server
>     computer a new password can be set directly. **Account settings** (name, username, email, password) in the menu.
>   - **Security:** stored in the database (`admins` collection) as a scrypt hash only; strong passwords; 5 wrong tries
>     lock sign-in for 15 minutes (doubling); same answer for wrong username / wrong password; sessions 2 hours, ended
>     by "Sign out", all ended by a password change; admin answers are never cached and never indexed.
> - **Desktop app device info:** the app reads this computer's MAC address (the adapter used for the internet), the other
>   adapters, local IP, computer name and Windows version, and sends them with its heartbeat. Browsers cannot read MAC
>   addresses ("— (browser)"). A one-time notice in the app and a line on the sign-up page say what is saved.
> - **In meetings:** a "Desktop app" / "Chrome" badge next to each participant, a toast "Jamie joined from Chrome", and the
>   access request card says which client the request came from. The server decides the client, never the page.
> - **New look** for the whole website and the desktop app's own pages (one design system, light and dark mode).
> - Personal names were removed from the website, installer and documents.
> - New settings: `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_EMAIL` (live hosting only), `CONNECTION_HISTORY_DAYS` (default 30), optional `PRESENCE_TIMEOUT_MS`, `TRUST_PROXY`,
>   `GEOIP_URL`, `GEOIP_DISABLED` — see `backend/.env.example`. Full list of changes: `CHANGES.md`.

## Earlier: CloudDesk 2.1.0

> **2.1.0 — what is new:**
> - **Windows download only:** the Desktop App page offers "Download for Windows" (file name, size and SHA-256 shown).
>   The installer is built with `BUILD-INSTALLER.bat` (Windows) or `desktop/installer/build-windows.sh` (Linux). It is
>   not included in this zip because of the size limit.
> - **Voice works with the camera off** (the voice plays from its own audio element).
> - **Remember Me**, **Sign in with Google** (optional, see Section 7), and the **Accept in Chrome** handoff from the app.
> - **Installer:** waits for CloudDesk to close, removes the old "CloudX" install, and can be code-signed (see
>   "Code signing" in `INSTALL-WINDOWS.md`).
> - Start the server, open **Dashboard → ⬇ Download for Windows**, install, and open **CloudDesk** from the desktop
>   icon.
> - **Desktop Access:** the person whose computer is shared is in the app. The other person (Chrome or app) presses
>   **Request Desktop Access**.
> - **Chrome Access:** the person whose Chrome is shared is in Google Chrome with the extension.
> - Steps: `desktop-app.html`. Full list of changes: `CHANGES.md`.

Browser-based meetings: video, audio, screen sharing, chat, and two kinds of remote access. **Chrome Access** shares
your Chrome window through the Chrome extension. **Desktop Access** shares your whole computer through the CloudDesk
desktop app. Only one session can run at a time, and nothing starts until the owner accepts.

## Desktop Access and the desktop app (new in 2.0.0)

| Part | Job |
|---|---|
| `meeting.html`, `js/app.js` | **Request Chrome Access** / **Request Desktop Access** buttons, the request card, the host bar, and the controller's full-window view |
| `backend/routes/access.js` | The same server-enforced request, decision and session flow for both modes. One active session per meeting; Desktop Access also blocks any other session of that owner in any meeting |
| `desktop/src/main.js` | The installed app (Electron): single instance, native "Allow / Deny" window, screen choice, always-on-top Pause / Stop bar, stop hotkey **Ctrl+Alt+Shift+X**, server checks every 3 s |
| `desktop/src/input/` | Mouse and keyboard, applied in the app's own process: `SendInput` on Windows, CoreGraphics on macOS |

**How it stays fast and has one cursor.** Mouse moves travel on their own unreliable WebRTC data channel and go straight
to the operating system, with no queue. The picture carries the host's real cursor, and the controller's pointer is
hidden over the picture, so only the real cursor exists. The cursor is shown as part of the live picture, so on a slow
connection it moves with the same delay as the picture.

**No agent.** Users install one app. There is no Node.js, service or background program; input code runs inside the app.

### Build the installer (Windows)
Double-click `BUILD-INSTALLER.bat`, enter the server address, and wait. The installer appears in `desktop\dist`.
Node.js and internet are needed on the computer that builds it, never on the computers that install it. The build
uses electron-builder's NSIS target only. Run the installer once; afterwards use the CloudDesk desktop icon.

**Code signing (optional, recommended for public use):** set `CERT_PFX` (path to the .pfx certificate) and
`CERT_PASSWORD` before running `BUILD-INSTALLER.bat`, or the same two variables before `build-windows.sh` (needs
`osslsigncode` on Linux). Without a certificate the installer still builds and works, but Windows SmartScreen warns
people until it is signed or has built a download reputation. Never tell users to turn SmartScreen off.

**Mac:** run `desktop/build-mac.sh` on a Mac (Apple's tools exist only there). The app is unsigned, so the first open is
right-click > Open. macOS then asks for Screen Recording and Accessibility.

### What each platform can do
| Platform | Be controlled | Control someone else |
|---|---|---|
| Windows 10 / 11 (app) | Yes | Yes |
| macOS (app) | Yes, after the two permissions | Yes |
| iPhone / iPad (Safari) | **No. Apple does not allow it for any app** | Yes, by touch, with a Send text box |
| Any browser, no app | No (Chrome Access is available in Chrome) | Yes |

### Known limits on Windows
- The UAC prompt, the lock screen and windows opened as administrator ignore remote input unless CloudDesk itself runs
  as administrator. Windows protects those on purpose.
- Ctrl+Alt+Del cannot be sent.
- Chrome Access must be accepted from Chrome, because it controls Chrome through the extension.

### Security added in 2.0.0
- The website is now an allow-list. Before, an encoded address such as `/%62ackend/data/jwt-secret.txt` could download
  the login secret and signing key.
- Security headers, CORS limited to this site and the extension, API rate limits, and login tokens pinned to HS256.
- Query objects are refused where a meeting code or session id is expected. Random codes cannot open signaling rooms.
- Accepts are serialized, so two simultaneous Accepts cannot both win.
- The desktop app allows calls only from the configured server's top frame, with sandboxed pages and Node.js off. Input
  needs the owner's native Allow plus a live server session.

**If your server was ever reachable from the internet with an older version:** stop it, delete
`backend/data/jwt-secret.txt` and `backend/data/access-signing-key.pem`, start it, and download the extension again.
Everyone has to log in again.

---

## Earlier versions: CloudDesk 1.9.0 (Cloud New IP)

Browser-based meetings: video, audio, screen sharing, chat, participant list, and **Chrome Access**. After explicit
approval, the other participant can see and control **the Chrome window your meeting is in**. That is your real Chrome,
through the **CloudDesk Browser Control** extension. It works in both directions: whoever shares their Chrome needs the
extension.

**New in 1.9.0:** the person in control chooses which IP address the websites see (**Owner's IP** or **My IP**,
Section 4c), every meeting has a **name** chosen by the host, and the **meeting code** is always shown at the top of
the meeting with a Copy button (Section 6).

- `INSTALL-WINDOWS.md` has copyable PowerShell commands, email setup and the manual test plan.
- `CHANGES.md` describes what changed in each version, the root causes, and the executed test results.

---

## 1. Package layout

| Path | What it is |
|---|---|
| `*.html`, `css/`, `js/app.js` | the website (plain HTML / CSS / JavaScript) |
| `backend/server.js` | Express server: website, API, meeting signaling |
| `backend/routes/access.js`, `backend/models/accessSession.js` | Chrome Access: request, decision and session, enforced by the server and stored in MongoDB |
| `backend/lib/access-keys.js` | the server's signing key for Chrome Access approvals (the private key stays in `backend/data/`) |
| `extension/`, `extension-install.html` | the CloudDesk Browser Control Chrome extension (1.9.0; `network.js` = the IP route) and its install page. The download (`/downloads/clouddesk-browser-control.zip`) is built by the server from this folder and includes the server's public key |
| `backend/lib/mailer.js` | email delivery for verification codes |
| `backend/routes/` | `auth.js` (sign-up, login, reset, contact), `rooms.js`, `meetings.js`, `access.js` |
| `backend/.env.example` | all settings, placeholders only — copy to `backend/.env` |
| `tests/` | automated tests (see Section 8) |

The ZIP contains no `node_modules/` (created by `npm install`), no real `.env`, no `backend/data/` (secrets and keys
are created on first start) and no `extension/server-key.js` (written by your server on start).

## 2. Setup (Windows)

1. Install the current **Node.js LTS**. Use **Google Chrome** for meetings with Chrome Access.
2. Copy `backend\.env.example` to `backend\.env` and fill in the email settings (Section 3).
3. Double-click `START-CLOUDDESK.bat`, or run `npm install` then `npm start` inside `backend`.
4. Open `http://localhost:3000`. `http://localhost:3000/api/health` shows the database and email status.
5. **After the server has started once**, install the Chrome extension from **your** server on every computer whose
   Chrome may be shared (Section 4).

Exact commands: `INSTALL-WINDOWS.md`.

## 2b. Going live (a real website address instead of localhost)

1. **Host the server** (the `backend` folder plus the website files next to it) on a Node.js host: a VPS (AWS EC2,
   DigitalOcean, Azure VM) or Render / Railway. A static-only host (for example AWS S3 website hosting) cannot run
   it, because CloudDesk needs its Node.js server. Use a MongoDB database the host can reach (e.g. MongoDB Atlas).
2. **Give it an https address**, e.g. `https://clouddesk.example.com` (Render / Railway give one; on a VPS use a
   domain + a reverse proxy such as Caddy or Nginx).
3. **Settings** — in the hosting dashboard's *environment variables* (no terminal, no file needed):
   `MONGO_URI`, `JWT_SECRET` (long random text), the email settings (Section 3), `TRUST_PROXY=1` when the host puts a
   proxy in front (Render / Railway / Nginx), and once `ADMIN_USERNAME` + `ADMIN_PASSWORD` + `ADMIN_EMAIL` to create
   the admin account (you can remove `ADMIN_PASSWORD` after the first start).
4. **Admin:** open `https://clouddesk.example.com/admin` and sign in with that admin account.
5. **Desktop app — no address to type:** CloudDesk connects to the website it was downloaded from (the installer reads
   Windows' download note). To build the live address into the app, run `BUILD-INSTALLER.bat` and type
   `https://clouddesk.example.com` when it asks; put the new `CloudDesk-Setup-*.exe` in `desktop\dist` on the server.
   An installed app can also be switched with **Download → "Already installed? Open in the app"** on the website.
   If the server is not running yet, the app waits on its address page and opens the website by itself when it starts.

## 3. Email (sign-up verification, password reset, Contact Us)

Sign-up works like this:

1. The visitor enters name, Gmail address and password → `POST /api/auth/register`.
   The server keeps a *pending* sign-up (password already bcrypt-hashed, kept only on the server) and emails a
   6-digit code made with a cryptographic random generator.
2. The visitor types the code → `POST /api/auth/register/verify`. Only now is the account created, and the visitor
   is logged in.
3. **Resend** → `POST /api/auth/register/resend` (60 s cooldown, at most 5 codes per email per hour, 30 code emails
   per visitor address per hour). A resend makes the previous code invalid.
4. A code expires after 10 minutes, allows 5 wrong attempts, and works once. Codes are stored only as HMAC hashes and
   are **never written to any log**.

Settings in `backend/.env` (choose one):

| Option | Variables |
|---|---|
| Any SMTP provider (Gmail, Outlook / Office 365, Brevo, SendGrid, Mailgun, Zoho, your host) | `SMTP_HOST`, `SMTP_PORT` (587 or 465), `SMTP_SECURE` (`true` for 465), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` |
| Gmail shortcut | `GMAIL_USER`, `GMAIL_APP_PASSWORD` (a 16-letter Google **App Password**, not the normal password) |
| Contact Us inbox (optional) | `OFFICIAL_EMAIL` |

Test the settings: `cd backend` then `node test-mail.js you@gmail.com`. It logs in, sends one test email and explains
any problem (wrong password, wrong port, sender not allowed, unreachable server) without printing secrets. The server
also checks the login at start and shows the result in the Backend window and on `/api/health`.

If sending fails, the visitor gets a short, clear message (for example *"…the server's email login was rejected.
Please contact the site owner."*) and the server log names the exact fix. Provider-specific steps are in
`INSTALL-WINDOWS.md`, Section 4.

## 4. Chrome Access (both directions)

### Architecture
| Part | Job |
|---|---|
| CloudDesk page (`js/app.js`) | One **Request Chrome Access** button; the request card (Accept / Reject); the warning bar with **Take back control**, **Show in Chrome**, **Hide live view** and **Revoke Access**; the controller's view (tab strip, address bar, Back / Forward / Reload, picture, mouse and keyboard) |
| CloudDesk server (`routes/access.js`) | Checks login and meeting membership on every call. Owns the state machine and stores it in MongoDB. Sends every state change to both pages. Signs the approval. Answers the extension's checks |
| Extension (`extension/background.js`) | Accepts only a server-signed approval that the server then confirms. Controls the tabs of the owner's meeting window through `chrome.debugger`. Re-checks with the server every 3 s. Stops on any "no" |

States: **Not requested → Pending → Approved → Active**, ending as **Rejected**, **Revoked**, **Expired** or
**Disconnected**. A session that has ended can never become valid again. A reload or reconnect needs a new request and
a new Accept.

### One-time setup on each computer that will SHARE its Chrome
1. Start the CloudDesk server once. It creates its signing key and writes `extension/server-key.js`.
2. Go to Dashboard → **Install Chrome Extension** → **Download the extension (ZIP)** from *the CloudDesk server you
   use*, and extract it to a permanent folder.
3. In `chrome://extensions`, remove any older "CloudDesk Browser Control" card. Turn **Developer mode** on, click
   **Load unpacked** and select the extracted folder. The card must say **1.9.0**.
4. Under **Details → Site access**, choose **On all sites**. The dashboard card turns **Installed · ready**.

### In a meeting
1. Person X presses **Request Chrome Access**. X sees **Pending**.
2. Person Y (whose Chrome would be shared) sees X's **account name and email**, what is shared, and a warning about
   logged-in sites. Y presses **Accept** or **Reject**.
3. On Accept, the server records **Approved** and gives Y's page a signed approval. Y's extension verifies it, the
   server confirms it (**Active**), and X sees Y's Chrome window: a tab strip of that window's tabs, address bar,
   Back / Forward / Reload, new tab, close tab, click, double-click, type, paste, scroll and shortcuts.
4. Y sees a red bar: *"X is controlling your Chrome window — now on <tab> · Connected"*. The bar also shows a live
   view of the controlled tab and has these buttons:
   - **Take back control** pauses X's input (view only); **Give control back** ends the pause.
   - **Show in Chrome** brings the controlled tab to the front.
   - **Revoke Access** ends the session.
5. **Sound (YouTube, videos):** Chrome Access sends pictures only. To let X hear the tab, Y presses **🔊 Share tab
   sound**, chooses the tab in Chrome's picker and keeps "Also share tab audio" on. Y still hears it locally. Chrome's
   sharing bar has "Share this tab instead" (switch tab) and **Stop**. Revoke stops the sound too.
6. When Y clicks one of the shared tabs in Chrome, control follows Y's choice. While Y is looking at the shared tabs,
   Y's window follows X's tab switches, so both see the same real tab.
7. The same controls are in the extension's toolbar menu (badge **LIVE** / **II**). Chrome's own "started debugging
   this browser" bar is shown the whole time; **Cancel** there also stops access.

### Scope: what is and is not shared
- **Shared:** every normal tab of the Chrome window that holds Y's CloudDesk meeting tab, including tabs opened or
  dragged into it later. Sites Y is logged in to in that window are visible to X. Close or move private tabs first,
  or use a separate Chrome window or profile for the meeting.
- **Not shared:**
  - CloudDesk itself
  - Chrome pages (Settings, New Tab, Web Store, other extensions), shown to X as 🔒 "cannot be controlled"
  - other windows, incognito and other Chrome profiles
  - Chrome's own toolbar and menus
  - other applications, the desktop and files
- **Never read or stored:** passwords, cookies, history and tokens. Nothing is recorded.

### Security
- Every page call needs a valid login and membership of that meeting. Only the owner of the Chrome can accept a
  request; the requester and outsiders get `403`. A request belongs to one meeting, one requester and one owner.
  Duplicates get `409 ALREADY_PENDING`, and requests are rate limited.
- Approval needs the owner's extension, version 1.8.0 or newer (1.9.0 for the **My IP** route).
- The server returns a signed approval (ECDSA P-256) plus a random session token **only to the owner's page**. The
  requester never sees either. The database stores only a hash of the token.
- The extension refuses a missing, modified, expired or foreign-signed approval, and a wrong token. Then it asks the
  server to activate the session (single use). Every 3 s it re-checks with a fresh random challenge that the signed
  answer must echo.
  - A different program on the computer (for example another localhost port) cannot pass, because it cannot sign.
  - If the server cannot be reached three times in a row, the extension stops (fail closed).
- Access ends on the server, and therefore in the extension, when:
  - it is revoked from either side
  - the time limit is reached (`ACCESS_MAX_MINUTES`, default 60)
  - either person leaves, the call ends, or a page reloads or rejoins
  - the owner's extension stops checking in
  - the server restarts
- The extension accepts commands only from CloudDesk pages (`config.js`), only for the active session, and only from
  the owner's meeting tab. Input is rate limited.

## 4b. Several meetings on one laptop (one Chrome profile per meeting)

| Question | Answer (from the code, verified by `test:multi`) |
|---|---|
| Several meetings at the same time? | Yes. Every meeting has its own code, members, messages and Chrome Access sessions on the server |
| Isolated browser per meeting? | Yes, when each meeting is opened in **its own Chrome profile**. The extension keeps **one** session per Chrome profile; a second meeting in the same profile is refused ("already running for another meeting in this Chrome profile") and the first is not disturbed |
| Two people controlling two sessions at once? | Yes: two profiles, two extension instances, two server sessions with different ids and tokens. Input, navigation and tabs go only to their own profile's window |
| Shared global session? | No. Server: per meeting, by session id and token. Extension: per Chrome profile |
| Audio in both meetings? | Yes (both meetings at once in the test). On one laptop both meetings use the same microphone and speakers, so both sisters hear you, and you hear both. Headphones help |
| Revoke / end one meeting? | Ends only that meeting's session; the other continues (control and audio) |
| Your own mouse, keyboard, other apps, personal Chrome? | Remote input goes into the shared profile's tabs inside Chrome (DevTools protocol), not to Windows. Your mouse, keyboard, desktop, other apps and your personal Chrome profile are never controlled |

Setup (Windows), once:
1. Chrome → profile icon (top right) → **Add** → create a profile, e.g. "CloudDesk A". Repeat for "CloudDesk B". Your
   normal profile stays your personal Chrome.
2. In EACH CloudDesk profile, install the extension (Section 4, steps 2–4). The same folder can be used.
3. Profile A: log in with email #1 and create meeting A. Profile B: log in with email #2 and create meeting B.
4. Open in each profile only the sites that sister may see. Sign in to sites inside that profile only if she may use
   that account.

## 4c. Network route: Owner's IP or My IP (1.9.0)

While X controls Y's Chrome window, X's Chrome Access panel has a **🌐 Network** switch:

| Choice | What happens | Which IP the websites see |
|---|---|---|
| **Owner's IP** (default) | Y's Chrome loads the pages itself, exactly as before. | **Y's** IP (for example Pakistan) |
| **My IP** | Y's Chrome still shows and runs the page, but every web request of the controlled tab travels through the meeting's encrypted WebRTC data channel to X's Chrome. X's CloudDesk extension makes the request on X's own internet connection and sends the answer back. | **X's** IP (for example the USA) |

- The panel shows the current choice and the public IP the websites see (looked up at ipwho.is / ipify.org).
  Switching reloads the page once, so the website sees the new address at once.
- Y's Chrome Access bar always says which route is used: *"Network: your IP"* or *"Network: X's IP"*. The request card
  tells Y about this choice before Y accepts.
- Y stays logged in: Y's cookies for that site travel with each request and cookies the site sets are saved in Y's
  Chrome. X's own cookies are never used.
- Covered: pages, images, scripts, form posts, downloads up to 25 MB, redirects, frames from other sites and the
  page's workers.
- **Take back control** (Y) switches every request back to Y's own connection at once (what Y types is never sent
  through X). **Give control back** restores X's choice.
- **Needs the CloudDesk extension 1.9.0 on BOTH computers.** X's extension does the requests; without it, **My IP**
  explains how to install it. Y's extension must be 1.9.0 too, otherwise X is told that Y must update.
- Safety:
  - X's extension makes requests only for X's own meeting tab, after X pressed **My IP**. It stops when Chrome
    Access ends, and never loads local addresses (localhost, 192.168.x.x, 10.x.x.x).
  - Local addresses on Y's side always load from Y's computer.
  - A request that cannot be answered fails; it never silently falls back to the other connection.
- Limits (see Section 9): WebSocket connections (live chat feeds, some games) and WebRTC calls made *by a website*
  still use Y's connection, and very large downloads (over 25 MB) or streaming that never ends are not relayed.

## 5. Screen sharing (separate from Chrome Access)

**Share** sends your screen on its own video track. The other person sees it in a separate, view-only stage above the
camera tiles; it cannot be clicked or typed into. Camera and microphone keep working independently; stopping the
share removes only the share view. Chrome Access is a different feature (Section 4).

## 6. Accounts and meetings

- **Meeting name (1.9.0):** Create Meeting first asks for a **Meeting name** (required, up to 60 characters). The name
  is the heading of the meeting room, the browser tab title, and what **Recent meetings** on the dashboard shows
  (instead of "My Meeting").
- **Meeting code in the meeting (1.9.0):** the top right of the meeting shows **MEETING CODE** with a **Copy** button,
  for the host and the participant, so nobody has to go back to the Create page to share it.

- Login tokens are per browser tab; several tabs and several meetings of the same account work at the same time.
- Starting or leaving one meeting no longer ends the meeting record of another meeting of the same account.
- The server decides membership: a meeting must exist, holds at most 2 people, and only joined participants can send
  or read its messages. A participant id belongs to one account and cannot be taken over.

## 7. Configuration

| Setting | Where | Default |
|---|---|---|
| Server port | `PORT` | 3000 |
| Database | `MONGO_URI` (falls back to a built-in local database) | `mongodb://127.0.0.1:27017/clouddesk` |
| Login token secret | `JWT_SECRET` (created automatically if missing) | auto |
| Email | `SMTP_*` + `MAIL_FROM`, or `GMAIL_USER` + `GMAIL_APP_PASSWORD`; `OFFICIAL_EMAIL` | — |
| Sign in with Google (optional) | `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` (both needed; the button stays off otherwise). Redirect URI in Google Cloud: `<server>/api/auth/google/callback` | off |
| Public address of the server (optional) | `PUBLIC_URL`, e.g. behind a Dev Tunnel or proxy; used to build the Google redirect | the address of the request |
| TURN relay for meetings between different networks | `TURN_URLS` (comma-separated `turn:` / `turns:` URLs), `TURN_USERNAME`, `TURN_CREDENTIAL` — your own TURN server (e.g. coturn) or a service you choose | none (STUN only) |
| Extension IDs the server accepts | `EXTENSION_IDS` | `omakekhcanddbmndagcibjkgpialjihc` |
| Oldest extension version accepted | `EXTENSION_MIN_VERSION` | 1.8.0 |
| Chrome Access limits | `ACCESS_REQUEST_SECONDS`, `ACCESS_MAX_MINUTES`, `ACCESS_START_SECONDS`, `ACCESS_EXTENSION_SILENCE_SECONDS`, `ACCESS_REQUEST_GAP_SECONDS`, `ACCESS_REQUESTS_PER_10_MIN` | 120 s, 60 min, 60 s, 20 s, 3 s, 8 |
| Chrome Access signing key | `backend/data/access-signing-key.pem` (created automatically; never share it; deleting it means every extension must be downloaded again) | auto |
| Admin (2.2.0) | `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_EMAIL` — only to create the admin account on live hosting (otherwise create it at `http://localhost:3000/admin` on the server computer) | none |
| Connection history (2.2.0) | `CONNECTION_HISTORY_DAYS` — closed connection records are deleted after this many days | 30 |
| Recordings folder (2.3.0) | `RECORDINGS_DIR` — where recording files are kept (never served publicly) | `backend/data/recordings` |
| Recording size limit (2.3.0) | `RECORDING_MAX_MB` — one recording stops at this size | 1024 |
| Keep recordings / logs (2.3.0) | `RECORDING_RETENTION_DAYS`, `LOG_RETENTION_DAYS` — defaults until the admin saves a policy on the admin page | 30 / 90 |
| Consent wait (2.3.0) | `MONITOR_CONSENT_SECONDS`, `RECORDING_CONSENT_SECONDS` — an unanswered request expires | 120 / 120 |
| Online timeout (2.2.0) | `PRESENCE_TIMEOUT_MS` — no heartbeat for this long = page closed | 60000 |
| Trusted proxies for the visitor's IP (2.2.0) | `TRUST_PROXY` (Express "trust proxy" value). Default trusts only a proxy on this computer (dev tunnel, local reverse proxy) | loopback |
| City / country lookup (2.2.0) | `GEOIP_URL` (free ipwho.is by default), `GEOIP_DISABLED=1` to turn it off | on |
| Sites allowed to use the extension | `extension/config.js` + the three lists in `extension/manifest.json` | localhost, 127.0.0.1 (any port), `https://*.devtunnels.ms` |

## 8. Running the tests

```powershell
cd C:\CloudDesk\backend; npm install
cd ..\tests;             npm install
$env:CHROME_PATH = "C:\path\to\chrome-for-testing\chrome.exe"   # Chrome for Testing / Chromium (branded Chrome ignores --load-extension)
npm run test:api          # rooms, membership, the Chrome Access rules (identity, approval, revoke, expiry, other meetings, signatures)
npm run test:login        # login, tokens, "email not configured" handling
npm run test:email        # sign-up + verification against a local test mail server
npm run test:extension    # the extension: signed approvals only, window scope, Chrome pages, input, pause, revoke, replay
npm run test:background   # real hidden + sleeping tabs (no Playwright)
npm run test:meeting      # two people: request, reject, accept, control, pause, revoke, both directions, reload / leave
npm run test:old-extension   # extensions 1.1.0 and 1.6.0 are refused as outdated
npm run test:tunnel       # the extension on a https://*.devtunnels.ms address
npm run test:signup-ui    # the sign-up pages in a real browser
npm run test:pages        # every page loads without script errors
npm run test:multi        # one laptop: two meetings, two Chrome profiles, two sisters controlling at once
npm run test:audit        # QA audit: audio both ways, mute, share, camera, chat, end call, limits, logout
npm run test:network      # 1.9.0: meeting name + code; Owner's IP / My IP (two source addresses, cookies, POST, redirect, frames, pause, revoke)
npm run test:presence     # 2.2.0: heartbeat / offline / IP + place / desktop app vs browser / MAC only from the app / admin API 403 / badges
npm run test:ui-presence  # 2.2.0: the real desktop app + Chrome: privacy notice, badges, join toast, admin page, offline on close
npm run test:admin-auth   # 2.2.0: the admin account: setup only on the server computer, sign-in lock, sessions, reset code, delete users
npm run test:login-return # 2.2.0: after login back on the page that asked for it; Download page shows the user menu
```

The browser tests open visible windows. On Linux run them under
`xvfb-run -a`.

## 9. Honest limits (what a normal Chrome extension cannot do)

- **Only the page area of tabs.** An extension cannot drive Chrome's own toolbar, address bar, menus, settings,
  bookmarks bar, downloads bar, permission prompts, print or file dialogs, or windows of other apps.
  - CloudDesk gives the controller its own address bar, Back / Forward / Reload and a tab strip, which act on the
    tabs.
  - A prompt that Chrome shows itself (for example "Allow camera?", a file picker or a print dialog) must be answered
    by the owner.
  - Real full-window or desktop control would need a separately installed native program. That is deliberately not
    included.
- **Protected pages.** `chrome://` pages, the Chrome Web Store and other extensions' pages cannot be controlled.
  They are shown as 🔒 and refused with a clear message.
- **Privacy versus "everything in the window".** Sharing the window means X sees every site you are logged in to in
  that window. No extension can share the whole window while keeping some of its tabs private. Use a separate window
  or a separate Chrome profile for meetings.
- **Physical view.** The real tab changes in your Chrome as X works. You see it when that tab is in front (use **Show
  in Chrome**, or click it), and in the live view in the meeting page.
  - Bringing it to the front puts the meeting tab in the background. The meeting keeps running.
  - Tip: drag the meeting tab into its own window after accepting. The shared window stays the one chosen at Accept.
- **"is debugging this browser".** Chrome shows this bar during access. It cannot be hidden, and **Cancel** on it
  stops access.
- **Proof of the extension.** A web page cannot prove cryptographically that an extension is installed. The checks
  at room creation and approval stop the normal flows; the extension then enforces the session on its own.
- **One server per extension download.** The extension trusts the server it was downloaded from. To use another
  CloudDesk server, download the extension from that server.
- Meeting media is peer-to-peer WebRTC. With STUN only, some network pairs cannot connect. Set `TURN_URLS` in
  `backend/.env` (Section 7).
- The microphone starts OFF in every meeting; press **Mic** to talk.
- **My IP route (1.9.0).** A Chrome extension can route the normal web requests of a tab, but not its WebSocket
  connections or the WebRTC calls a website makes itself; those still use the owner's connection. Responses are
  relayed whole (up to 25 MB each), so endless streams (some live video) do not work in **My IP** mode. The
  route is as fast as the meeting connection between the two computers, so pages load slower than on the owner's own
  connection.

## 10. Legacy files

The old desktop agent and the 1.7.0 isolated-browser experiment were removed (see the git history if needed).
