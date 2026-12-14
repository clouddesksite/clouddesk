/*
 * CloudDesk service worker (PWA). Privacy rules:
 *  - NEVER caches /api/*, /downloads/*, /admin or any page (HTML). Pages always come from the server, so a signed-out
 *    or different user never sees someone else's page, and nothing private is kept on the device by this worker.
 *  - Caches only the public, versioned design files (css/js/fonts/icons) and the offline page.
 *  - Login tokens live in the page's own storage as before; this worker never reads or stores them.
 * Update: a new version waits until the page asks it to take over (js/pwa.js shows "Update available - Reload").
 */
const VERSION = "2.5.8";
const CACHE = "clouddesk-static-" + VERSION;
const PRECACHE = [
  "/offline.html",
  "/css/styles.css?v=" + VERSION, "/css/theme.css?v=" + VERSION, "/css/pages.css?v=" + VERSION,
  "/js/theme-init.js?v=" + VERSION, "/js/page-offline.js?v=" + VERSION,
  "/img/icon-192.png", "/img/icon-512.png", "/img/clouddesk-icon.svg"
];
const STATIC = /^\/(?:css|js|img)\/[A-Za-z0-9_.-]+$/;
const NEVER = /^\/(?:api|downloads|admin)(?:\/|$)/;

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).catch(() => {}));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("clouddesk-") && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("message", event => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || NEVER.test(url.pathname)) return;   // network only, never stored

  // Pages: always the network; only when offline, the offline page.
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).catch(() => caches.match("/offline.html")));
    return;
  }
  // Public design files: cache first (the ?v= version in the address changes on every release).
  if (STATIC.test(url.pathname)) {
    event.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res.ok && res.type === "basic") { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    })));
  }
});
