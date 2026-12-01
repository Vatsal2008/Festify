// pages/discovery/SearchPage.jsx — instant, filterable, infinitely scrolling.
//
//   * Results update as you type (debounced) -- no Search button needed.
//   * Suggestions appear under the box; arrow keys + Enter work; "/" focuses it.
//   * Cursor pagination: pages append as you scroll, and the previous
//     results stay on screen while a refinement loads (no flash to a spinner).
//   * Phone: category chips scroll sideways, sort opens in a bottom sheet.
//   * State lives in the URL, so every search is shareable and Back works.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, keepPreviousData } from '@tanstack/react-query';
import { PageShell } from '@/components/layout';
import { EventCard } from '@/components/domain';
import { eventsApi } from '@/lib/api/endpoints';
import { useAuth } from '@/lib/auth/AuthContext';
import { Btn, Chip, Container, EmptyState, ErrorState, EventGridSkeleton, Segmented, Sheet, useDebounced, useSentinel } from '@/ui';
import SearchBox from '@/features/discovery/SearchBox';
import '@/features/discovery/discovery.css';

const CATEGORIES = ['All', 'Hackathon', 'Cultural', 'Music', 'Sports', 'Talk', 'Workshop', 'Party', 'Comedy', 'Theatre'];
const SORTS = [
  { id: 'trending', label: 'Trending' },
  { id: 'date', label: 'Soonest' },
  { id: 'price-asc', label: 'Price ↑' },
  { id: 'price-desc', label: 'Price ↓' },
];
const SORT_LABEL = Object.fromEntries(SORTS.map((s) => [s.id, s.label]));

export default function SearchPage() {
  const [params, setParams] = useSearchParams();
  const { isCollegeVerified, user } = useAuth();

  const [text, setText] = useState(params.get('q') || '');
  const category = params.get('category') || 'All';
  const sort = params.get('sort') || 'trending';
  const myCollege = params.get('college') === 'mine' && isCollegeVerified && !!user?.college_id;
  const [sortOpen, setSortOpen] = useState(false);

  const q = useDebounced(text.trim(), 220);

  // Mirror filters into the URL (replace, so typing does not fill history).
  const patch = (changes) => {
    const next = new URLSearchParams(params);
    Object.entries(changes).forEach(([k, v]) => (v ? next.set(k, v) : next.delete(k)));
    setParams(next, { replace: true });
  };
  useEffect(() => {
    if ((params.get('q') || '') !== q) patch({ q: q || null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const filters = useMemo(() => ({
    q: q || undefined,
    category: category === 'All' ? undefined : category,
    sort,
    college_id: myCollege ? user.college_id : undefined,
  }), [q, category, sort, myCollege, user?.college_id]);

  const query = useInfiniteQuery({
    queryKey: ['events', 'feed', 'search', filters],
    queryFn: ({ pageParam }) => eventsApi.feed({ ...filters, cursor: pageParam, limit: 24 }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const events = query.data?.pages.flatMap((p) => p.items) ?? [];
  const more = query.hasNextPage;
  const sentinel = useSentinel(() => query.fetchNextPage(), more && !query.isFetchingNextPage && !query.isError);

  const clear = () => { setText(''); setParams({}, { replace: true }); };
  const filtered = !!(q || category !== 'All' || sort !== 'trending' || myCollege);

  let status = 'Searching…';
  if (!query.isPending) status = `${events.length}${more ? '+' : ''} event${events.length === 1 ? '' : 's'}`;

  return (
    <PageShell>
      <div className="fx-page">
        <div className="fx-bar">
          <Container>
            <div className="fx-search-head">
              <SearchBox value={text} onChange={setText} onSubmit={(v) => setText(v)} id="search-input" />
              <div className="fx-chips" role="group" aria-label="Category">
                {CATEGORIES.map((c) => (
                  <Chip key={c} pressed={category === c} onClick={() => patch({ category: c === 'All' ? null : c })}>{c}</Chip>
                ))}
                {isCollegeVerified && user?.college_id && (
                  <Chip pressed={myCollege} onClick={() => patch({ college: myCollege ? null : 'mine' })}>My college</Chip>
                )}
              </div>
            </div>
          </Container>
        </div>

        <Container>
          <div className="fx-toolbar">
            <p className="fx-eyebrow" role="status" aria-live="polite">{status}</p>

            <span className="fx-only-desktop">
              <Segmented label="Sort by" options={SORTS} value={sort} onChange={(s) => patch({ sort: s === 'trending' ? null : s })} />
            </span>
            <span className="fx-only-mobile">
              <Btn variant="ghost" size="sm" onClick={() => setSortOpen(true)} aria-haspopup="dialog">Sort: {SORT_LABEL[sort]}</Btn>
            </span>
          </div>

          {query.isError && !events.length ? (
            <ErrorState error={query.error} onRetry={() => query.refetch()} />
          ) : query.isPending ? (
            <EventGridSkeleton count={8} />
          ) : events.length === 0 ? (
            <EmptyState
              title="No events match"
              action={filtered && <Btn variant="ghost" onClick={clear}>Clear search and filters</Btn>}
            >
              {filtered ? 'Try fewer filters or a different word.' : 'Nothing is on sale right now. Check back soon.'}
            </EmptyState>
          ) : (
            <>
              <div className="fx-grid fx-grid--cards" aria-busy={query.isFetching}>
                {events.map((evt, i) => <EventCard key={evt.id} event={evt} priority={i < 2} />)}
              </div>

              <div ref={sentinel} style={{ height: 1 }} aria-hidden="true" />
              {query.isFetchingNextPage && <div style={{ marginTop: 16 }}><EventGridSkeleton count={3} /></div>}
              {more && !query.isFetchingNextPage && (
                <div className="fx-row" style={{ justifyContent: 'center', marginTop: 24 }}>
                  <Btn variant="ghost" onClick={() => query.fetchNextPage()}>Load more</Btn>
                </div>
              )}
              {query.isError && <div style={{ marginTop: 16 }}><ErrorState error={query.error} title="Couldn't load more" onRetry={() => query.fetchNextPage()} /></div>}
              {!more && events.length > 8 && <p className="fx-muted" style={{ textAlign: 'center', marginTop: 28 }}>That&apos;s everything.</p>}
            </>
          )}
        </Container>
      </div>

      <Sheet open={sortOpen} onClose={() => setSortOpen(false)} title="Sort by">
        <div className="fx-optionlist">
          {SORTS.map((s) => (
            <button key={s.id} type="button" aria-pressed={sort === s.id}
              onClick={() => { patch({ sort: s.id === 'trending' ? null : s.id }); setSortOpen(false); }}>
              {s.label}{sort === s.id && <span aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      </Sheet>
    </PageShell>
  );
}
