// decide.js — what the scanner shows for a scanned code. Pure.
//
// This is the device's verdict, made with no network. It is a courtesy to
// the person at the door; the server re-verifies every scan when it syncs
// and its answer is the record (a duplicate the device could not see, a
// ticket revoked since the list was downloaded, a forged code).
import { verifyQr } from './verify.js'; // explicit extension: the Node test runner needs it, Vite does not mind

export const OUTCOME = {
  ADMIT: 'admit',
  DUPLICATE: 'duplicate',
  DENY: 'deny',
  WARN: 'warn',
};

/** Day n of a multi-day ticket, from the calendar date, clamped to the ticket. */
export function dayNumber(eventStartIso, now, validDays) {
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(new Date(eventStartIso))) / 86_400_000) + 1;
  return Math.min(Math.max(days, 1), Math.max(validDays || 1, 1));
}

/**
 * @param {string} payload       the scanned text
 * @param {object} ctx           { publicKey, eventId, eventStart, tickets: Map, blocked: Set,
 *                                 scannedKey: (ticketId, day) => {at, gate}|undefined, now: Date }
 * @returns {Promise<{outcome, title, detail, ticket?, scan?}>}
 */
export async function decideScan(payload, ctx) {
  const now = ctx.now ?? new Date();
  const result = await verifyQr(payload, ctx.publicKey, { nowSeconds: now.getTime() / 1000 });

  if (!result.ok) {
    const copy = {
      malformed: ['Not a Festify ticket', 'This code is not a ticket QR.'],
      unknown_key: ['Not recognised', 'This ticket was not issued by this system. Check with a supervisor.'],
      bad_signature: ['Forged ticket', 'The signature does not match. Do not admit — alert a supervisor.'],
      not_yet_valid: ['Too early', 'This ticket is not valid yet.'],
      expired: ['Ticket expired', 'This ticket is no longer valid.'],
    }[result.reason];
    return { outcome: OUTCOME.DENY, title: copy[0], detail: copy[1], reason: result.reason };
  }

  const { ticket } = result;
  if (ticket.eventId !== ctx.eventId) {
    return { outcome: OUTCOME.DENY, title: 'Wrong event', detail: 'This ticket is for a different event.', reason: 'wrong_event', ticket };
  }

  const listed = ctx.tickets.get(ticket.ticketId);
  if (ctx.blocked.has(ticket.ticketId) || (listed && ['revoked', 'cancelled', 'theft_reported'].includes(listed.status))) {
    return { outcome: OUTCOME.DENY, title: 'Ticket blocked', detail: 'Reported stolen, cancelled or replaced. Ask for the current ticket.', reason: 'blocked', ticket };
  }

  const day = dayNumber(ctx.eventStart, now, ticket.validDays);
  const earlier = ctx.scannedKey(ticket.ticketId, day);
  if (earlier) {
    const at = new Date(earlier.at);
    const time = Number.isNaN(at.getTime()) ? 'earlier' : at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return {
      outcome: OUTCOME.DUPLICATE,
      title: 'Already scanned',
      detail: `Admitted at ${time}${earlier.gate ? ` · ${earlier.gate}` : ''}.`,
      reason: 'duplicate', ticket, listed, day,
    };
  }

  // Signed by us, right event, in its window, not blocked, not yet used.
  // If it is missing from the downloaded list it was bought (or replaced)
  // after this device synced -- still genuine, so admit and say so.
  return {
    outcome: listed ? OUTCOME.ADMIT : OUTCOME.WARN,
    title: listed ? 'Admit' : 'Admit — not on the list yet',
    detail: listed ? '' : 'Bought after this device last synced. The signature is valid.',
    ticket, listed, day,
  };
}
