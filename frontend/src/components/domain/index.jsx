// components/domain/index.jsx — All domain components with SVG icons & image overlays
import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthContext';
import { useToast } from '@/store/uiStore';
import { apiError } from '@/lib/api/client';
import { eventsApi, orgsApi } from '@/lib/api/endpoints';
import { Avatar, StarRating } from '@/components/primitives/Primitives';
import Card from '@/components/primitives/Card';
import Button from '@/components/primitives/Button';
import { buildRoute } from '@/constants/routes';
import { queryKeys } from '@/constants/queryKeys';
import { CARD_SIZES, responsiveImage } from '@/lib/images';
import { EVENT_STATE_LABELS, LEVEL_COLORS, LEVEL_LABELS } from '@/constants/eventStates';
import {
  HeartIcon, GraduationCapIcon, TicketIcon, CheckIcon, XIcon, AlertTriangleIcon,
  BellIcon, SparklesIcon, CodeIcon, TheaterIcon, MusicIcon, TrophyIcon, MicIcon,
  ZapIcon, FlameIcon, LockIcon,
} from '@/components/icons/Icons';
import { format } from 'date-fns';
import './domain.css';

// ── Helpers ──────────────────────────────────────────────────────
/** ₹ with Indian grouping: ₹1,00,000. */
function inr(n) {
  return `₹${Number(n).toLocaleString('en-IN')}`;
}
function formatPrice(tiers) {
  if (!tiers || !tiers.length) return 'Free';
  const prices = tiers.map(t => t.price).filter(p => p !== null);
  if (!prices.length) return 'Free';
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  if (min === 0 && max === 0) return 'Free';
  if (min === max) return inr(min);
  if (min === 0) return `Free – ${inr(max)}`;
  return `${inr(min)} – ${inr(max)}`;
}
function toDate(dt) {
  const d = new Date(dt);
  return dt && !Number.isNaN(d.getTime()) ? d : null;
}
/** "Mon 7 Dec, 4:14 PM" */
function formatDate(dt) {
  const d = toDate(dt);
  return d ? format(d, 'EEE d MMM, h:mm a') : dt;
}
/** "Sat 12 Dec", with the year only when it is not this one. */
function formatDateShort(dt) {
  const d = toDate(dt);
  if (!d) return dt;
  return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM' : 'EEE d MMM yyyy');
}
/** The poster date: a big day numeral and a two-line DOW/month stack. */
function posterDate(start, end) {
  const s = toDate(start);
  if (!s) return null;
  const e = toDate(end);
  const multi = e && format(e, 'yyyy-MM-dd') !== format(s, 'yyyy-MM-dd');
  return {
    day: format(s, 'dd'),
    top: `${format(s, 'EEE').toUpperCase()}${multi ? '–' : ''}`,
    bottom: (multi ? format(e, 'EEE') : format(s, 'MMM')).toUpperCase(),
  };
}
function timeAgo(dt) {
  const diff = Date.now() - new Date(dt).getTime();
  const h = Math.floor(diff / 3600000);
  if (h < 1) return 'Just now';
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// One wristband per category; the class only sets --band / --band-ink.
const BANDS = ['music', 'hackathon', 'sports', 'cultural', 'party', 'talk', 'comedy', 'theatre', 'workshop'];
function bandClass(category) {
  const key = String(category ?? '').toLowerCase();
  return BANDS.includes(key) ? `band--${key}` : '';
}

// Six sparks around the flame for the hype burst.
const SPARKS = [0, 60, 120, 180, 240, 300].map((deg) => {
  const r = (deg * Math.PI) / 180;
  return { deg, dx: `${Math.round(Math.sin(r) * 22)}px`, dy: `${Math.round(-Math.cos(r) * 22)}px` };
});

// One resolver for an event's cover image. The card fell back to this
// stock photo inline while the hero used ev.cover_image directly, so an
// event with no uploaded cover showed a photo on its card and a blank
// dark rectangle on its own page.
export const COVER_FALLBACK =
  'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1600&q=85';

export function coverFor(event) {
  return event?.cover_image || COVER_FALLBACK;
}

export function CategoryIcon({ category, size = 16, className = '' }) {
  switch (category) {
    case 'Hackathon': return <CodeIcon size={size} className={className} />;
    case 'Cultural':  return <TheaterIcon size={size} className={className} />;
    case 'Music':     return <MusicIcon size={size} className={className} />;
    case 'Sports':    return <TrophyIcon size={size} className={className} />;
    case 'Talk':      return <MicIcon size={size} className={className} />;
    default:          return <SparklesIcon size={size} className={className} />;
  }
}

// ── EventStateChip ───────────────────────────────────────────────
// Lime only for an event that is happening right now; every other
// state is a status chip that always carries its word.
const STATE_TONE = {
  live: 'ok', early_access: 'ok', on_sale: 'ok',
  pending: 'wait', postponed: 'wait',
  cancelled: 'stop',
};
export function EventStateChip({ state }) {
  const label = EVENT_STATE_LABELS[state] || state;
  if (state === 'ongoing') {
    return (
      <span className="live-chip event-state-chip">
        <span className="live-chip__dot fx-pulse" aria-hidden="true" />
        {label}
      </span>
    );
  }
  const tone = STATE_TONE[state];
  return (
    <span className={`status-chip event-state-chip ${tone ? `status-chip--${tone}` : ''}`}>
      {label}
    </span>
  );
}

// ── EventGridSkeleton ────────────────────────────────────────────
/** Placeholder cards in the grid's own shape, so nothing jumps on load. */
export function EventGridSkeleton({ count = 6, label = 'Loading events' }) {
  return (
    <div className="events-grid" aria-busy="true" aria-label={label} role="status">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="event-card-skeleton" aria-hidden="true">
          <div className="event-card-skeleton__image" />
          <div className="event-card-skeleton__line event-card-skeleton__line--title" />
          <div className="event-card-skeleton__line" />
          <div className="event-card-skeleton__line event-card-skeleton__line--short" />
        </div>
      ))}
    </div>
  );
}

// ── EventCard ────────────────────────────────────────────────────
export function EventCard({ event, variant = 'grid', showHypeButton = true, showWishlistButton = true }) {
  const [isHyped, setIsHyped] = useState(event.is_hyped);
  const [hypeCount, setHyped] = useState(event.hype_count);
  const [isWishlisted, setWishlisted] = useState(event.is_wishlisted);
  const [animating, setAnimating] = useState(false);
  const { isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();

  const cardVariant = variant === 'featured' ? 'teal' : 'default';
  // A poster: the organiser's photo under a scrim when there is one, and
  // the wristband colour, giant date and stacked title when there is not.
  const hasCover = !!event.cover_image && variant !== 'list';
  const when = posterDate(event.start_date, event.end_date);
  const cardClass = [
    'event-card',
    bandClass(event.category),
    variant === 'list' ? 'event-card--list' : hasCover ? 'event-card--photo' : 'event-card--plain',
    variant === 'featured' ? 'event-card--featured' : '',
  ].filter(Boolean).join(' ');

  // The event prop is replaced whenever a list refetches, so local state
  // has to follow it -- otherwise a card keeps showing the optimistic
  // value from before the refresh and drifts from the server.
  useEffect(() => { setWishlisted(event.is_wishlisted); }, [event.is_wishlisted]);
  useEffect(() => { setIsHyped(event.is_hyped); setHyped(event.hype_count); }, [event.is_hyped, event.hype_count]);

  // Both of these used to update local state and nothing else, so the
  // heart filled in, a toast claimed success, and the server never heard
  // about it -- the wishlist page stayed empty and a refresh undid it.
  const hypeMutation = useMutation({
    mutationFn: () => eventsApi.toggleHype(event.id),
    onError: () => {
      setIsHyped(event.is_hyped);
      setHyped(event.hype_count);
      toast.error('Could not update hype. Try again.');
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['events'] }),
  });

  const wishlistMutation = useMutation({
    mutationFn: () => eventsApi.toggleWishlist(event.id),
    onError: () => {
      setWishlisted(event.is_wishlisted);
      toast.error('Could not update your wishlist. Try again.');
    },
    onSuccess: (data) => {
      // The server is the authority on the resulting state; trust its
      // answer over the optimistic guess.
      if (typeof data?.wishlisted === 'boolean') setWishlisted(data.wishlisted);
      qc.invalidateQueries({ queryKey: ['user'] });
      qc.invalidateQueries({ queryKey: ['events'] });
    },
  });

  // Hovering or focusing a card fetches its detail page's code and data,
  // so the click lands on a page that is already there.
  const prefetch = () => {
    import('@/pages/discovery/EventDetailPage').catch(() => {});
    qc.prefetchQuery({
      queryKey: queryKeys.events.detail(event.id),
      queryFn: () => eventsApi.get(event.id),
      staleTime: 60_000,
    });
  };

  const handleHype = (e) => {
    e.stopPropagation();
    if (!isAuthenticated) { navigate('/login'); return; }
    setAnimating(true);
    setIsHyped(h => !h);
    setHyped(c => (isHyped ? c - 1 : c + 1));
    setTimeout(() => setAnimating(false), 420); // lets the 420ms hype burst finish
    hypeMutation.mutate();
  };

  const handleWishlist = (e) => {
    e.stopPropagation();
    if (!isAuthenticated) { navigate('/login'); return; }
    const next = !isWishlisted;
    setWishlisted(next);
    toast[next ? 'success' : 'info'](next ? 'Added to wishlist' : 'Removed from wishlist');
    wishlistMutation.mutate();
  };

  const dateBlock = when && (
    <p className="event-card__date">
      <span className="event-card__day" aria-hidden="true">{when.day}</span>
      <span className="event-card__dow" aria-hidden="true">{when.top}<br />{when.bottom}</span>
      <span className="visually-hidden">{formatDateShort(event.start_date)}</span>
    </p>
  );

  return (
    <Card variant={cardVariant} padding="sm" onClick={() => navigate(buildRoute.eventDetail(event.id))} ariaLabel={`View ${event.title}`} className={cardClass} onMouseEnter={prefetch} onFocus={prefetch}>
      {/* Photo; the ink scrim rides behind the words (see .event-card--photo .event-card__body) */}
      {hasCover && (
        <div className="event-card__image-wrap">
          <img
            {...responsiveImage(coverFor(event), CARD_SIZES)}
            alt={event.title}
            className="event-card__image"
            loading="lazy"
            decoding="async"
            width={800}
            height={1000}
            onError={(e) => {
              // srcset would win over a new src, so drop it first.
              e.currentTarget.removeAttribute('srcset');
              e.currentTarget.src = COVER_FALLBACK;
            }}
          />
        </div>
      )}

      {/* List rows lead with the date on the wristband colour */}
      {variant === 'list' && (
        <div className="event-card__date-block">{dateBlock}</div>
      )}

      <div className="event-card__chips">
        <EventStateChip state={event.state} />
      </div>

      {/* Body */}
      <div className="event-card__body">
        <div className="event-card__date-row">
          {variant !== 'list' && dateBlock}
          <span className="band event-card__band">{event.category}</span>
        </div>
        <h3 className="event-card__title">{event.title}</h3>
        <div className="event-card__meta">
          <span className="event-card__meta-item">{event.venue}</span>
          <span className="event-card__meta-item">{event.organizer?.name ?? 'Organizer'}</span>
        </div>

        <div className="event-card__footer" onClick={e => e.stopPropagation()}>
          <p className="event-card__price">{formatPrice(event.tiers)}</p>
          <div className="event-card__actions">
            {showHypeButton && (
              <button
                className={`hype-btn ${isHyped ? 'hype-btn--hyped' : ''}`}
                onClick={handleHype}
                aria-pressed={isHyped}
                aria-label={`${isHyped ? 'Remove hype' : 'Hype'} — ${hypeCount} hypes`}
              >
                <span className="hype-btn__icon">
                  <FlameIcon size={16} filled={isHyped} />
                  {animating && isHyped && SPARKS.map((s) => (
                    <span
                      key={s.deg}
                      className="hype-btn__spark fx-spark"
                      style={{ '--dx': s.dx, '--dy': s.dy }}
                      aria-hidden="true"
                    />
                  ))}
                </span>
                <span className={`hype-btn__count tnum ${animating ? 'fx-pop' : ''}`}>
                  {hypeCount.toLocaleString('en-IN')}
                </span>
              </button>
            )}
            {showWishlistButton && (
              <button
                className={`wishlist-btn ${isWishlisted ? 'wishlist-btn--active' : ''}`}
                onClick={handleWishlist}
                aria-pressed={isWishlisted}
                aria-label={isWishlisted ? 'Remove from wishlist' : 'Add to wishlist'}
              >
                <HeartIcon size={18} filled={isWishlisted} />
              </button>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}

// ── TicketTierCard ────────────────────────────────────────────────
export function TicketTierCard({ tier, isSelected, onSelect }) {
  const soldPct = tier.quantity > 0 ? (tier.sold_count / tier.quantity) * 100 : 0;
  const isSoldOut = tier.sold_count >= tier.quantity;
  const isLocked = tier.type === 'college_only';
  const filledClass = soldPct >= 90 ? 'tier-card__capacity-fill--danger' : soldPct >= 70 ? 'tier-card__capacity-fill--warning' : '';
  const priceLabel = tier.price === 0 ? 'Free' : inr(tier.price);

  return (
    <Card
      variant={isSelected ? 'sage' : 'default'}
      isSelected={isSelected}
      onClick={isSoldOut ? undefined : () => onSelect(tier)}
      className={`tier-card ${isSoldOut ? 'tier-card--sold-out' : ''} ${isLocked ? 'tier-card--locked' : ''}`}
      ariaLabel={`${tier.name} — ${inr(tier.price)}`}
    >
      <div className="tier-card__header">
        <div className="tier-card__main">
          <p className="tier-card__name">
            {isLocked && <LockIcon size={16} aria-hidden="true" />}
            {tier.name}
          </p>
          {tier.college_only && (
            <p className="tier-card__college">
              <GraduationCapIcon size={14} aria-hidden="true" /> College students only
            </p>
          )}
          {isSoldOut
            ? <p className="tier-card__sold label-tracked">Sold out</p>
            : (
              <p className="tier-card__left">
                <span className="tnum">{(tier.quantity - tier.sold_count).toLocaleString('en-IN')} left</span>
                {soldPct >= 70 && (
                  <span className="tier-card__scarce">
                    {soldPct >= 90 ? 'Almost sold out!' : 'Filling fast'}
                  </span>
                )}
              </p>
            )}
        </div>
        <p className="tier-card__price">{priceLabel}</p>
      </div>

      {!isSoldOut && (
        <div className="tier-card__capacity-bar" aria-hidden="true">
          <div className={`tier-card__capacity-fill ${filledClass}`} style={{ width: `${soldPct}%` }} />
        </div>
      )}
    </Card>
  );
}

// ── TicketCard (wallet) ───────────────────────────────────────────
// A ticket stub: paper on the ink ground, a tear line with notches, the
// booking code always visible below it.
const TICKET_STAMPS = { used: ['Used', 'stamp--used'], scanned: ['Scanned', ''], revoked: ['Replaced', 'stamp--replaced'] };

export function TicketCard({ ticket }) {
  const navigate = useNavigate();
  const when = posterDate(ticket.event?.start_date);
  const stamp = TICKET_STAMPS[ticket.status];
  const ok = ticket.status === 'valid' || ticket.status === 'issued';

  return (
    <Card padding="md" onClick={() => navigate(buildRoute.ticketDetail(ticket.id))} ariaLabel={`Ticket for ${ticket.event?.title ?? 'event'}`} className="ticket-card stub">
      <div className="ticket-card__top">
        <div className="ticket-card__when" aria-hidden="true">
          {when ? (
            <>
              <span className="ticket-card__day">{when.day}</span>
              <span className="ticket-card__month">{when.bottom}</span>
            </>
          ) : (
            <CategoryIcon category={ticket.event?.category} size={28} />
          )}
        </div>
        <div className="ticket-card__info">
          {ticket.event?.category && (
            <span className={`band ${bandClass(ticket.event.category)} ticket-card__band`}>{ticket.event.category}</span>
          )}
          <h3 className="ticket-card__event-name">{ticket.event?.title ?? 'Event'}</h3>
          <p className="ticket-card__meta">{formatDate(ticket.event?.start_date)}</p>
          <p className="ticket-card__meta ticket-card__meta--strong">
            {ticket.tier?.name ?? 'Ticket'} · <span className="mono">{(ticket.tier?.price ?? 0) === 0 ? 'Free' : inr(ticket.tier.price)}</span>
          </p>
        </div>
      </div>

      <div className="wallet-tear" aria-hidden="true">
        <span className="wallet-tear__notch wallet-tear__notch--left" />
        <span className="wallet-tear__notch wallet-tear__notch--right" />
      </div>

      <div className="ticket-card__bottom">
        <span className="ticket-card__code-wrap">
          <span className="stub-label">Booking code</span>
          <span className="ticket-card__code mono">{ticket.booking_code}</span>
        </span>
        {stamp ? (
          <span className={`stamp ticket-card__stamp ${stamp[1]}`}>{stamp[0]}</span>
        ) : (
          <span className={`status-chip ${ok ? 'status-chip--ok' : 'status-chip--stop'} ticket-card__status`}>
            {ok ? <CheckIcon size={12} aria-hidden="true" /> : <XIcon size={12} aria-hidden="true" />}
            {ticket.status.replace('_', ' ')}
          </span>
        )}
      </div>
      <span className="stub__perf" aria-hidden="true" />
    </Card>
  );
}

// ── QRDisplay ─────────────────────────────────────────────────────
export function QRDisplay({ ticket }) {
  const canvasRef = useRef(null);
  const [error, setError] = useState(null);

  // This drew a deterministic pattern from the booking code before --
  // it looked like a QR code and no scanner on earth could read it. It
  // now encodes the real verify_code, which is what /tickets/scan
  // matches against.
  const payload = ticket.verify_code;
  const revealed = ticket.qr_revealed !== false && !!payload;

  useEffect(() => {
    if (!canvasRef.current || !revealed) return;
    let cancelled = false;
    import('qrcode')
      .then(({ default: QRCode }) => {
        if (cancelled || !canvasRef.current) return;
        return QRCode.toCanvas(canvasRef.current, payload, {
          width: 220,
          margin: 1,
          errorCorrectionLevel: 'M',
          color: { dark: '#16101F', light: '#ffffff' },
        });
      })
      .catch(() => { if (!cancelled) setError('Could not render the code'); });
    return () => { cancelled = true; };
  }, [payload, revealed]);

  const code = (
    <div className="qr-display__foot">
      <span className="stub-label">Booking code</span>
      <p className="qr-display__code">{ticket.booking_code}</p>
    </div>
  );

  // Sealed: the organiser has not opened the gate, so no code is drawn.
  if (!revealed) {
    return (
      <div className="qr-display">
        <div className="qr-display__frame qr-display__frame--locked">
          <div className="qr-locked">
            <span className="qr-locked__icon" aria-hidden="true"><LockIcon size={30} /></span>
            <p className="qr-locked__title">Sealed till the gate opens</p>
            <p className="qr-locked__body">
              The organizer releases QR codes shortly before doors open.
            </p>
          </div>
        </div>
        {code}
      </div>
    );
  }

  return (
    <div className="qr-display">
      <div className="qr-display__frame">
        <canvas
          ref={canvasRef}
          width={220}
          height={220}
          aria-label={`QR code for ${ticket.event?.title ?? 'this'} ticket`}
          className="qr-display__canvas fx-sharpen"
        />
        {/* The seal lifts off once, as the code arrives. */}
        <span className="qr-display__seal fx-unseal" aria-hidden="true"><LockIcon size={36} /></span>
        {error && <p className="qr-display__error">{error}</p>}
        {ticket.status === 'used' && (
          <div className="qr-display__used-overlay">
            <span className="stamp stamp--used">Used</span>
            <span className="visually-hidden">Ticket used</span>
          </div>
        )}
      </div>
      <p className="qr-display__warning">
        <AlertTriangleIcon size={16} aria-hidden="true" /> Show this screen at the gate
      </p>
      {code}
    </div>
  );
}

// ── LevelBadge ────────────────────────────────────────────────────
export function LevelBadge({ level, size = 'md', showLabel = true }) {
  const color = LEVEL_COLORS[level] || 'var(--color-ink)';
  const label = LEVEL_LABELS[level] || level;

  // The level colour lives on the dot; the word takes the text colour of
  // its ground, since bronze, silver and gold fail as text on paper.
  return (
    <span className={`level-badge level-badge--${size}`}>
      <span className="level-badge__dot" style={{ backgroundColor: color }} aria-hidden="true" />
      {showLabel && (
        <span className="level-badge__label">{label}</span>
      )}
    </span>
  );
}

// ── PrimeBadge ────────────────────────────────────────────────────
export function PrimeBadge() {
  return (
    <span className="prime-badge">
      <ZapIcon size={12} filled aria-hidden="true" /> Prime
    </span>
  );
}

export function PrimePassBadge() {
  return (
    <span className="prime-badge">
      <SparklesIcon size={12} aria-hidden="true" /> Prime Pass
    </span>
  );
}

// ── ReviewCard ────────────────────────────────────────────────────
export function ReviewCard({ review }) {
  // The API returned raw rows with only user_id for a while, and reading
  // review.user.name off that took down the whole event page. A review
  // whose author cannot be resolved is still worth showing -- the rating
  // and comment are the point -- so this degrades instead of throwing.
  const author = review.user ?? {};
  const authorName = author.name || 'Festify user';

  return (
    <Card padding="md" className="review-card">
      <div className="review-card__header">
        <Avatar name={authorName} src={author.avatar_url} size="sm" />
        <div className="review-card__user">
          <p className="review-card__user-name">
            {authorName}
            {review.is_prime_review && (
              <span className="review-card__prime-tag">
                <ZapIcon size={10} filled aria-hidden="true" /> Prime
              </span>
            )}
          </p>
          <p className="review-card__date">{formatDateShort(review.created_at)}</p>
        </div>
        <StarRating value={review.rating} size={16} />
      </div>
      {review.comment && <p className="review-card__text">{review.comment}</p>}
    </Card>
  );
}

// ── ReviewForm ────────────────────────────────────────────────────
export function ReviewForm({ eventId, onSubmit }) {
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const toast = useToast();

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!rating) { toast.error('Please select a star rating'); return; }
    onSubmit?.({ rating, comment, event_id: eventId });
    toast.success('Review submitted!');
    setRating(0);
    setComment('');
  };

  return (
    <Card padding="md" className="review-form">
      <form onSubmit={handleSubmit}>
        <p className="review-form__title">Write a review</p>
        <div className="review-form__stars">
          <StarRating value={rating} interactive onChange={setRating} size={28} />
        </div>
        <textarea
          value={comment}
          onChange={e => setComment(e.target.value)}
          placeholder="Share your experience (optional)"
          rows={4}
          className="textarea-field review-form__field"
        />
        <Button type="submit" variant="primary">Submit Review</Button>
      </form>
    </Card>
  );
}

// ── OrganizerCard ─────────────────────────────────────────────────
export function OrganizerCard({ org, onFollow }) {
  const toast = useToast();
  const { isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();

  // Follow state comes from the server. It was local useState seeded to
  // false, so the button always read "Follow" no matter who you already
  // followed, and clicking it flipped a label and raised a toast while
  // telling the server nothing at all.
  const [following, setFollowing] = useState(!!org.is_following);
  useEffect(() => { setFollowing(!!org.is_following); }, [org.is_following]);

  const followMutation = useMutation({
    mutationFn: () => orgsApi.toggleFollow(org.id),
    onMutate: () => {
      const prev = following;
      setFollowing(!prev);
      return { prev };
    },
    onError: (e, _v, ctx) => {
      setFollowing(ctx?.prev ?? false);
      toast.error(apiError(e));
    },
    onSuccess: (data) => {
      if (typeof data?.following === 'boolean') setFollowing(data.following);
      qc.invalidateQueries({ queryKey: ['org-groups', org.id] });
      qc.invalidateQueries({ queryKey: ['user'] });
      onFollow?.(data?.following);
    },
  });

  const handleFollow = () => {
    if (!isAuthenticated) { navigate('/login'); return; }
    followMutation.mutate();
  };

  const TIER_LABELS = { new: 'New', verified: 'Verified', trusted: 'Trusted' };
  const tier = TIER_LABELS[org.trust_tier];

  return (
    <Card variant="sage" padding="md" className="org-card">
      <div className="org-card__header">
        <Avatar name={org.name} src={org.avatar} size="md" className="org-card__avatar" />
        <div className="org-card__info">
          <h3 className="org-card__name">{org.name}</h3>
          {/* The rank read org.score_rank, which the API does not return
              and never has, so every organizer showed "#undefined
              Organizer". The tier is the part that is real. */}
          <p className="org-card__rank">
            <CheckIcon size={14} aria-hidden="true" /> Organizer{tier ? ` · ${tier}` : ''}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleFollow}
          isLoading={followMutation.isPending}
          aria-pressed={following}
          className={`org-card__follow ${following ? 'org-card__follow--on' : ''}`}
        >
          {following ? 'Following' : 'Follow'}
        </Button>
      </div>
      {org.description && (
        <p className="org-card__desc">{org.description}</p>
      )}
      <div className="org-card__stats tnum">
        <span>
          {(org.successful_events_count ?? 0).toLocaleString('en-IN')} events
        </span>
        <span>
          {(org.followers ?? 0).toLocaleString('en-IN')} followers
        </span>
      </div>
    </Card>
  );
}

// ── EarlyAccessBanner ─────────────────────────────────────────────
export function EarlyAccessBanner({ event }) {
  const isPrimeWindow = event.state === 'early_access';
  const isGeneralOpen = event.state === 'on_sale';
  if (!isPrimeWindow && !isGeneralOpen) return null;

  return (
    <div className="teal-band teal-band--compact">
      <div className="section-container">
        <div className="early-access-banner">
          <div className="early-access-banner__left">
            <p className="early-access-banner__label">
              {isPrimeWindow
                ? <><ZapIcon size={16} filled aria-hidden="true" /> Prime Early Access Open</>
                : <><TicketIcon size={16} aria-hidden="true" /> General Sale Open</>}
            </p>
            <p className="early-access-banner__desc">
              {isPrimeWindow
                ? 'Tickets available to Prime members first. General sale opens after Prime window.'
                : 'Tickets available to everyone. Grab yours now!'}
            </p>
          </div>
          <span className={`early-access-banner__chip ${isPrimeWindow ? 'early-access-banner__chip--prime' : ''}`}>
            {event.state === 'early_access' ? 'Prime Window' : 'On Sale Now'}
          </span>
        </div>
      </div>
    </div>
  );
}

// ── NotificationItem ──────────────────────────────────────────────
export function NotificationItem({ notification, onClick }) {
  const renderIcon = (type) => {
    switch (type) {
      case 'purchase_confirmation': return <TicketIcon size={20} />;
      case 'early_access':          return <ZapIcon size={20} filled />;
      case 'wishlist_alert':        return <HeartIcon size={20} filled />;
      case 'org_push':              return <SparklesIcon size={20} />;
      case 'event_cancelled':       return <XIcon size={20} />;
      default:                      return <BellIcon size={20} />;
    }
  };

  return (
    <div
      className={`notif-item ${!notification.read_at ? 'notif-item--unread' : ''}`}
      onClick={() => onClick?.(notification)}
      role="button"
      tabIndex={0}
      onKeyDown={e => (e.key === 'Enter') && onClick?.(notification)}
      aria-label={notification.title}
    >
      <span className="notif-item__icon" aria-hidden="true">
        {renderIcon(notification.type)}
      </span>
      <div className="notif-item__content">
        <p className="notif-item__title">{notification.title}</p>
        <p className="notif-item__message">{notification.message}</p>
      </div>
      <span className="notif-item__time">{timeAgo(notification.sent_at)}</span>
    </div>
  );
}
