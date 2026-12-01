// ui/index.jsx — the shared building blocks of the redesigned screens.
//
// Every data view built on these gets the same three states for free:
// skeleton while loading, an empty state when there is nothing, and an
// error state with a retry. DataState() is the one place that decides.
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiError } from '@/lib/api/client';
import { AlertTriangleIcon, SearchIcon, XIcon } from '@/components/icons/Icons';
import './ui.css';

const cx = (...parts) => parts.filter(Boolean).join(' ');

export function Container({ children, className, as: Tag = 'div', ...rest }) {
  return <Tag className={cx('fx-container', className)} {...rest}>{children}</Tag>;
}

/** A button, or a link that looks like one when `to` is given. */
export function Btn({ variant, size, block, icon, className, to, href, children, loading, ...rest }) {
  const classes = cx('fx-btn', variant && `fx-btn--${variant}`, size && `fx-btn--${size}`, block && 'fx-btn--block', icon && 'fx-btn--icon', className);
  if (to) return <Link to={to} className={classes} {...rest}>{children}</Link>;
  if (href) return <a href={href} className={classes} {...rest}>{children}</a>;
  return (
    <button type="button" className={classes} aria-busy={loading || undefined} disabled={rest.disabled || loading} {...rest}>
      {loading ? 'Working…' : children}
    </button>
  );
}

export function Chip({ pressed, children, ...rest }) {
  return <button type="button" className="fx-chip" aria-pressed={!!pressed} {...rest}>{children}</button>;
}

export function Badge({ tone, children, className }) {
  return <span className={cx('fx-badge', tone && `fx-badge--${tone}`, className)}>{children}</span>;
}

export function StatTile({ label, value, hint, loading }) {
  return (
    <div className="fx-card fx-stat">
      <span className="fx-stat__label">{label}</span>
      {loading ? <Skel w="60%" h={30} /> : <span className="fx-stat__value">{value}</span>}
      {hint && !loading && <span className="fx-stat__hint">{hint}</span>}
    </div>
  );
}

/** Segmented control. `options` = [{ id, label }]. Works as tabs when `role="tablist"`. */
export function Segmented({ options, value, onChange, label, tabs }) {
  return (
    <div className="fx-seg" role={tabs ? 'tablist' : 'group'} aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role={tabs ? 'tab' : undefined}
          aria-selected={tabs ? value === o.id : undefined}
          aria-pressed={tabs ? undefined : value === o.id}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---- skeletons -------------------------------------------------------
export function Skel({ w = '100%', h = 14, round, style, className }) {
  return <div aria-hidden="true" className={cx('fx-skel', round && 'fx-skel--round', className)} style={{ width: w, height: h, ...style }} />;
}

/** Same footprint as EventCard, so loading -> loaded does not shift the page. */
export function EventCardSkeleton() {
  return (
    <div className="fx-event-skel" aria-hidden="true">
      <Skel className="fx-event-skel__img" h="auto" />
      <div className="fx-event-skel__body">
        <Skel w="75%" h={20} />
        <Skel w="55%" />
        <Skel w="40%" />
        <Skel w="30%" h={22} />
      </div>
    </div>
  );
}

export function EventGridSkeleton({ count = 6 }) {
  return (
    <div className="fx-grid fx-grid--cards" role="status" aria-label="Loading events">
      {Array.from({ length: count }, (_, i) => <EventCardSkeleton key={i} />)}
    </div>
  );
}

export function ListSkeleton({ rows = 4, height = 64 }) {
  return (
    <div className="fx-stack" role="status" aria-label="Loading" style={{ '--fx-gap': '10px' }}>
      {Array.from({ length: rows }, (_, i) => <Skel key={i} h={height} style={{ borderRadius: 12 }} />)}
    </div>
  );
}

// ---- empty & error ---------------------------------------------------
export function EmptyState({ icon, title, children, action }) {
  return (
    <div className="fx-state">
      <div className="fx-state__icon" aria-hidden="true">{icon || <SearchIcon size={24} />}</div>
      <h2 className="fx-state__title">{title}</h2>
      {children && <p className="fx-state__text">{children}</p>}
      {action && <div className="fx-row">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry, title = "Couldn't load this" }) {
  return (
    <div className="fx-state fx-state--error" role="alert">
      <div className="fx-state__icon" aria-hidden="true"><AlertTriangleIcon size={24} /></div>
      <h2 className="fx-state__title">{title}</h2>
      <p className="fx-state__text">{apiError(error)}</p>
      {onRetry && <div className="fx-row"><Btn variant="ghost" onClick={onRetry}>Try again</Btn></div>}
    </div>
  );
}

/**
 * The one decision point for a query's three non-happy states.
 *
 *   <DataState query={q} skeleton={<EventGridSkeleton/>} isEmpty={(d) => !d.length}
 *              empty={<EmptyState title="…"/>}>{(data) => …}</DataState>
 *
 * A stale result stays on screen while a refetch runs (no flash back to a
 * skeleton), and a failed *refetch* keeps the old data and shows nothing
 * alarming; only a first load with no data shows the error state.
 */
export function DataState({ query, skeleton, empty, isEmpty, children, errorTitle }) {
  const hasData = query.data !== undefined;
  if (!hasData && (query.isPending || query.isLoading) && !query.isError) {
    return skeleton ?? <ListSkeleton />;
  }
  if (!hasData && query.isError) {
    return <ErrorState error={query.error} title={errorTitle} onRetry={() => query.refetch()} />;
  }
  if (!hasData) return skeleton ?? null; // disabled query: nothing to show yet
  const nothing = isEmpty ? isEmpty(query.data) : Array.isArray(query.data) && query.data.length === 0;
  return nothing ? (empty ?? <EmptyState title="Nothing here yet" />) : children(query.data);
}

// ---- image -----------------------------------------------------------
/**
 * Lazy, size-stable image.
 *
 * `aspect` reserves the box before the bytes arrive (no layout shift),
 * `priority` marks the one above-the-fold image the browser should fetch
 * first, and when VITE_IMAGE_TRANSFORMS=true a width-based srcset is built
 * for Supabase Storage's render endpoint so phones do not download 1600px
 * covers. Without it the single URL is used, so nothing breaks on a
 * Supabase plan that has transforms disabled.
 */
const TRANSFORMS = import.meta.env.VITE_IMAGE_TRANSFORMS === 'true';
const WIDTHS = [320, 480, 720, 960, 1280];

function transformUrl(src, width) {
  if (!TRANSFORMS || !src?.includes('/storage/v1/object/public/')) return null;
  return `${src.replace('/storage/v1/object/public/', '/storage/v1/render/image/public/')}?width=${width}&quality=75&resize=cover`;
}

/**
 * src / srcSet / sizes for an <img>, for code that renders its own <img>
 * (EventCard) rather than the Img component. Falls back to the plain URL
 * unless VITE_IMAGE_TRANSFORMS=true and the URL is a Supabase Storage one.
 */
export function responsiveImage(src, sizes = '(min-width: 1200px) 280px, (min-width: 560px) 45vw, 92vw') {
  if (!TRANSFORMS || !transformUrl(src, 320)) return { src };
  return {
    src: transformUrl(src, 720),
    srcSet: WIDTHS.map((w) => `${transformUrl(src, w)} ${w}w`).join(', '),
    sizes,
  };
}

export function Img({ src, alt = '', aspect = '16 / 10', sizes = '(min-width: 1200px) 280px, (min-width: 560px) 45vw, 92vw', priority, fallback, className, style }) {
  const [loaded, setLoaded] = useState(false);
  const [broken, setBroken] = useState(false);
  const real = broken && fallback ? fallback : src;
  const srcSet = !broken && TRANSFORMS && transformUrl(real, 320)
    ? WIDTHS.map((w) => `${transformUrl(real, w)} ${w}w`).join(', ')
    : undefined;
  return (
    <div style={{ aspectRatio: aspect, overflow: 'hidden', background: 'var(--color-surface-cool)', ...style }} className={className}>
      <img
        className="fx-img"
        data-loaded={loaded}
        src={transformUrl(real, 720) || real}
        srcSet={srcSet}
        sizes={srcSet ? sizes : undefined}
        alt={alt}
        loading={priority ? 'eager' : 'lazy'}
        decoding="async"
        fetchPriority={priority ? 'high' : 'auto'}
        onLoad={() => setLoaded(true)}
        onError={() => { setBroken(true); setLoaded(true); }}
      />
    </div>
  );
}

// ---- sheet -----------------------------------------------------------
export function Sheet({ open, onClose, title, children }) {
  const ref = useRef(null);
  const titleId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const previous = document.activeElement;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key !== 'Tab' || !ref.current) return;
      const focusable = ref.current.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    const lock = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    ref.current?.querySelector('button, input, select')?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = lock;
      previous?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <>
      <div className="fx-sheet-backdrop" onClick={onClose} />
      <div className="fx-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
        <div className="fx-sheet__grip" aria-hidden="true" />
        <div className="fx-spread" style={{ marginBottom: 12 }}>
          <h2 className="fx-h2" id={titleId}>{title}</h2>
          <Btn variant="quiet" icon onClick={onClose} aria-label="Close"><XIcon size={20} /></Btn>
        </div>
        {children}
      </div>
    </>
  );
}

// ---- hooks -----------------------------------------------------------
export function useDebounced(value, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function useOnline() {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true); const off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  return online;
}

/** Calls `onVisible` once when the element scrolls near the viewport. */
export function useSentinel(onVisible, enabled = true, margin = '400px') {
  const ref = useRef(null);
  const cb = useRef(onVisible);
  cb.current = onVisible;
  useEffect(() => {
    const node = ref.current;
    if (!node || !enabled || typeof IntersectionObserver === 'undefined') return undefined;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && cb.current(), { rootMargin: margin });
    io.observe(node);
    return () => io.disconnect();
  }, [enabled, margin]);
  return ref;
}

export { cx };
