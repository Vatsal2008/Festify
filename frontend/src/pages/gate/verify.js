// verify.js — check a ticket QR with only the PUBLIC key. Pure: no DOM, no
// network, no storage, so it runs identically in the browser and in the
// Node tests that pin it to the Python signer (backend/app/core/qr_signing.py).
//
//   FQ1.<base64url(payload JSON)>.<base64url(Ed25519 signature)>
//
// The signature covers the exact text "FQ1.<payload>", so there is nothing
// to canonicalise and the two implementations cannot drift apart.
import { verifyAsync } from '@noble/ed25519';

export const PREFIX = 'FQ1';
/** A phone's clock is not an atomic clock: tolerate this much skew. */
export const CLOCK_SKEW_SECONDS = 5 * 60;

export function b64urlToBytes(text) {
  const normal = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function looksLikeSignedQr(value) {
  return typeof value === 'string' && value.startsWith(`${PREFIX}.`) && value.split('.').length === 3;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Key id: the first 8 hex chars of SHA-256(public key), same as the server. */
export async function keyIdOf(publicKeyBytes) {
  return (await sha256Hex(publicKeyBytes)).slice(0, 8);
}

/**
 * @returns {Promise<{ok: true, ticket: object} | {ok: false, reason: string}>}
 * reasons: malformed | unknown_key | bad_signature | not_yet_valid | expired
 */
export async function verifyQr(token, publicKeyB64, { nowSeconds = Date.now() / 1000, checkWindow = true } = {}) {
  if (!looksLikeSignedQr(token)) return { ok: false, reason: 'malformed' };
  const [prefix, payloadB64, signatureB64] = token.split('.');

  let payload;
  let signature;
  try {
    signature = b64urlToBytes(signatureB64);
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(payloadB64)));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!payload || typeof payload !== 'object' || payload.v !== 1) return { ok: false, reason: 'malformed' };

  const publicKey = b64urlToBytes(publicKeyB64);
  if (payload.k !== (await keyIdOf(publicKey))) return { ok: false, reason: 'unknown_key' };

  let valid = false;
  try {
    valid = await verifyAsync(signature, new TextEncoder().encode(`${prefix}.${payloadB64}`), publicKey);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'bad_signature' };

  if (typeof payload.t !== 'string' || typeof payload.e !== 'string') return { ok: false, reason: 'malformed' };
  const ticket = {
    ticketId: payload.t,
    eventId: payload.e,
    tier: payload.r || '',
    validDays: Number(payload.d) || 1,
    notBefore: Number(payload.nb),
    notAfter: Number(payload.na),
  };
  if (checkWindow) {
    if (nowSeconds + CLOCK_SKEW_SECONDS < ticket.notBefore) return { ok: false, reason: 'not_yet_valid', ticket };
    if (nowSeconds - CLOCK_SKEW_SECONDS > ticket.notAfter) return { ok: false, reason: 'expired', ticket };
  }
  return { ok: true, ticket };
}
