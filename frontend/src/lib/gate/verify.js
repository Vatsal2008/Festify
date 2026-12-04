// lib/gate/verify.js — checking a ticket code against the cached manifest,
// with no network.
//
// Signed codes (F1.<payload>.<sig>) are verified with Ed25519 in WebCrypto
// against the public keys in the manifest, mirroring
// backend/app/core/qr_signing.py. Plain legacy codes are looked up by their
// 128-bit SHA-256 prefix, which is all the manifest carries for them.
//
// Every verdict is provisional: the server re-checks each scan at sync and
// its answer is the record.
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function fromB64url(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function toB64url(bytes) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function legacyHash(code) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(code.trim())));
  return toB64url(digest.slice(0, 16));
}

const keyCache = new Map();
function importKey(publicKey) {
  if (!keyCache.has(publicKey)) {
    keyCache.set(publicKey, crypto.subtle.importKey('raw', fromB64url(publicKey), { name: 'Ed25519' }, false, ['verify']));
  }
  return keyCache.get(publicKey);
}

const REASONS = {
  malformed: 'Not a Festify ticket code.',
  unknown_key: 'Signed with a key this gate does not know. Refresh the gate list.',
  bad_signature: 'The code has been altered.',
  not_yet_valid: 'This ticket is not valid yet.',
  expired: "This ticket's validity window has passed.",
  other_event: 'This ticket is for a different event.',
};

/**
 * Identify a code. Resolves to one of:
 *   { kind: 'ticket', ticketId, tierId, validDays }
 *   { kind: 'invalid', reason, queue }      (queue: worth reporting to the server)
 *   { kind: 'unknown', reason }             (only the server can tell)
 */
export async function identify(code, manifest, at = Date.now() / 1000) {
  const text = (code || '').trim();
  if (!text) return { kind: 'invalid', reason: REASONS.malformed, queue: false };

  if (text.startsWith('F1.')) {
    const parts = text.split('.');
    let data;
    try {
      if (parts.length !== 3) throw new Error('parts');
      data = JSON.parse(decoder.decode(fromB64url(parts[1])));
      if (!data.k || !data.t) throw new Error('fields');
    } catch {
      return { kind: 'invalid', reason: REASONS.malformed, queue: false };
    }
    const key = (manifest.keys || []).find((k) => k.kid === data.k);
    if (!key) return { kind: 'unknown', reason: REASONS.unknown_key };

    let ok;
    try {
      ok = await crypto.subtle.verify(
        { name: 'Ed25519' },
        await importKey(key.public_key),
        fromB64url(parts[2]),
        encoder.encode(`F1.${parts[1]}`),
      );
    } catch {
      // This browser has no Ed25519. Never admit what we could not check.
      return { kind: 'unknown', reason: "This device can't check signed codes offline." };
    }
    if (!ok) return { kind: 'invalid', reason: REASONS.bad_signature, queue: true };
    if (data.e !== manifest.event.id) return { kind: 'invalid', reason: REASONS.other_event, queue: true };
    if (at < data.nb) return { kind: 'invalid', reason: REASONS.not_yet_valid, queue: true };
    if (at > data.na) return { kind: 'invalid', reason: REASONS.expired, queue: true };
    return { kind: 'ticket', ticketId: data.t, tierId: data.r || null, validDays: Number(data.d) || 1 };
  }

  const hit = manifest.legacy?.[await legacyHash(text)];
  if (!hit) {
    // A ticket bought after this list was downloaded looks exactly like
    // a made-up code. Only the server can tell them apart.
    return { kind: 'unknown', reason: "Not on this device's ticket list." };
  }
  const [ticketId, tierId] = hit;
  return { kind: 'ticket', ticketId, tierId, validDays: manifest.tiers?.[tierId]?.valid_days || 1 };
}
