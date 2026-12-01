// Tests for public/gate-sw.js, the service worker that keeps the scanner
// loadable offline. A real worker needs a browser with a secure origin, so
// this runs the worker's own source in a Node VM against a small simulated
// Cache Storage / fetch, and drives its events directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../public/gate-sw.js'), 'utf8');
const ORIGIN = 'https://festify.test';

function worker({ online = true } = {}) {
  const store = new Map(); // cache name -> Map(url -> Response-like)
  const listeners = {};
  const network = new Map([
    [`${ORIGIN}/`, 'INDEX-HTML'],
    [`${ORIGIN}/gate.webmanifest`, '{}'],
    [`${ORIGIN}/gate-icon.svg`, '<svg/>'],
    [`${ORIGIN}/assets/GatePage-abc123.js`, 'JS'],
  ]);
  const hits = [];
  const res = (body, ok = true) => ({ ok, body, clone() { return this; } });

  const cacheApi = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const m = store.get(name);
    return {
      addAll: async (urls) => urls.forEach((u) => m.set(`${ORIGIN}${u}`, res(network.get(`${ORIGIN}${u}`)))),
      add: async (u) => { if (!network.has(u)) throw new Error('404'); m.set(u, res(network.get(u))); },
      put: async (req, r) => m.set(typeof req === 'string' ? (req.startsWith('http') ? req : `${ORIGIN}${req}`) : req.url, r),
    };
  };
  const ctx = {
    URL, Response: { error: () => ({ error: true }) },
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async (n) => cacheApi(n),
      keys: async () => [...store.keys()],
      delete: async (n) => store.delete(n),
      match: async (req) => {
        const key = typeof req === 'string' ? (req.startsWith('http') ? req : `${ORIGIN}${req}`) : req.url;
        for (const m of store.values()) if (m.has(key)) return m.get(key);
        return undefined;
      },
    },
    fetch: async (req) => {
      hits.push(req.url);
      if (!online) throw new TypeError('offline');
      // Like the real host (vercel.json rewrites everything to index.html):
      // an unknown page URL gets the SPA shell; an unknown asset is a 404.
      if (!network.has(req.url)) {
        return new URL(req.url).pathname.startsWith('/assets/') ? res('404', false) : res(network.get(`${ORIGIN}/`));
      }
      return res(network.get(req.url));
    },
  };
  vm.runInNewContext(source, ctx);

  const dispatch = async (type, event) => {
    let pending;
    listeners[type]({ ...event, waitUntil: (p) => { pending = p; }, respondWith: (p) => { event.__response = p; pending = p; } });
    await pending;
    return event.__response;
  };
  return { store, hits, dispatch, listeners, ctx, network };
}

const get = (url, mode = 'cors') => ({ request: { method: 'GET', url: `${ORIGIN}${url}`, mode } });

test('install pre-caches the app shell', async () => {
  const w = worker();
  await w.dispatch('install', {});
  const cached = [...w.store.get('festify-gate-v1').keys()];
  assert.deepEqual(cached.sort(), [`${ORIGIN}/`, `${ORIGIN}/gate-icon.svg`, `${ORIGIN}/gate.webmanifest`].sort());
});

test('activate deletes caches from older versions', async () => {
  const w = worker();
  w.store.set('festify-gate-v0', new Map());
  w.store.set('somebody-elses', new Map());
  await w.dispatch('activate', {});
  assert.equal(w.store.has('festify-gate-v0'), false);
});

test('a navigation is network-first and refreshes the cached shell', async () => {
  const w = worker();
  w.network.set(`${ORIGIN}/`, 'NEW-DEPLOY');
  const r = await w.dispatch('fetch', get('/gate/abc', 'navigate'));
  assert.equal((await r).body, 'NEW-DEPLOY');
  await new Promise((s) => setTimeout(s, 5));
  assert.equal(w.store.get('festify-gate-v1').get(`${ORIGIN}/`).body, 'NEW-DEPLOY', 'the next offline visit should get the newest shell');
});

test('offline, a navigation to any gate URL is served the cached shell', async () => {
  const w = worker();
  await w.dispatch('install', {});
  w.ctx.fetch = async () => { throw new TypeError('offline'); };
  for (const url of ['/gate/abc', '/gate', '/gate/xyz?x=1']) {
    const r = await w.dispatch('fetch', get(url, 'navigate'));
    assert.equal((await r).body, 'INDEX-HTML', url);
  }
});

test('built assets are cached on first use and served with no network afterwards', async () => {
  const w = worker();
  const first = await w.dispatch('fetch', get('/assets/GatePage-abc123.js'));
  assert.equal((await first).body, 'JS');
  await new Promise((s) => setTimeout(s, 5));
  w.ctx.fetch = async () => { throw new TypeError('offline'); };
  const again = await w.dispatch('fetch', get('/assets/GatePage-abc123.js'));
  assert.equal((await again).body, 'JS');
});

test('the data API and other origins are never intercepted', async () => {
  const w = worker();
  const calls = [];
  for (const req of [
    { method: 'GET', url: `${ORIGIN}/gate-api/abc/manifest`, mode: 'cors' },
    { method: 'GET', url: 'https://api.festify.test/events', mode: 'cors' },
    { method: 'POST', url: `${ORIGIN}/assets/x.js`, mode: 'cors' },
    { method: 'GET', url: `${ORIGIN}/somewhere-else.json`, mode: 'cors' },
  ]) {
    w.listeners.fetch({ request: req, respondWith: () => calls.push(req.url) });
  }
  assert.deepEqual(calls, [], 'the worker must leave these to the network (and to the app\'s own offline handling)');
});

test('the page can hand the worker the files it loaded, and foreign URLs are ignored', async () => {
  const w = worker();
  await w.dispatch('message', { data: { type: 'precache', urls: [`${ORIGIN}/assets/GatePage-abc123.js`, 'https://evil.test/x.js', `${ORIGIN}/assets/missing.js`] } });
  const keys = [...(w.store.get('festify-gate-v1')?.keys() ?? [])];
  assert.deepEqual(keys, [`${ORIGIN}/assets/GatePage-abc123.js`]);
});
