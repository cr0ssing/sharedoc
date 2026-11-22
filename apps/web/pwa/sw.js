// Service worker template. pwa/plugin.ts fills in VERSION and PRECACHE at build time with every
// file in dist, so the app shell loads offline. Documents, comments and accounts stay online-only.
const VERSION = "__PWA_VERSION__";
const PRECACHE = "__PWA_PRECACHE__";
const PREFIX = "sharedoc-";
const CACHE = PREFIX + VERSION;
const PRECACHED = new Set(PRECACHE);
// Client-side routes that get the app shell. Keep in sync with SPA_ROUTE in
// apps/server/src/routes/static.ts. Every other navigation (raw document frames under
// /d/:id/raw, /api/auth redirects, /llms.txt, ...) goes to the server untouched.
const SPA_ROUTE = /^\/(d\/[0-9a-z]{12}(\/edit)?\/?|imprint\/?|privacy\/?|account\/?|activate\/?)?$/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  // Keep the previous version as well: a page loaded before this update may still lazy-load its
  // own chunks until it reloads.
  event.waitUntil(
    caches
      .keys()
      .then((keys) => {
        const older = keys.filter((key) => key.startsWith(PREFIX) && key !== CACHE);
        return Promise.all(older.slice(0, -1).map((key) => caches.delete(key)));
      })
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (!SPA_ROUTE.test(url.pathname)) return;
    // Network first, so an online visit always gets the current release; the cached shell is
    // the offline fallback. Precached copies were fetched without the Origin header, so ignore Vary.
    event.respondWith(
      fetch(request).catch(() =>
        caches
          .match("/index.html", { cacheName: CACHE, ignoreVary: true })
          .then((response) => response ?? Response.error()),
      ),
    );
    return;
  }
  // Only build output: hashed assets (including an older release's) and the files in public/.
  if (!url.pathname.startsWith("/assets/") && !PRECACHED.has(url.pathname)) return;
  // Ignore query strings: the precache stores every URL bare.
  event.respondWith(
    caches
      .match(request, { ignoreSearch: true, ignoreVary: true })
      .then((response) => response ?? fetch(request)),
  );
});
