// lib/gate/scanner.js — the offline-first gate: decide locally, queue,
// sync when there is a connection.
//
// Auth is either a gate link token (X-Gate-Token) or the signed-in
// member's session. Requests use fetch rather than the app's axios client
// so a rejected gate link never triggers the app's sign-out-on-401.
import { BASE_URL, tokenStore } from '@/lib/api/client';
import { admitted, deviceId, kv, queue } from './db';
import { identify } from './verify';

export const MAX_BATCH = 500;

export class GateAuthError extends Error {}

export function authHeaders(auth) {
  return auth?.token ? { 'X-Gate-Token': auth.token } : { Authorization: `Bearer ${tokenStore.get()}` };
}

async function call(eventId, path, auth, init = {}) {
  const res = await fetch(`${BASE_URL}/gate-scanner/${eventId}${path}`, {
    ...init,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...authHeaders(auth), ...(init.headers || {}) },
  });
  if (res.status === 401 || res.status === 403) {
    const body = await res.json().catch(() => ({}));
    const detail = body?.detail;
    throw new GateAuthError(
      (detail && typeof detail === 'object' && detail.message)
      || (typeof detail === 'string' && detail)
      || "This scanner isn't allowed for this event.",
    );
  }
  if (!res.ok) {
    const err = new Error(res.status === 429 ? 'Too many requests. Waiting before the next try.' : `Server error (${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// ── manifest ──────────────────────────────────────────────────────

export const cachedManifest = (eventId) => kv.get(`manifest:${eventId}`);

export async function fetchManifest(eventId, auth) {
  const manifest = await call(eventId, '/manifest', auth);
  await kv.set(`manifest:${eventId}`, manifest);
  return manifest;
}

const scannedSets = new WeakMap();
function scannedSet(manifest) {
  if (!scannedSets.has(manifest)) {
    scannedSets.set(manifest, new Set((manifest.scanned || []).map(([t, d]) => `${t}|${d}`)));
  }
  return scannedSets.get(manifest);
}

export function maxDays(manifest) {
  return Math.max(1, ...Object.values(manifest?.tiers || {}).map((t) => t.valid_days || 1));
}

// ── deciding ──────────────────────────────────────────────────────

/**
 * What the gate should do with a code, from the cached manifest alone.
 * { outcome, tone: ok|warn|bad, title, detail, ticketId?, queue }
 * outcome 'unknown' means only the server can answer.
 */
export async function classify(code, manifest, day, localAdmits) {
  const id = await identify(code, manifest);
  if (id.kind === 'invalid') {
    return { outcome: 'invalid', tone: 'bad', title: "Don't admit", detail: id.reason, queue: id.queue };
  }
  if (id.kind === 'unknown') {
    return { outcome: 'unknown', tone: 'warn', title: "Can't check here", detail: id.reason, queue: false };
  }
  const { ticketId } = id;
  const tier = manifest.tiers?.[id.tierId]?.name;
  const blocked = manifest.blocked?.[ticketId];
  if (blocked) return { outcome: 'blocked', tone: 'bad', title: "Don't admit", detail: blocked, ticketId, queue: true };
  if (day > id.validDays) {
    return { outcome: 'invalid', tone: 'bad', title: "Don't admit", detail: `This ticket isn't valid on day ${day}.`, ticketId, queue: true };
  }
  const key = `${ticketId}|${day}`;
  const here = localAdmits.get(key);
  if (here || scannedSet(manifest).has(key)) {
    return {
      outcome: 'duplicate',
      tone: 'warn',
      title: 'Already scanned',
      detail: here
        ? `Admitted at this gate at ${new Date(here).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}. Don't admit again.`
        : "Already checked in. Don't admit again.",
      ticketId,
      queue: true,
    };
  }
  return { outcome: 'admitted', tone: 'ok', title: 'Admit', detail: tier || 'Valid ticket', ticketId, queue: true };
}

/** A server result in the same shape as classify()'s. */
export function fromServer(result) {
  if (result.outcome === 'admitted') return { outcome: 'admitted', tone: 'ok', title: 'Admit', detail: 'Checked with the server.', ticketId: result.ticket_id };
  if (result.outcome === 'duplicate') return { outcome: 'duplicate', tone: 'warn', title: 'Already scanned', detail: result.reason || "Don't admit again.", ticketId: result.ticket_id };
  return { outcome: result.outcome, tone: 'bad', title: "Don't admit", detail: result.reason || 'Not a valid ticket.', ticketId: result.ticket_id };
}

/** A scan as the server wants it. */
export async function newScan(eventId, code, day, gateId) {
  return {
    client_scan_id: crypto.randomUUID(),
    event_id: eventId,
    code: code.trim(),
    scanned_at: new Date().toISOString(),
    day_number: day,
    device_id: await deviceId(),
    gate_id: gateId || null,
  };
}

/** Keep a scan the device decided on, so it reaches the server eventually. */
export async function record(scan, verdict) {
  await queue.add({ ...scan, local_outcome: verdict.outcome });
  if (verdict.outcome === 'admitted') {
    await admitted.add(scan.event_id, verdict.ticketId, scan.day_number, scan.scanned_at);
  }
}

const wire = ({ client_scan_id, code, scanned_at, day_number, device_id, gate_id }) =>
  ({ client_scan_id, code, scanned_at, day_number, device_id, gate_id });

/** Ask the server right now, without queueing (for codes the device can't check). */
export async function checkOnline(eventId, auth, scan) {
  const res = await call(eventId, '/sync', auth, { method: 'POST', body: JSON.stringify({ scans: [wire(scan)] }) });
  const result = res.results[0];
  if (result?.outcome === 'admitted') await admitted.add(eventId, result.ticket_id, scan.day_number, scan.scanned_at);
  return { result, counts: pickCounts(res) };
}

const pickCounts = (r) => ({ tickets_issued: r.tickets_issued, checked_in: r.checked_in, remaining: r.remaining });

export const pendingCount = async (eventId) => (await queue.forEvent(eventId)).length;
/** Admissions on this device the server hasn't counted yet (refusals excluded). */
export const pendingAdmits = async (eventId) =>
  (await queue.forEvent(eventId)).filter((s) => s.local_outcome === 'admitted').length;
export const lastSync = (eventId) => kv.get(`lastSync:${eventId}`);

/**
 * Send queued scans, oldest first. Re-sending is safe: the server keys
 * each scan on its client_scan_id. Returns the scans the device admitted
 * that the server did not (another gate got there first).
 */
export async function sync(eventId, auth) {
  const pending = (await queue.forEvent(eventId)).sort((a, b) => a.scanned_at.localeCompare(b.scanned_at));
  if (!pending.length) {
    await kv.set(`lastSync:${eventId}`, new Date().toISOString());
    return { sent: 0, conflicts: [], counts: null };
  }
  const conflicts = [];
  let counts = null;
  for (let i = 0; i < pending.length; i += MAX_BATCH) {
    const batch = pending.slice(i, i + MAX_BATCH);
    const res = await call(eventId, '/sync', auth, { method: 'POST', body: JSON.stringify({ scans: batch.map(wire) }) });
    const byId = new Map(res.results.map((r) => [r.client_scan_id, r]));
    for (const s of batch) {
      const r = byId.get(s.client_scan_id);
      if (s.local_outcome === 'admitted' && r && r.outcome !== 'admitted') {
        conflicts.push({ ...r, scanned_at: s.scanned_at, gate_id: s.gate_id });
      }
    }
    await queue.removeMany(batch.map((s) => s.client_scan_id));
    counts = pickCounts(res);
    await kv.set(`lastSync:${eventId}`, res.synced_at);
  }
  return { sent: pending.length, conflicts, counts };
}

// ── this device's link ────────────────────────────────────────────

export const savedToken = (eventId) => kv.get(`token:${eventId}`);
export const saveToken = (eventId, token) => kv.set(`token:${eventId}`, token);

/** Drop the link and the cached list. Unsynced scans are kept unless `all`. */
export async function forget(eventId, { all = false } = {}) {
  await kv.del(`token:${eventId}`);
  await kv.del(`manifest:${eventId}`);
  await kv.del(`lastSync:${eventId}`);
  if (all) {
    const pending = await queue.forEvent(eventId);
    await queue.removeMany(pending.map((s) => s.client_scan_id));
    await admitted.clearEvent(eventId);
  }
}
