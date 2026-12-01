// Run with: npm test   (Node's built-in runner; no extra dependencies)
//
// The first group is the one that matters most: TOKEN below was produced by
// the PYTHON signer (backend/app/core/qr_signing.py) with a fixed key, and
// this checks the JAVASCRIPT verifier the scanner ships accepts it. If the
// two ever disagree about the format, every ticket would be rejected at the
// gate -- this is the test that says so before an event does.
//
// The signing key behind TOKEN is a throwaway: the 32 bytes 0, 1, 2 ... 31.
// It exists only to make this fixture reproducible and signs nothing real.
// To regenerate the fixture, from backend/ (the key is built in the command,
// so no key literal is stored in this repository):
//   python -c "
//   import base64, os
//   os.environ['QR_SIGNING_PRIVATE_KEY'] = base64.urlsafe_b64encode(bytes(range(32))).decode()
//   from app.core import qr_signing as q
//   print(q.sign_ticket(ticket_id='11111111-1111-1111-1111-111111111111',
//     event_id='22222222-2222-2222-2222-222222222222', tier_name='General',
//     valid_days=2, not_before=946684800, not_after=4102444800)); print(q.public_key_b64())"
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyQr, looksLikeSignedQr, keyIdOf, b64urlToBytes } from './verify.js';
import { decideScan, dayNumber, OUTCOME } from './decide.js';

const TOKEN = 'FQ1.eyJ2IjoxLCJ0IjoiMTExMTExMTEtMTExMS0xMTExLTExMTEtMTExMTExMTExMTExIiwiZSI6IjIyMjIyMjIyLTIyMjItMjIyMi0yMjIyLTIyMjIyMjIyMjIyMiIsInIiOiJHZW5lcmFsIiwiZCI6MiwibmIiOjk0NjY4NDgwMCwibmEiOjQxMDI0NDQ4MDAsImsiOiI1NjQ3NWFhNyJ9.xzGd0J16wqqGkD3JQ3S0ClewtX44aUbnNID6PBkEXO4JjsvYgr17XtwjlCy-0gTT5f8X9WtV6YlpirXAMJkhDw';
const PUBKEY = 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg';
const TICKET = '11111111-1111-1111-1111-111111111111';
const EVENT = '22222222-2222-2222-2222-222222222222';

const NOW = Date.UTC(2026, 5, 1, 12, 0, 0) / 1000;

// ---------------------------------------------------------------- interop
test('a QR signed by the Python backend verifies in the JS scanner', async () => {
  const r = await verifyQr(TOKEN, PUBKEY, { nowSeconds: NOW });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ticket.ticketId, TICKET);
  assert.equal(r.ticket.eventId, EVENT);
  assert.equal(r.ticket.tier, 'General');
  assert.equal(r.ticket.validDays, 2);
});

test('the JS key id matches the one the Python side embeds', async () => {
  assert.equal(await keyIdOf(b64urlToBytes(PUBKEY)), '56475aa7');
});

test('the format check accepts a signed QR and rejects a legacy verify_code', () => {
  assert.equal(looksLikeSignedQr(TOKEN), true);
  assert.equal(looksLikeSignedQr('a1b2c3d4'.repeat(4)), false);
  assert.equal(looksLikeSignedQr(''), false);
  assert.equal(looksLikeSignedQr(null), false);
});

test('any change to the payload breaks the signature', async () => {
  const [prefix, payload, sig] = TOKEN.split('.');
  const json = JSON.parse(Buffer.from(payload, 'base64url').toString());
  json.e = '33333333-3333-3333-3333-333333333333';
  const forged = `${prefix}.${Buffer.from(JSON.stringify(json)).toString('base64url')}.${sig}`;
  const r = await verifyQr(forged, PUBKEY, { nowSeconds: NOW });
  assert.deepEqual([r.ok, r.reason], [false, 'bad_signature']);
});

test('a flipped signature byte is rejected', async () => {
  const [prefix, payload, sig] = TOKEN.split('.');
  const bytes = Buffer.from(sig, 'base64url');
  bytes[0] ^= 0xff;
  const r = await verifyQr(`${prefix}.${payload}.${bytes.toString('base64url')}`, PUBKEY, { nowSeconds: NOW });
  assert.deepEqual([r.ok, r.reason], [false, 'bad_signature']);
});

test('a different public key is reported as an unknown key', async () => {
  const other = Buffer.alloc(32, 7).toString('base64url');
  const r = await verifyQr(TOKEN, other, { nowSeconds: NOW });
  assert.deepEqual([r.ok, r.reason], [false, 'unknown_key']);
});

test('garbage is malformed, never a crash', async () => {
  for (const junk of ['', 'hello', 'FQ1.x', 'FQ1.!!!.???', 'FQ2.a.b', 'FQ1.e30.AAAA']) {
    const r = await verifyQr(junk, PUBKEY, { nowSeconds: NOW });
    assert.equal(r.ok, false, junk);
  }
});

test('the validity window is enforced, with clock-skew tolerance', async () => {
  const early = await verifyQr(TOKEN, PUBKEY, { nowSeconds: 946684800 - 3600 });
  assert.deepEqual([early.ok, early.reason], [false, 'not_yet_valid']);
  const late = await verifyQr(TOKEN, PUBKEY, { nowSeconds: 4102444800 + 3600 });
  assert.deepEqual([late.ok, late.reason], [false, 'expired']);
  const edge = await verifyQr(TOKEN, PUBKEY, { nowSeconds: 946684800 - 60 });
  assert.equal(edge.ok, true, 'a phone clock a minute fast must not reject a valid ticket');
});

// ---------------------------------------------------------------- decisions
const base = (over = {}) => ({
  publicKey: PUBKEY,
  eventId: EVENT,
  eventStart: '2026-06-01T10:00:00',
  tickets: new Map([[TICKET, { id: TICKET, status: 'issued', name: 'Aarav S.', tier: 'General' }]]),
  blocked: new Set(),
  scannedKey: () => undefined,
  now: new Date('2026-06-01T12:00:00'),
  ...over,
});

test('a valid, unused, listed ticket is admitted', async () => {
  const d = await decideScan(TOKEN, base());
  assert.equal(d.outcome, OUTCOME.ADMIT);
  assert.equal(d.listed.name, 'Aarav S.');
  assert.equal(d.day, 1);
});

test('a valid signature missing from the list is admitted with a warning, not refused', async () => {
  const d = await decideScan(TOKEN, base({ tickets: new Map() }));
  assert.equal(d.outcome, OUTCOME.WARN);
});

test('a ticket already scanned today is a duplicate and says when and where', async () => {
  const d = await decideScan(TOKEN, base({ scannedKey: (t, day) => (t === TICKET && day === 1 ? { at: '2026-06-01T10:30:00', gate: 'North' } : undefined) }));
  assert.equal(d.outcome, OUTCOME.DUPLICATE);
  assert.match(d.detail, /North/);
});

test('day 2 of a two-day ticket is a fresh admission', async () => {
  const d = await decideScan(TOKEN, base({
    now: new Date('2026-06-02T11:00:00'),
    scannedKey: (t, day) => (day === 1 ? { at: '2026-06-01T10:30:00', gate: 'North' } : undefined),
  }));
  assert.equal(d.outcome, OUTCOME.ADMIT);
  assert.equal(d.day, 2);
});

test('revoked, cancelled and reported tickets are refused, from the list or the blocked set', async () => {
  for (const status of ['revoked', 'cancelled', 'theft_reported']) {
    const d = await decideScan(TOKEN, base({ tickets: new Map([[TICKET, { id: TICKET, status }]]) }));
    assert.deepEqual([d.outcome, d.reason], [OUTCOME.DENY, 'blocked'], status);
  }
  const d = await decideScan(TOKEN, base({ blocked: new Set([TICKET]) }));
  assert.equal(d.reason, 'blocked');
});

test('a ticket for another event is refused', async () => {
  const d = await decideScan(TOKEN, base({ eventId: '99999999-9999-9999-9999-999999999999' }));
  assert.deepEqual([d.outcome, d.reason], [OUTCOME.DENY, 'wrong_event']);
});

test('a forged QR is refused with a clear reason', async () => {
  const [prefix, payload, sig] = TOKEN.split('.');
  const d = await decideScan(`${prefix}.${payload}.${sig.slice(0, -4)}AAAA`, base());
  assert.deepEqual([d.outcome, d.reason], [OUTCOME.DENY, 'bad_signature']);
});

test('a legacy bare code is not a signed QR', async () => {
  const d = await decideScan('0123456789abcdef0123456789abcdef', base());
  assert.deepEqual([d.outcome, d.reason], [OUTCOME.DENY, 'malformed']);
});

// ---------------------------------------------------------------- day maths
test('dayNumber counts calendar days from the event start and clamps to the ticket', () => {
  const start = '2026-06-01T09:00:00';
  assert.equal(dayNumber(start, new Date('2026-06-01T23:59:00'), 3), 1);
  assert.equal(dayNumber(start, new Date('2026-06-02T00:01:00'), 3), 2);
  assert.equal(dayNumber(start, new Date('2026-06-09T12:00:00'), 3), 3, 'never beyond the last valid day');
  assert.equal(dayNumber(start, new Date('2026-05-30T12:00:00'), 3), 1, 'never before day 1');
  assert.equal(dayNumber(start, new Date('2026-06-01T12:00:00'), undefined), 1);
});
