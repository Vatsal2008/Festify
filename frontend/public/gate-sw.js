// gate-sw.js — keeps the gate scanner (/gate, /gate/*) loading without a network.
//
// Scope is /gate only: the rest of Festify is not cached by a service
// worker, so a deploy reaches attendees exactly as before.
//   - navigations: network first, falling back to the cached app shell
//   - /assets/*: cache first (file names are content hashes, so a cached
//     copy is never stale)
// API calls go to another origin and are never touched; scans that can't
// reach the server wait in IndexedDB, not here.
const CACHE = 'festify-gate-v1';
const SHELL = '/';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const res = await fetch(SHELL, { cache: 'no-store' });
    if (res.ok) {
      await cache.put(SHELL, res.clone());
      // The entry script and stylesheet the shell points at.
      const html = await res.text();
      const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
      await Promise.all(assets.map((a) => cache.add(a).catch(() => {})));
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('festify-gate-') && n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

// The page sends what it loaded before this worker controlled it.
self.addEventListener('message', (event) => {
  const { type, urls } = event.data || {};
  if (type !== 'cache' || !Array.isArray(urls)) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const own = urls.filter((u) => new URL(u, self.location.origin).origin === self.location.origin);
    await Promise.all(own.map(async (u) => {
      if (!(await cache.match(u))) await cache.add(u).catch(() => {});
    }));
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        // Every route serves the same index.html; keep the newest.
        if (res.ok) (await caches.open(CACHE)).put(SHELL, res.clone());
        return res;
      } catch {
        return (await caches.match(SHELL)) || Response.error();
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/assets/') || url.pathname === '/favicon.svg' || url.pathname === '/gate.webmanifest') {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res.ok) (await caches.open(CACHE)).put(req, res.clone());
      return res;
    })());
  }
});
