// components/domain/TicketBundle.jsx
// Ten tickets to one event used to render as ten identical cards, and
// the wallet became unreadable exactly when someone had bought for a
// group. Tickets are grouped by event and tier instead: one card per
// group showing the count, expanding to the individual tickets.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { buildRoute } from '@/constants/routes';
import {
  TicketIcon, ChevronDownIcon, CheckIcon,
} from '@/components/icons/Icons';
import { format } from 'date-fns';
import './domain.css';

/** "Sat 12 Dec, 7:00 PM" */
function fmtDate(value) {
  try { return format(new Date(value), 'EEE d MMM, h:mm a'); } catch { return value || ''; }
}

/** Big day numeral and month for the stub's date block. */
function dayParts(value) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return null;
  return { day: format(d, 'dd'), month: format(d, 'MMM').toUpperCase() };
}

const BANDS = ['music', 'hackathon', 'sports', 'cultural', 'party', 'talk', 'comedy', 'theatre', 'workshop'];

/** Group tickets by event + tier, preserving the incoming order. */
export function groupTickets(tickets) {
  const groups = new Map();
  for (const t of tickets) {
    // Tier is part of the key because a VIP and a general ticket to the
    // same event are not interchangeable, and bundling them would hide
    // which is which.
    const key = `${t.event?.id ?? 'unknown'}::${t.tier?.id ?? 'none'}`;
    if (!groups.has(key)) groups.set(key, { key, event: t.event, tier: t.tier, tickets: [] });
    groups.get(key).tickets.push(t);
  }
  return [...groups.values()];
}

export default function TicketBundle({ group }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const { event, tier, tickets } = group;

  const count = tickets.length;
  const usedCount = tickets.filter(t => t.status === 'used' || t.status === 'scanned').length;
  const allUsed = usedCount === count;
  const cancelledCount = tickets.filter(t => t.status === 'cancelled').length;
  const validCount = tickets.filter(t => t.status === 'issued').length;
  const single = count === 1;

  const openTicket = (id) => navigate(buildRoute.ticketDetail ? buildRoute.ticketDetail(id) : `/me/tickets/${id}`);

  const when = dayParts(event?.start_date);
  const category = String(event?.category ?? '').toLowerCase();

  return (
    <div className={`ticket-bundle ${allUsed ? 'ticket-bundle--used' : ''}`}>
      {/* Stacked-paper edges hint at multiple tickets before it is
          opened, so the count is not the only signal. */}
      {!single && <span className="ticket-bundle__stack ticket-bundle__stack--2" aria-hidden="true" />}
      {!single && <span className="ticket-bundle__stack ticket-bundle__stack--1" aria-hidden="true" />}

      <div className="ticket-bundle__paper stub">
        <button
          className="ticket-bundle__head"
          onClick={() => (single ? openTicket(tickets[0].id) : setOpen(o => !o))}
          aria-expanded={single ? undefined : open}
          aria-label={single ? `Open ticket for ${event?.title}` : `${open ? 'Collapse' : 'Expand'} ${count} tickets for ${event?.title}`}
        >
          <div className="ticket-bundle__top">
            {when && (
              <span className="ticket-bundle__when" aria-hidden="true">
                <span className="ticket-bundle__day">{when.day}</span>
                <span className="ticket-bundle__month">{when.month}</span>
              </span>
            )}

            <div className="ticket-bundle__main">
              {event?.category && (
                <span className={`band ${BANDS.includes(category) ? `band--${category}` : ''} ticket-bundle__band`}>
                  {event.category}
                </span>
              )}
              <div className="ticket-bundle__title-row">
                <h3 className="ticket-bundle__title">{event?.title ?? 'Event'}</h3>
                {!single && (
                  <span className="ticket-bundle__count">
                    <TicketIcon size={13} aria-hidden="true" /> {count}
                  </span>
                )}
              </div>

              <div className="ticket-bundle__meta">
                <span>{fmtDate(event?.start_date)}</span>
                {event?.venue && <span>{event.venue}</span>}
              </div>

              <div className="ticket-bundle__tags">
                <span className="ticket-bundle__tier">{tier?.name ?? 'Ticket'}</span>
                {allUsed
                  ? null
                  : usedCount > 0
                    ? <span className="status-chip status-chip--wait">{usedCount} of {count} used</span>
                    : validCount > 0
                      ? <span className="status-chip status-chip--ok">{single ? 'Valid' : `${validCount} valid`}</span>
                      : <span className="status-chip status-chip--stop">{cancelledCount === count ? 'Cancelled' : 'Not valid'}</span>}
              </div>
            </div>

            {!single && (
              <span
                className={`ticket-bundle__chevron ${open ? 'ticket-bundle__chevron--open' : ''}`}
                aria-hidden="true"
              >
                <ChevronDownIcon size={20} />
              </span>
            )}
          </div>

          <span className="wallet-tear" aria-hidden="true">
            <span className="wallet-tear__notch wallet-tear__notch--left" />
            <span className="wallet-tear__notch wallet-tear__notch--right" />
          </span>

          <div className="ticket-bundle__foot">
            <span className="ticket-bundle__code-wrap">
              <span className="stub-label">{single ? 'Booking code' : 'Tickets'}</span>
              <span className="ticket-bundle__code mono">
                {single ? tickets[0].booking_code : `${count} tickets`}
              </span>
            </span>
            {cancelledCount === count
              ? null
              : event?.qr_revealed_at
                ? <span className="ticket-bundle__codes ticket-bundle__codes--live">Codes live</span>
                : <span className="ticket-bundle__codes">Codes pending</span>}
          </div>

          {/* Used tickets stay in the wallet, stamped, as a record. */}
          {allUsed && (
            <span className="stamp stamp--used ticket-bundle__stamp">
              {single ? 'Used' : 'All used'}
            </span>
          )}
        </button>

        {open && !single && (
          <ul className="ticket-bundle__list">
            {tickets.map((t, i) => {
              const used = t.status === 'used' || t.status === 'scanned';
              const replaced = t.status === 'revoked';
              const cancelled = t.status === 'cancelled';
              return (
                <li key={t.id}>
                  <button
                    className={`ticket-bundle__row ${used ? 'ticket-bundle__row--used' : ''}`}
                    onClick={() => openTicket(t.id)}
                    aria-label={`Open ticket ${t.booking_code}`}
                  >
                    <span className="ticket-bundle__row-index">{String(i + 1).padStart(2, '0')}</span>
                    <span className="ticket-bundle__row-code">{t.booking_code}</span>
                    <span className="ticket-bundle__row-status">
                      {used
                        ? <span className="ticket-bundle__mini-stamp"><CheckIcon size={12} aria-hidden="true" /> Used</span>
                        : replaced
                          ? <span className="ticket-bundle__mini-stamp ticket-bundle__mini-stamp--replaced">Replaced</span>
                          : cancelled
                            ? <span className="ticket-bundle__mini-stamp ticket-bundle__mini-stamp--replaced">Cancelled</span>
                            : 'Valid'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
