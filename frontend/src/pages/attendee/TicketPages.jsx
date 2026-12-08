// pages/attendee/TicketPages.jsx
import { useState, useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { PageShell, TealBand, SectionContainer } from '@/components/layout';
import { QRDisplay } from '@/components/domain';
import TicketGroupPanel from '@/components/domain/TicketGroupPanel';
import TicketBundle, { groupTickets } from '@/components/domain/TicketBundle';
import Button from '@/components/primitives/Button';
import Modal from '@/components/primitives/Modal';
import QueryBoundary from '@/components/primitives/QueryBoundary';
import { useAuth } from '@/lib/auth/AuthContext';
import api, { apiError } from '@/lib/api/client';
import { theftApi, ordersApi, ticketsApi } from '@/lib/api/endpoints';
import { queryKeys } from '@/constants/queryKeys';
import { useWalletLive } from '@/lib/walletLive';
import { useToast } from '@/store/uiStore';
import { TicketIcon, AlertTriangleIcon, ArrowLeftIcon } from '@/components/icons/Icons';
import { format } from 'date-fns';
import '@/pages/pages.css';

const TABS = ['Active', 'Used', 'All'];

const BANDS = ['music', 'hackathon', 'sports', 'cultural', 'party', 'talk', 'comedy', 'theatre', 'workshop'];

// Same words and stamps the wallet stubs use.
const TICKET_STAMPS = {
  used: ['Used', 'stamp--used'], scanned: ['Scanned', ''], revoked: ['Replaced', 'stamp--replaced'],
  cancelled: ['Cancelled', 'stamp--replaced'],
};

const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** One line on what a cancelled ticket got back. */
function refundLine(refund) {
  if (!refund) return null;
  const amount = rupees(refund.amount);
  switch (refund.status) {
    case 'processed': return `${amount} refunded (${refund.percent}%). Banks usually take 5–7 working days to show it.`;
    case 'pending': return `Refund of ${amount} (${refund.percent}%) is on its way to the payment you used.`;
    case 'failed': return `Your refund of ${amount} didn't go through. Our team has been told and will sort it out.`;
    default: return 'No refund was due for this ticket.';
  }
}

/** The stub's big day numeral, or null when there is no usable date. */
function dayNumeral(value) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return null;
  return format(d, 'd');
}

const fetchMyTickets = () => api.get('/users/me/tickets').then(r => r.data);

export default function TicketWalletPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [activeTab, setActiveTab] = useState('Active');

  // The gate changes this data from another device, so nothing local
  // can invalidate it. The live stream says when to refetch; polling is
  // the fallback while it is down.
  const live = useWalletLive(user?.id);
  const ticketsQuery = useQuery({
    queryKey: queryKeys.tickets.wallet(user?.id),
    queryFn: fetchMyTickets,
    enabled: !!user,
    staleTime: 0,
    refetchInterval: live ? false : 15_000,
  });

  // A redirect-based payment (netbanking) can land the user back here
  // with the purchase already captured but never confirmed, because the
  // page that opened Checkout was destroyed mid-flow. Reconcile any
  // order left pending so the ticket appears instead of silently
  // vanishing.
  useEffect(() => {
    const pending = sessionStorage.getItem('festify_pending_order');
    if (!pending || !user) return;
    sessionStorage.removeItem('festify_pending_order');
    ordersApi.sync(pending)
      .then((res) => {
        if (res?.tickets?.length) {
          qc.invalidateQueries({ queryKey: queryKeys.tickets.wallet(user.id) });
          toast.success('Payment confirmed — your ticket is ready.');
        }
      })
      .catch(() => { /* nothing to reconcile; the wallet below is the truth */ });
  }, [user, qc, toast]);

  const all = ticketsQuery.data ?? [];
  const filtered = all.filter(t => {
    if (activeTab === 'Active') return t.status === 'issued';
    if (activeTab === 'Used') return t.status === 'used' || t.status === 'scanned';
    return true;
  });

  return (
    <PageShell>
      <TealBand className="tickets-page">
        <h1 className="tickets-page__title">Tickets</h1>

        <div className="tickets-tabs" role="tablist">
          {TABS.map(tab => (
            <button
              key={tab}
              role="tab"
              aria-selected={activeTab === tab}
              className={`tickets-tab ${activeTab === tab ? 'tickets-tab--active' : ''}`}
              onClick={() => setActiveTab(tab)}
            >
              {tab}
            </button>
          ))}
        </div>

        <QueryBoundary
          query={ticketsQuery}
          isEmpty={() => filtered.length === 0}
          emptyTitle={`No ${activeTab.toLowerCase()} tickets`}
          emptySub="Buy tickets to events and they'll show up here."
          loadingLabel="Loading your tickets"
        >
          {() => (
            <div role="tabpanel">
              <h2 className="tickets-list__count label-tracked tnum">
                {activeTab} · {filtered.length} {filtered.length === 1 ? 'ticket' : 'tickets'}
              </h2>
              <div className="tickets-list">
                {groupTickets(filtered).map(g => <TicketBundle key={g.key} group={g} />)}
              </div>
            </div>
          )}
        </QueryBoundary>

        {!ticketsQuery.isPending && filtered.length === 0 && (
          <div className="tickets-page__browse">
            <Button variant="primary" onClick={() => navigate('/')} leftIcon={<TicketIcon size={18} aria-hidden="true" />}>
              Browse events
            </Button>
          </div>
        )}
      </TealBand>
    </PageShell>
  );
}

export function TicketDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const { user } = useAuth();
  const [showTheftModal, setShowTheftModal] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);

  // The wallet list already carries everything this page shows, so read
  // the ticket out of that cached response rather than adding a
  // per-ticket endpoint round trip.
  // This is the screen held up at the gate: the moment it is scanned it
  // must stop looking valid. The live stream pushes that within ~3 s;
  // tight polling is the fallback while it is down.
  const live = useWalletLive(user?.id);
  const ticketsQuery = useQuery({
    queryKey: queryKeys.tickets.wallet(user?.id),
    queryFn: fetchMyTickets,
    enabled: !!user,
    staleTime: 0,
    refetchInterval: live ? false : 5_000,
  });

  const ticket = (ticketsQuery.data ?? []).find(t => t.id === id);

  // The server decides: who may cancel, and what the policy gives back now.
  const quoteQuery = useQuery({
    queryKey: ['tickets', 'cancel-quote', id],
    queryFn: () => ticketsApi.cancelQuote(id),
    enabled: ticket?.status === 'issued',
    staleTime: 0,
  });
  const quote = quoteQuery.data;

  const cancelMutation = useMutation({
    mutationFn: () => ticketsApi.cancel(id, quote?.amount),
    onSuccess: (res) => {
      setShowCancelModal(false);
      qc.invalidateQueries({ queryKey: queryKeys.tickets.wallet(user?.id) });
      qc.invalidateQueries({ queryKey: ['tickets', 'cancel-quote', id] });
      toast.success(res.refund?.amount > 0
        ? `Ticket cancelled. ${rupees(res.refund.amount)} is on its way back to you.`
        : 'Ticket cancelled.');
    },
    // Stays open: if the refund changed, the new figure shows here to
    // confirm again.
    onError: (e) => {
      qc.invalidateQueries({ queryKey: queryKeys.tickets.wallet(user?.id) });
      quoteQuery.refetch();
      toast.error(apiError(e));
    },
  });

  const openCancel = () => {
    quoteQuery.refetch();  // the refund window may have moved on
    setShowCancelModal(true);
  };

  const theftMutation = useMutation({
    mutationFn: () => theftApi.file(id),
    onSuccess: (report) => {
      setShowTheftModal(false);
      qc.invalidateQueries({ queryKey: queryKeys.tickets.wallet(user?.id) });
      if (report.urgency_note) {
        // The last hour is a warning, not a refusal -- say what it means
        // rather than implying the report failed.
        toast.info(report.urgency_note);
      } else {
        toast.success(`Report filed with ${report.routed_to_label}. Your ticket is frozen until it is reviewed.`);
      }
    },
    onError: (e) => { setShowTheftModal(false); toast.error(apiError(e)); },
  });

  // "Sat 12 Dec, 7:00 PM", with the year only when it is not this one.
  const fmt = (dt) => {
    try {
      const d = new Date(dt);
      return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM, h:mm a' : 'EEE d MMM yyyy, h:mm a');
    } catch { return dt; }
  };

  return (
    <PageShell>
      <div className="ticket-page on-ink">
        <SectionContainer>
          <QueryBoundary
            query={ticketsQuery}
            isEmpty={() => !ticket}
            emptyTitle="Ticket not found"
            emptySub="This ticket isn't in your wallet."
            loadingLabel="Loading ticket"
            minHeight={420}
          >
            {() => {
              const day = dayNumeral(ticket.event?.start_date);
              const category = String(ticket.event?.category ?? '').toLowerCase();
              const stamp = TICKET_STAMPS[ticket.status];
              // Mirrors QRDisplay's own test: the hint only makes sense
              // once a code is actually drawn.
              const qrLive = ticket.qr_revealed !== false && !!ticket.verify_code;

              return (
                <>
                  <button className="ticket-page__back" onClick={() => navigate(-1)}>
                    <ArrowLeftIcon size={22} aria-hidden="true" /> Back
                  </button>

                  <div className="ticket-detail-layout">
                    <div className="ticket-detail__main">
                      <article className="ticket-stub stub">
                        <div className="ticket-stub__top">
                          {ticket.event?.category && (
                            <span className={`band ${BANDS.includes(category) ? `band--${category}` : ''} ticket-stub__band`}>
                              {ticket.event.category}
                            </span>
                          )}
                          <h1 className="ticket-stub__title">{ticket.event?.title ?? 'Ticket'}</h1>

                          <div className="ticket-stub__when">
                            {day && <span className="ticket-stub__day" aria-hidden="true">{day}</span>}
                            <p className="ticket-stub__when-text">
                              <span className="visually-hidden">Event date: </span>
                              <strong>{fmt(ticket.event?.start_date)}</strong>
                              <span className="ticket-stub__venue">
                                <span className="visually-hidden">Venue: </span>
                                {ticket.event?.venue ?? '—'}
                              </span>
                            </p>
                          </div>

                          <dl className="ticket-stub__facts">
                            <div>
                              <dt className="stub-label">Tier</dt>
                              <dd>{ticket.tier?.name || '—'}</dd>
                            </div>
                            <div>
                              <dt className="stub-label">Paid</dt>
                              <dd className="mono tnum">{ticket.price_paid === 0 ? 'Free' : `₹${Number(ticket.price_paid).toLocaleString('en-IN')}`}</dd>
                            </div>
                          </dl>
                        </div>

                        <span className="wallet-tear" aria-hidden="true">
                          <span className="wallet-tear__notch wallet-tear__notch--left" />
                          <span className="wallet-tear__notch wallet-tear__notch--right" />
                        </span>

                        <div className="ticket-stub__foot">
                          <div>
                            <p className="stub-label">Status</p>
                            <span className={`status-chip ${ticket.status === 'issued' ? 'status-chip--ok' : ticket.status === 'used' ? '' : 'status-chip--stop'}`}>
                              {ticket.status === 'issued' ? 'Valid' : `${ticket.status.charAt(0).toUpperCase()}${ticket.status.slice(1).replace(/_/g, ' ')}`}
                            </span>
                          </div>
                          {/* Used tickets keep a stamp, as a record. */}
                          {stamp && <span className={`stamp ${stamp[1]} ticket-stub__stamp`}>{stamp[0]}</span>}
                        </div>
                      </article>

                      {ticket.status === 'issued' && (
                        <div className="ticket-actions">
                          <p className="label-tracked ticket-actions__label">Actions</p>
                          {quote?.can_cancel && (
                            <Button variant="secondary" onClick={openCancel}>
                              Cancel ticket
                            </Button>
                          )}
                          <Button variant="danger" onClick={() => setShowTheftModal(true)}>
                            Report stolen ticket
                          </Button>
                          {quote && !quote.can_cancel && (
                            <p className="ticket-actions__note">{quote.reason}</p>
                          )}
                        </div>
                      )}

                      {ticket.status === 'cancelled' && (
                        <div className={`ticket-refund ${ticket.refund?.status === 'failed' ? 'ticket-refund--bad' : ''}`} role="status">
                          <p className="label-tracked ticket-refund__label">Refund</p>
                          <p>{refundLine(ticket.refund) ?? 'This ticket was cancelled.'}</p>
                        </div>
                      )}
                    </div>

                    {ticket.status !== 'cancelled' && (
                    <div className="ticket-detail__qr">
                      <h2 className="label-tracked ticket-detail__qr-label">Your QR code</h2>
                      <QRDisplay ticket={ticket} />
                      {qrLive && ticket.status === 'issued' && (
                        <p className="ticket-detail__hint">
                          <svg className="ticket-detail__hint-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                            <circle cx="12" cy="12" r="4" />
                            <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
                          </svg>
                          Turn your brightness up and hold the phone flat while staff scan it.
                        </p>
                      )}
                    </div>
                    )}
                  </div>

                  {/* Only meaningful when there is more than one ticket for
                      this event -- the panel hides itself otherwise. */}
                  <div className="ticket-page__group">
                    <TicketGroupPanel
                      event={ticket.event}
                      ticketCount={(ticketsQuery.data ?? []).filter(
                        (t) => t.event?.id === ticket.event?.id && t.status === 'issued'
                      ).length}
                    />
                  </div>

                  <Modal
                    isOpen={showCancelModal}
                    onClose={() => setShowCancelModal(false)}
                    title="Cancel this ticket?"
                    footer={
                      <>
                        <Button variant="ghost" onClick={() => setShowCancelModal(false)}>Keep ticket</Button>
                        <Button
                          variant="danger"
                          onClick={() => cancelMutation.mutate()}
                          isLoading={cancelMutation.isPending}
                          isDisabled={!quote?.can_cancel || quoteQuery.isFetching}
                        >
                          Cancel ticket
                        </Button>
                      </>
                    }
                  >
                    <div className="cancel-modal__body">
                      {quoteQuery.isFetching && !quote ? (
                        <p className="type-body-md">Working out your refund…</p>
                      ) : !quote?.can_cancel ? (
                        <p className="type-body-md">{quote?.reason ?? 'This ticket can no longer be cancelled.'}</p>
                      ) : quote.amount > 0 ? (
                        <>
                          <p className="cancel-modal__amount">
                            You&apos;ll get <strong className="tnum">{rupees(quote.amount)}</strong> back
                            <span className="cancel-modal__pct"> ({quote.percent}% of {rupees(quote.price_paid)})</span>
                          </p>
                          <p className="type-body-md">
                            It goes back to the payment you used. Banks usually take 5–7 working days to show it.
                          </p>
                        </>
                      ) : quote.zero_reason !== 'free' ? (
                        <div className="cancel-modal__warn">
                          <AlertTriangleIcon size={20} aria-hidden="true" />
                          <p className="type-body-md">
                            <strong>You won&apos;t get any money back.</strong>{' '}
                            {quote.zero_reason === 'no_refunds'
                              ? 'This event doesn’t give refunds.'
                              : quote.zero_reason === 'already_refunded'
                                ? 'This order has already been refunded in full.'
                                : 'It’s too close to the event for a refund under its policy.'}
                          </p>
                        </div>
                      ) : (
                        <p className="type-body-md">This is a free ticket, so there&apos;s nothing to refund.</p>
                      )}
                      {quote?.can_cancel && (
                        <p className="cancel-modal__fine">Your seat goes back on sale. This can&apos;t be undone.</p>
                      )}
                    </div>
                  </Modal>

                  <Modal
                    isOpen={showTheftModal}
                    onClose={() => setShowTheftModal(false)}
                    title="Report stolen ticket"
                    footer={
                      <>
                        <Button variant="ghost" onClick={() => setShowTheftModal(false)}>Cancel</Button>
                        <Button variant="danger" onClick={() => theftMutation.mutate()} isLoading={theftMutation.isPending}>
                          File report
                        </Button>
                      </>
                    }
                  >
                    <div className="theft-modal__body">
                      <AlertTriangleIcon size={20} className="theft-modal__icon" aria-hidden="true" />
                      <p className="type-body-md">
                        This opens a support case for this ticket. Only report a ticket you believe has been shared or stolen — repeat reports on the same ticket are tracked.
                      </p>
                    </div>
                  </Modal>
                </>
              );
            }}
          </QueryBoundary>
        </SectionContainer>
      </div>
    </PageShell>
  );
}
