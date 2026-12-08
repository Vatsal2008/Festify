// pages/discovery/EventDetailPage.jsx
import { useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { PageShell, TealBand } from '@/components/layout';
import { EventStateChip, TicketTierCard, OrganizerCard, ReviewCard, ReviewForm, EarlyAccessBanner, coverFor } from '@/components/domain';
import MediaGallery from '@/components/domain/MediaGallery';
import Button from '@/components/primitives/Button';
import Modal from '@/components/primitives/Modal';
import { StarRating, Spinner } from '@/components/primitives/Primitives';
import QueryBoundary from '@/components/primitives/QueryBoundary';
import { eventsApi, orgsApi, ordersApi, waitlistApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { queryKeys } from '@/constants/queryKeys';
import { openCheckout } from '@/lib/payments/razorpay';
import { useAuth } from '@/lib/auth/AuthContext';
import { useToast } from '@/store/uiStore';
import { ZapIcon, HeartIcon, StarIcon } from '@/components/icons/Icons';
import { format } from 'date-fns';
import { policyOf, describeTiers, ORGANIZER_CANCEL_NOTE } from '@/lib/refundPolicy';
import '@/pages/pages.css';

// ── Display helpers (display only; nothing here is sent anywhere) ──
/** ₹ with Indian grouping: ₹1,00,000. */
const inr = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

const BANDS = ['music', 'hackathon', 'sports', 'cultural', 'party', 'talk', 'comedy', 'theatre', 'workshop'];
const bandClass = (category) => {
  const key = String(category ?? '').toLowerCase();
  return BANDS.includes(key) ? `band--${key}` : '';
};

const validDate = (dt) => {
  const d = new Date(dt);
  return dt && !Number.isNaN(d.getTime()) ? d : null;
};

/** The cover date: a giant day numeral and a DOW/month stack. */
function coverDate(start, end) {
  const s = validDate(start);
  if (!s) return null;
  const e = validDate(end);
  const multi = e && format(e, 'yyyy-MM-dd') !== format(s, 'yyyy-MM-dd');
  return {
    day: format(s, 'dd'),
    top: `${format(s, 'EEE').toUpperCase()}${multi ? '–' : ''}`,
    bottom: (multi ? format(e, 'EEE') : format(s, 'MMM')).toUpperCase(),
  };
}

/** The lowest tier price, as the poster reads it: "from ₹499". */
function priceFrom(tiers) {
  const prices = (tiers ?? []).map((t) => t.price).filter((p) => p != null);
  if (!prices.length) return null;
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  if (max === 0) return 'Free';
  if (min === max) return inr(min);
  if (min === 0) return `Free – ${inr(max)}`;
  return `from ${inr(min)}`;
}

export default function EventDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { isAuthenticated, user } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();

  const [selectedTier, setSelectedTier] = useState(null);
  const [quantity, setQuantity] = useState(1);
  const [showPurchaseModal, setShowPurchaseModal] = useState(false);
  const [successOrder, setSuccessOrder] = useState(null);
  const [isPaying, setIsPaying] = useState(false);

  const eventQuery = useQuery({
    queryKey: queryKeys.events.detail(id),
    queryFn: () => eventsApi.get(id),
  });
  const event = eventQuery.data;

  const reviewsQuery = useQuery({
    queryKey: queryKeys.events.reviews(id),
    queryFn: () => eventsApi.reviews(id),
    enabled: !!event,
  });

  const mediaQuery = useQuery({
    queryKey: ['events', id, 'media'],
    queryFn: () => eventsApi.media(id),
    enabled: !!event,
  });

  // The organizer embedded in the event payload is a thin summary --
  // no follower count, and an event count read from a column only the
  // scoring flow bumps, so it sits at 0 for most organizers. The card
  // shows real numbers, so it needs the organizer's own record.
  const orgId = event?.organizer?.id;
  const orgQuery = useQuery({
    queryKey: ['org-groups', orgId],
    queryFn: () => orgsApi.get(orgId),
    enabled: !!orgId,
  });
  const organizer = orgQuery.data
    ? { ...event.organizer, ...orgQuery.data }
    : event?.organizer;

  // Only the two placements a visitor is meant to browse. The endpoint
  // returns every placement, so passing it straight through would put
  // the ticket background and the listing cover in the strip alongside
  // the photos -- functional art, not gallery content.
  const galleryMedia = (mediaQuery.data?.media ?? []).filter(
    (m) => m.placement === 'gallery' || m.placement === 'hero_video'
  );

  const invalidateEvent = () => {
    qc.invalidateQueries({ queryKey: queryKeys.events.detail(id) });
    qc.invalidateQueries({ queryKey: ['events'] });
  };

  const hypeMutation = useMutation({
    mutationFn: () => eventsApi.toggleHype(id),
    onSuccess: invalidateEvent,
    onError: (e) => toast.error(apiError(e)),
  });

  const wishlistMutation = useMutation({
    mutationFn: () => eventsApi.toggleWishlist(id),
    onSuccess: (data) => {
      invalidateEvent();
      toast[data.wishlisted ? 'success' : 'info'](
        data.wishlisted ? 'Added to wishlist' : 'Removed from wishlist'
      );
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const reviewMutation = useMutation({
    mutationFn: (body) => eventsApi.createReview(id, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.events.reviews(id) });
      invalidateEvent();
      toast.success('Review posted.');
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const waitlistMutation = useMutation({
    mutationFn: (tierId) => waitlistApi.join(tierId, quantity),
    onSuccess: () => toast.success("You're on the waitlist. We'll notify you if a ticket frees up."),
    onError: (e) => toast.error(apiError(e)),
  });

  const requireAuth = () => {
    if (!isAuthenticated) {
      sessionStorage.setItem('festify_return_url', window.location.pathname);
      navigate('/login');
      return false;
    }
    return true;
  };

  /** Create the order, open Razorpay, then confirm it. */
  const handleConfirmPurchase = async () => {
    if (!selectedTier) return;
    setIsPaying(true);
    let createdOrderId = null;
    try {
      const created = await ordersApi.create({
        ticket_tier_id: selectedTier.id,
        quantity,
      });
      createdOrderId = created.order.id;
      // Survives a redirect: netbanking sends the browser to the bank and
      // back, losing all in-page state, so the order id has to outlive it.
      sessionStorage.setItem('festify_pending_order', createdOrderId);

      if (created.amount === 0) {
        toast.info('Free event — confirming your ticket.');
      }

      const signed = await openCheckout({
        order: created,
        user,
        eventTitle: event.title,
      });

      const confirmed = await ordersApi.verifyPayment(createdOrderId, signed);
      sessionStorage.removeItem('festify_pending_order');
      setShowPurchaseModal(false);
      setSuccessOrder(confirmed);
      invalidateEvent();
    } catch (err) {
      // The in-page callback may never fire even though the payment went
      // through, so ask the server to check with Razorpay before treating
      // this as a failure.
      if (createdOrderId) {
        try {
          const synced = await ordersApi.sync(createdOrderId);
          sessionStorage.removeItem('festify_pending_order');
          setShowPurchaseModal(false);
          setSuccessOrder(synced);
          invalidateEvent();
          return;
        } catch {
          // Genuinely not paid — fall through to the original error.
        }
      }
      toast.error(apiError(err, err.message));
    } finally {
      setIsPaying(false);
    }
  };

  /** "Sat 12 Dec, 7:00 PM", with the year only when it is not this one. */
  const formatWhen = (dt) => {
    const d = validDate(dt);
    if (!d) return dt;
    return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM, h:mm a' : 'EEE d MMM yyyy, h:mm a');
  };
  /** "Sat 12 Dec" */
  const formatDay = (dt) => { const d = validDate(dt); return d ? format(d, 'EEE d MMM') : dt; };

  const totalPrice = selectedTier ? selectedTier.price * quantity : 0;
  const maxTickets = (event?.capacity ?? 0) > 200 ? 10 : 5;
  const reviews = reviewsQuery.data ?? [];
  const isSoldOut = event?.state === 'sold_out';

  // The two buy actions, shared by the ticket box and the phone buy bar.
  const joinWaitlist = (ev) => {
    if (!requireAuth()) return;
    const tier = selectedTier || ev.tiers[0];
    if (tier) waitlistMutation.mutate(tier.id);
  };
  const startPurchase = () => {
    if (!requireAuth()) return;
    if (!selectedTier) { toast.warning('Pick a ticket tier first.'); return; }
    setShowPurchaseModal(true);
  };
  const totalLabel = totalPrice === 0 ? 'Free' : inr(totalPrice);

  return (
    <PageShell>
      <div className="discovery-page event-page on-ink">
        <QueryBoundary
          query={eventQuery}
          isEmpty={() => false}
          loadingLabel="Loading event"
          minHeight={520}
        >
          {(ev) => {
            const when = coverDate(ev.start_date, ev.end_date);
            const fromPrice = priceFrom(ev.tiers);
            const hasCover = !!ev.cover_image;
            return (
              <>
                {/* ── Cover: the organiser's photo, or the wristband colour ── */}
                <div
                  className={`event-hero__cover ${hasCover ? 'event-hero__cover--photo' : 'event-hero__cover--plain'} ${bandClass(ev.category)}`}
                  style={hasCover ? { backgroundImage: `url(${coverFor(ev)})` } : undefined}
                >
                  <div className="event-hero__date-row">
                    {when && (
                      <>
                        <span className="event-hero__day" aria-hidden="true">{when.day}</span>
                        <span className="event-hero__dow" aria-hidden="true">{when.top}<br />{when.bottom}</span>
                      </>
                    )}
                    <span className={`band ${bandClass(ev.category)}`}>{ev.category}</span>
                  </div>
                </div>

                {/* ── Above the fold: title, when, where, price, Get tickets ── */}
                <TealBand className="event-hero">
                  <div className="event-hero__head">
                    <h1 className={`event-hero__title ${(ev.title ?? '').length > 40 ? 'event-hero__title--long' : ''}`}>{ev.title}</h1>
                    <p className="event-hero__when">{formatWhen(ev.start_date)}</p>
                    <p className="event-hero__where">{ev.venue}</p>
                    <div className="event-hero__meta">
                      {ev.organizer && <span>by {ev.organizer?.name ?? 'Organizer'}</span>}
                      {ev.organizer?.trust_tier === 'trusted' && (
                        <span className="status-chip event-hero__trusted">
                          <StarIcon size={12} filled aria-hidden="true" /> Trusted organizer
                        </span>
                      )}
                      {ev.capacity != null && (
                        <span className="tnum">{(ev.capacity ?? 0).toLocaleString('en-IN')} capacity</span>
                      )}
                    </div>
                    <div className="event-hero__price-row">
                      {fromPrice && <span className="event-hero__price">{fromPrice}</span>}
                      <EventStateChip state={ev.state} />
                    </div>
                    <a href="#tickets" className="btn btn--primary btn--lg btn--full event-hero__cta">
                      {isSoldOut ? 'Join waitlist' : 'Get tickets'}
                    </a>
                  </div>
                </TealBand>

                <EarlyAccessBanner event={ev} />

                <TealBand className="event-body">
                  <div className="event-detail-layout">
                    <section aria-labelledby="about-heading" className="event-detail__about">
                      <h2 id="about-heading" className="event-section-title">About this event</h2>
                      <div className="event-detail__desc">
                        {ev.description || 'No description provided.'}
                      </div>
                    </section>

                    {/* Media sits beside the description on wide screens and
                        under the tickets on phones. Deliberately unlabelled --
                        "Gallery" over obvious photographs names something
                        nobody needed named. */}
                    <div className="event-detail__media">
                      <MediaGallery media={galleryMedia} />
                    </div>

                    <section aria-labelledby="reviews-heading" className="event-detail__reviews">
                      <div className="event-reviews__summary">
                        <h2 id="reviews-heading" className="event-section-title">Reviews</h2>
                        {ev.avg_rating ? (
                          <div className="event-reviews__score">
                            <span className="event-reviews__avg tnum">{ev.avg_rating}</span>
                            <StarRating value={ev.avg_rating} size={18} />
                            <span className="event-reviews__count tnum">({ev.review_count})</span>
                          </div>
                        ) : null}
                      </div>
                      <div className="event-reviews__list">
                        {reviews.length === 0 && (
                          <p className="event-detail__quiet">
                            No reviews yet. Only people who bought a ticket can review this event.
                          </p>
                        )}
                        {reviews.map(r => <ReviewCard key={r.id} review={r} />)}
                      </div>
                      {isAuthenticated && (
                        <ReviewForm eventId={ev.id} onSubmit={(body) => reviewMutation.mutate(body)} />
                      )}
                    </section>

                    <aside id="tickets" aria-labelledby="tickets-heading" className="event-detail__tickets">
                      <div className="ticket-box">
                        <h2 id="tickets-heading" className="event-section-title">
                          {isSoldOut ? 'Sold out' : 'Select tickets'}
                        </h2>
                        <div className="tiers-panel">
                          {ev.tiers.length === 0 && (
                            <p className="event-detail__quiet">
                              Tickets for this event aren&apos;t on sale yet.
                            </p>
                          )}
                          {ev.tiers.map(tier => (
                            <TicketTierCard
                              key={tier.id}
                              tier={tier}
                              isSelected={selectedTier?.id === tier.id}
                              onSelect={setSelectedTier}
                            />
                          ))}
                        </div>

                        {selectedTier && (
                          <div className="ticket-slip on-paper">
                            <div className="ticket-slip__row">
                              <span>Quantity</span>
                              <div className="qty-stepper">
                                <button type="button" className="qty-stepper__btn" onClick={() => setQuantity(q => Math.max(1, q - 1))} aria-label="Decrease quantity">−</button>
                                <span className="qty-stepper__value">{quantity}</span>
                                <button type="button" className="qty-stepper__btn qty-stepper__btn--more" onClick={() => setQuantity(q => Math.min(maxTickets, q + 1))} aria-label="Increase quantity">+</button>
                              </div>
                            </div>
                            <div className="ticket-slip__row ticket-slip__total">
                              <strong>Total</strong>
                              <strong>{totalLabel}</strong>
                            </div>
                          </div>
                        )}

                        {isSoldOut ? (
                          <Button
                            variant="secondary"
                            size="lg"
                            fullWidth
                            isLoading={waitlistMutation.isPending}
                            onClick={() => joinWaitlist(ev)}
                          >
                            Join waitlist
                          </Button>
                        ) : (
                          <Button
                            variant="primary"
                            size="lg"
                            fullWidth
                            isDisabled={!ev.tiers.length}
                            onClick={startPurchase}
                          >
                            {isAuthenticated ? 'Buy tickets' : 'Sign in to buy'}
                          </Button>
                        )}
                      </div>

                      {/* The terms buyers buy under, next to the buy button. */}
                      <section className="event-refund" aria-labelledby="refund-heading">
                        <h2 id="refund-heading" className="event-refund__title">Refund policy</h2>
                        <ul role="list">
                          {describeTiers(policyOf(ev).tiers).map(line => <li key={line}>{line}</li>)}
                          <li>{ORGANIZER_CANCEL_NOTE}</li>
                        </ul>
                      </section>

                      {ev.organizer && (
                        <div className="event-detail__organizer">
                          <h2 className="event-section-title">Organizer</h2>
                          <OrganizerCard org={organizer ?? ev.organizer} />
                        </div>
                      )}
                    </aside>
                  </div>
                </TealBand>

                {/* ── Phone buy bar: the price and the next step, always in reach ── */}
                <div className="event-buybar">
                  <div className="event-buybar__info">
                    <span className="event-buybar__price">{selectedTier ? totalLabel : fromPrice}</span>
                    <span className="event-buybar__sub">
                      {selectedTier ? `${quantity} × ${selectedTier.name}` : formatDay(ev.start_date)}
                    </span>
                  </div>
                  {isSoldOut ? (
                    <Button variant="secondary" isLoading={waitlistMutation.isPending} onClick={() => joinWaitlist(ev)}>
                      Join waitlist
                    </Button>
                  ) : selectedTier ? (
                    <Button variant="primary" onClick={startPurchase}>
                      {isAuthenticated ? 'Buy tickets' : 'Sign in to buy'}
                    </Button>
                  ) : (
                    <a href="#tickets" className="btn btn--primary">Get tickets</a>
                  )}
                </div>

                {/* ── Purchase confirmation ── */}
                <Modal
                  isOpen={showPurchaseModal}
                  onClose={() => !isPaying && setShowPurchaseModal(false)}
                  title="Confirm purchase"
                  tone="ink"
                  footer={
                    <>
                      <Button variant="ghost" onClick={() => setShowPurchaseModal(false)} isDisabled={isPaying}>Cancel</Button>
                      <Button variant="primary" onClick={handleConfirmPurchase} isLoading={isPaying}>
                        {totalPrice === 0 ? 'Get ticket' : `Pay ${inr(totalPrice)}`}
                      </Button>
                    </>
                  }
                >
                  <div className="purchase-summary">
                    {/* The order as a paper receipt: event, tier, quantity, total */}
                    <div className="ticket-slip receipt on-paper">
                      <p className="receipt__head mono">Festify · Your order</p>
                      <p className="receipt__title">{ev.title}</p>
                      <p className="receipt__where">
                        {formatWhen(ev.start_date)}
                        {ev.venue && <><br />{ev.venue}</>}
                      </p>
                      <dl className="receipt__lines">
                        <div className="ticket-slip__row">
                          <dt>Tier</dt>
                          <dd>{selectedTier?.name}</dd>
                        </div>
                        <div className="ticket-slip__row">
                          <dt>Quantity</dt>
                          <dd className="mono tnum">{quantity}</dd>
                        </div>
                      </dl>
                      <div className="ticket-slip__row ticket-slip__total">
                        <strong className="label-tracked">Total</strong>
                        <strong>{totalLabel}</strong>
                      </div>
                    </div>
                    <p className="purchase-summary__note">
                      Payment is by UPI. You&apos;ll be redirected to a secure Razorpay window.
                    </p>
                    {isPaying && (
                      <div className="purchase-summary__paying">
                        <Spinner size="sm" /> <span>Opening payment…</span>
                      </div>
                    )}
                  </div>
                </Modal>

                {/* ── Success ── */}
                <Modal
                  isOpen={!!successOrder}
                  onClose={() => setSuccessOrder(null)}
                  title="You're in."
                  tone="ink"
                  footer={
                    <Button variant="primary" onClick={() => { setSuccessOrder(null); navigate('/me/tickets'); }}>
                      View my tickets
                    </Button>
                  }
                >
                  <div className="booking-success">
                    <p className="booking-success__text">
                      Your {successOrder?.tickets?.length === 1 ? 'ticket' : 'tickets'} for <strong>{ev.title}</strong> {successOrder?.tickets?.length === 1 ? 'is' : 'are'} confirmed. The QR code is ready in your ticket wallet.
                    </p>
                    {/* The ticket landing in the wallet: the one arrive moment */}
                    <div className="stub booking-stub on-paper fx-arrive">
                      <span className={`band ${bandClass(ev.category)}`}>{ev.category}</span>
                      <span className="booking-stub__title">{ev.title}</span>
                      <span className="booking-stub__when">{formatWhen(ev.start_date)}</span>
                      {successOrder?.tickets?.[0]?.booking_code && (
                        <span className="booking-stub__code">
                          <span className="stub-label">Booking code</span>
                          <span className="mono">{successOrder.tickets[0].booking_code}</span>
                        </span>
                      )}
                      <span className="stub__perf" aria-hidden="true" />
                    </div>
                  </div>
                </Modal>
              </>
            );
          }}
        </QueryBoundary>
      </div>
    </PageShell>
  );
}
