// pages/discovery/SearchPage.jsx — search with filters, a page at a time.
//
// The URL holds every filter, so a search can be shared, bookmarked and
// survives a reload. Results come in keyset pages ("Load more"), not one
// request for everything. On phones the filters open in a bottom sheet;
// from 768px they sit inline above the results.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { PageShell, TealBand } from '@/components/layout';
import { EventCard, EventGridSkeleton } from '@/components/domain';
import { Tag, Modal } from '@/components/primitives';
import Button from '@/components/primitives/Button';
import { eventsApi, platformApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { XIcon } from '@/components/icons/Icons';
import { format } from 'date-fns';
import '@/pages/pages.css';
import './search.css';

const CATEGORIES = [
  'All', 'Hackathon', 'Cultural', 'Music', 'Sports',
  'Talk', 'Workshop', 'Party', 'Comedy', 'Theatre',
];

const SORT_OPTIONS = [
  { id: 'trending', label: 'Trending' },
  { id: 'date', label: 'Soonest' },
  { id: 'price-asc', label: 'Price: low to high' },
  { id: 'price-desc', label: 'Price: high to low' },
];

const PRICE_OPTIONS = [
  { value: '', label: 'Any price' },
  { value: '0', label: 'Free' },
  { value: '100', label: 'Up to ₹100' },
  { value: '250', label: 'Up to ₹250' },
  { value: '500', label: 'Up to ₹500' },
  { value: '1000', label: 'Up to ₹1,000' },
];

const DEFAULTS = { category: 'All', sort: 'trending' };
const PAGE_SIZE = 24;
// The price filter runs after paging on the server, so a page can come
// back empty with more behind it. Follow a few before showing "none".
const MAX_EMPTY_FOLLOW = 5;

function readFilters(params) {
  return {
    q: params.get('q') || '',
    category: params.get('category') || DEFAULTS.category,
    sort: params.get('sort') || DEFAULTS.sort,
    college: params.get('college') || '',
    from: params.get('from') || '',
    to: params.get('to') || '',
    price: params.get('price') ?? '',
  };
}

// Dates are picked as local calendar days; the API wants instants.
const dayStart = (d) => new Date(`${d}T00:00:00`).toISOString();
const dayEnd = (d) => new Date(`${d}T23:59:59.999`).toISOString();
/** "Sat 12 Dec", for the applied-filter chips. Display only. */
const dayLabel = (d) => { try { return format(new Date(`${d}T00:00:00`), 'EEE d MMM'); } catch { return d; } };

function FilterFields({ filters, update, colleges, idPrefix }) {
  return (
    <div className="search-fields">
      <label className="search-field">
        <span>College</span>
        <select value={filters.college} onChange={(e) => update({ college: e.target.value })}>
          <option value="">All colleges</option>
          {colleges.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label className="search-field" htmlFor={`${idPrefix}-from`}>
        <span>From</span>
        <input id={`${idPrefix}-from`} type="date" value={filters.from} onChange={(e) => update({ from: e.target.value })} />
      </label>
      <label className="search-field" htmlFor={`${idPrefix}-to`}>
        <span>To</span>
        <input id={`${idPrefix}-to`} type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => update({ to: e.target.value })} />
      </label>
      <label className="search-field">
        <span>Price</span>
        <select value={filters.price} onChange={(e) => update({ price: e.target.value })}>
          {PRICE_OPTIONS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
      </label>
    </div>
  );
}

export default function SearchPage() {
  const [params, setParams] = useSearchParams();
  const filters = readFilters(params);
  const [input, setInput] = useState(filters.q);
  const [sheetOpen, setSheetOpen] = useState(false);
  const inputRef = useRef(null);

  const update = useCallback((patch) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      Object.entries(patch).forEach(([k, v]) => {
        if (v === '' || v == null || v === DEFAULTS[k]) next.delete(k);
        else next.set(k, v);
      });
      return next;
    }, { replace: true });
  }, [setParams]);

  // Typing settles for 350 ms before it becomes a search.
  useEffect(() => {
    const t = setTimeout(() => {
      if (input.trim() !== filters.q) update({ q: input.trim() });
    }, 350);
    return () => clearTimeout(t);
  }, [input, filters.q, update]);

  // "/" jumps to the search box from anywhere on the page.
  useEffect(() => {
    const onKey = (e) => {
      const el = document.activeElement;
      const typing = el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable);
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const collegesQuery = useQuery({ queryKey: ['colleges'], queryFn: platformApi.colleges, staleTime: 10 * 60_000 });
  const colleges = collegesQuery.data ?? [];

  const apiParams = {
    q: filters.q || undefined,
    category: filters.category,
    sort: filters.sort,
    college_id: filters.college || undefined,
    date_from: filters.from ? dayStart(filters.from) : undefined,
    date_to: filters.to ? dayEnd(filters.to) : undefined,
    price_max: filters.price !== '' ? filters.price : undefined,
    limit: PAGE_SIZE,
  };

  const results = useInfiniteQuery({
    queryKey: ['search', 'events', apiParams],
    queryFn: ({ pageParam }) => eventsApi.page({ ...apiParams, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null,
    getNextPageParam: (last) => last.next_cursor || undefined,
    // Previous results stay up while a refinement loads, instead of a
    // flash of skeletons on every keystroke.
    placeholderData: keepPreviousData,
  });

  const pages = results.data?.pages ?? [];
  const items = pages.flatMap((p) => p.items);
  const lastPage = pages[pages.length - 1];
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = results;
  useEffect(() => {
    if (lastPage && lastPage.items.length === 0 && hasNextPage && !isFetchingNextPage && pages.length <= MAX_EMPTY_FOLLOW) {
      fetchNextPage();
    }
  }, [lastPage, hasNextPage, isFetchingNextPage, fetchNextPage, pages.length]);

  const activeCount = [filters.college, filters.from, filters.to, filters.price].filter((v) => v !== '').length
    + (filters.category !== 'All' ? 1 : 0);
  const clearFilters = () => update({ category: 'All', college: '', from: '', to: '', price: '' });

  // The filters in force, each a chip that clears just itself.
  const collegeName = colleges.find((c) => String(c.id) === filters.college)?.name;
  const applied = [
    filters.category !== 'All' && { key: 'category', label: filters.category },
    filters.college && { key: 'college', label: collegeName || 'College' },
    filters.from && { key: 'from', label: `From ${dayLabel(filters.from)}` },
    filters.to && { key: 'to', label: `To ${dayLabel(filters.to)}` },
    filters.price !== '' && { key: 'price', label: PRICE_OPTIONS.find((p) => p.value === filters.price)?.label ?? `Up to ₹${Number.isFinite(+filters.price) ? (+filters.price).toLocaleString('en-IN') : filters.price}` },
  ].filter(Boolean);

  const status = results.isLoading
    ? 'Searching…'
    : results.isError && !items.length
      ? 'Search failed'
      : `${items.length}${hasNextPage ? '+' : ''} event${items.length === 1 ? '' : 's'}${filters.q ? ` for "${filters.q}"` : ''}`;

  return (
    <PageShell>
      <TealBand className="search-band discovery-page">
        <header className="search-head">
          <h1 className="type-display-md">Find your next fest</h1>
          <form role="search" className="search-bar" onSubmit={(e) => { e.preventDefault(); update({ q: input.trim() }); }}>
            <label htmlFor="search-input" className="visually-hidden">Search events</label>
            <input
              id="search-input"
              ref={inputRef}
              type="search"
              placeholder="Search by event, venue or keyword"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape' && input) { e.preventDefault(); setInput(''); } }}
              autoComplete="off"
              enterKeyHint="search"
            />
            <kbd className="search-bar__hint" aria-hidden="true">/</kbd>
          </form>
        </header>

        <div className="search-cats" role="group" aria-label="Category">
          {CATEGORIES.map((cat) => (
            <Tag key={cat} isActive={filters.category === cat} onClick={() => update({ category: cat })}>{cat}</Tag>
          ))}
        </div>

        <div className="search-toolbar">
          <button
            type="button"
            className="search-filter-btn"
            aria-haspopup="dialog"
            aria-expanded={sheetOpen}
            onClick={() => setSheetOpen(true)}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M4 6h16M7 12h10M10 18h4" /></svg>
            Filters{activeCount ? ` · ${activeCount}` : ''}
          </button>
          <div className="search-inline-filters">
            <FilterFields filters={filters} update={update} colleges={colleges} idPrefix="inline" />
          </div>
          <label className="search-field search-sort">
            <span>Sort</span>
            <select value={filters.sort} onChange={(e) => update({ sort: e.target.value })}>
              {SORT_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
        </div>

        {applied.length > 0 && (
          <ul className="search-applied" aria-label="Applied filters">
            {applied.map((f) => (
              <li key={f.key}>
                <button type="button" className="search-chip" onClick={() => update({ [f.key]: '' })} aria-label={`Remove filter ${f.label}`}>
                  {f.label}
                  <XIcon size={16} strokeWidth={2.6} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="search-status">
          <p className="search-status__line" aria-live="polite">{status}</p>
          {activeCount > 0 && (
            <button type="button" className="search-clear" onClick={clearFilters}>Clear filters</button>
          )}
        </div>

        {results.isLoading ? (
          <EventGridSkeleton count={6} label="Searching" />
        ) : results.isError && !items.length ? (
          <div className="empty-state" role="alert">
            <span className="empty-state__mark" aria-hidden="true">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v6M12 17h.01" />
              </svg>
            </span>
            <h2 className="empty-state__title">Couldn&apos;t search right now</h2>
            <p className="empty-state__sub">{apiError(results.error)}</p>
            <Button variant="primary" onClick={() => results.refetch()}>Retry</Button>
          </div>
        ) : items.length === 0 && !hasNextPage && !isFetchingNextPage ? (
          <div className="empty-state">
            <h2 className="empty-state__title">No events match</h2>
            <p className="empty-state__sub">
              {activeCount || filters.q ? 'Try fewer filters or a different word.' : 'Nothing is on sale right now. Check back soon.'}
            </p>
            {(activeCount > 0 || filters.q) && (
              <Button variant="secondary" onClick={() => { clearFilters(); setInput(''); update({ q: '' }); }}>Clear search</Button>
            )}
          </div>
        ) : (
          <>
            <div
              className={`events-grid ${results.isFetching && !isFetchingNextPage ? 'search-results--stale' : ''}`}
              aria-busy={results.isFetching}
            >
              {items.map((evt) => <EventCard key={evt.id} event={evt} />)}
            </div>
            {hasNextPage && (
              <div className="search-more">
                <Button variant="secondary" isLoading={isFetchingNextPage} onClick={() => fetchNextPage()}>
                  Load more
                </Button>
              </div>
            )}
          </>
        )}

        <Modal
          isOpen={sheetOpen}
          onClose={() => setSheetOpen(false)}
          title="Filters"
          size="sheet"
          footer={(
            <>
              <Button variant="ghost" onClick={clearFilters} isDisabled={!activeCount}>Clear</Button>
              <Button variant="primary" onClick={() => setSheetOpen(false)}>
                Show {items.length}{hasNextPage ? '+' : ''} result{items.length === 1 ? '' : 's'}
              </Button>
            </>
          )}
        >
          <FilterFields filters={filters} update={update} colleges={colleges} idPrefix="sheet" />
        </Modal>
      </TealBand>
    </PageShell>
  );
}
