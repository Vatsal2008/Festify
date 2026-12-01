// store.js — the scanner's offline memory (IndexedDB), one database per event.
//
//   meta     key/value: the session, the event, the public key, last sync
//   tickets  the downloaded ticket list, keyed by ticket id
//   scans    every scan this device made or was told about, keyed by the
//            client_scan_id that makes syncing idempotent. `synced: 0|1`
//
// IndexedDB survives the tab closing, the phone locking and the battery
// dying, which is the point: a queued scan must never be lost to any of
// those. (localStorage is synchronous, size-capped, and strings only.)
const VERSION = 1;

export function openGateDb(eventId) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`festify-gate-${eventId}`, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('meta');
      db.createObjectStore('tickets', { keyPath: 'id' });
      const scans = db.createObjectStore('scans', { keyPath: 'client_scan_id' });
      scans.createIndex('synced', 'synced');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(db, storeName, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    let result;
    Promise.resolve(fn(tx.objectStore(storeName))).then((r) => { result = r; }).catch(reject);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const wrap = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

export function gateStore(db) {
  return {
    getMeta: (key) => run(db, 'meta', 'readonly', (s) => wrap(s.get(key))),
    setMeta: (key, value) => run(db, 'meta', 'readwrite', (s) => wrap(s.put(value, key))),
    clearAll: () => Promise.all(['meta', 'tickets', 'scans'].map((n) => run(db, n, 'readwrite', (s) => wrap(s.clear())))),

    putTickets: (list) => run(db, 'tickets', 'readwrite', (s) => { list.forEach((t) => s.put(t)); }),
    clearTickets: () => run(db, 'tickets', 'readwrite', (s) => wrap(s.clear())),
    allTickets: () => run(db, 'tickets', 'readonly', (s) => wrap(s.getAll())),

    addScan: (scan) => run(db, 'scans', 'readwrite', (s) => wrap(s.put(scan))),
    putScans: (list) => run(db, 'scans', 'readwrite', (s) => { list.forEach((x) => s.put(x)); }),
    allScans: () => run(db, 'scans', 'readonly', (s) => wrap(s.getAll())),
    pendingScans: async () => (await run(db, 'scans', 'readonly', (s) => wrap(s.getAll())))
      .filter((x) => x.synced === 0)
      .sort((a, b) => a.scanned_at.localeCompare(b.scanned_at)),
    markSynced: (updates) => run(db, 'scans', 'readwrite', (s) => {
      updates.forEach(({ id, result, detail }) => {
        const r = s.get(id);
        r.onsuccess = () => { if (r.result) s.put({ ...r.result, synced: 1, server_result: result, server_detail: detail }); };
      });
    }),
  };
}
