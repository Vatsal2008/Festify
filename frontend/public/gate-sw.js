// gate-sw.js — keeps the gate scanner usable with no connection.
//
// Scope: /gate. It does two jobs and nothing else:
//   1. Serve the app shell (index.html + the hashed JS/CSS the scanner
//      page uses) from cache when the network is unavailable, so a guard
//      who opens the scanner in a basement still gets it.
//   2. Stay out of the way of the API: /gate-api and any cross-origin
//      request go straight to the network. Offline behaviour for data is
//      the app's job (IndexedDB), not the worker's.
const CACHE = 'festify-gate-v1';
const SHELL = ['/', '/gate.webmanifest', '/gate-icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The page lists the assets it loaded; keep them for the next, offline, visit.
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'precache') return;
  const urls = (event.data.urls || []).filter((u) => new URL(u).origin === self.location.origin);
  event.waitUntil(caches.open(CACHE).then((c) => Promise.all(urls.map((u) => c.add(u).catch(() => {})))));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;          // API on another origin, fonts, ...
  if (url.pathname.startsWith('/gate-api')) return;

  // Page navigations: network first (so a deploy is picked up), cache when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));  // one SPA shell serves every route
          return res;
        })
        .catch(() => caches.match('/').then((r) => r || Response.error())),
    );
    return;
  }

  // Hashed build assets never change under the same name: cache first.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })),
    );
  }
});
