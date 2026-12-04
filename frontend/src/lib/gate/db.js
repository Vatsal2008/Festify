// lib/gate/db.js — the scanner's on-device storage (IndexedDB).
//
//   kv        token:<event>, manifest:<event>, lastSync:<event>, device
//   queue     scans waiting to reach the server, keyed by client_scan_id
//   admitted  <event>|<ticket>|<day> -> scanned_at, for admissions this
//             device made that the cached manifest doesn't know about yet
//
// Everything here is the device's own record of the gate. It survives a
// reload and a dead connection, which is the point.
const DB_NAME = 'festify-gate';
const DB_VERSION = 1;

let opening;
function db() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('queue')) {
          d.createObjectStore('queue', { keyPath: 'client_scan_id' }).createIndex('event', 'event_id');
        }
        if (!d.objectStoreNames.contains('admitted')) d.createObjectStore('admitted');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opening = null; reject(req.error); };
    });
  }
  return opening;
}

/** Run `op` against one store in one transaction; resolves when it commits. */
async function run(store, mode, op) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = op(t.objectStore(store));
    t.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const kv = {
  get: (key) => run('kv', 'readonly', (s) => s.get(key)),
  set: (key, value) => run('kv', 'readwrite', (s) => s.put(value, key)),
  del: (key) => run('kv', 'readwrite', (s) => s.delete(key)),
};

export const queue = {
  add: (scan) => run('queue', 'readwrite', (s) => s.put(scan)),
  forEvent: (eventId) => run('queue', 'readonly', (s) => s.index('event').getAll(eventId)),
  putMany: (scans) => run('queue', 'readwrite', (s) => { scans.forEach((x) => s.put(x)); }),
  removeMany: (ids) => run('queue', 'readwrite', (s) => { ids.forEach((id) => s.delete(id)); }),
};

const admittedKey = (eventId, ticketId, day) => `${eventId}|${ticketId}|${day}`;

export const admitted = {
  key: admittedKey,
  add: (eventId, ticketId, day, at) => run('admitted', 'readwrite', (s) => s.put(at, admittedKey(eventId, ticketId, day))),
  /** Map of "<ticket>|<day>" -> scanned_at for one event. */
  async forEvent(eventId) {
    const prefix = `${eventId}|`;
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    const d = await db();
    return new Promise((resolve, reject) => {
      const out = new Map();
      const t = d.transaction('admitted', 'readonly');
      const req = t.objectStore('admitted').openCursor(range);
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        out.set(String(c.key).slice(prefix.length), c.value);
        c.continue();
      };
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
    });
  },
  clearEvent: (eventId) =>
    run('admitted', 'readwrite', (s) => s.delete(IDBKeyRange.bound(`${eventId}|`, `${eventId}|￿`))),
};

/** A random id for this device, kept so the server can tell gates apart. */
export async function deviceId() {
  let id = await kv.get('device');
  if (!id) {
    id = `dev-${crypto.randomUUID().slice(0, 8)}`;
    await kv.set('device', id);
  }
  return id;
}
