// components/primitives/QueryBoundary.jsx
// One place to render the loading / error / empty states around a
// TanStack Query result, so every page treats them the same way instead
// of each inventing its own spinner and error copy.
import { Spinner } from '@/components/primitives/Primitives';
import Button from '@/components/primitives/Button';
import { apiError } from '@/lib/api/client';
import './primitives.css';

export default function QueryBoundary({
  query,
  children,
  isEmpty,
  emptyTitle = 'Nothing here yet',
  emptySub = 'Check back soon.',
  loadingLabel = 'Loading',
  // Optional: a skeleton shaped like the content, instead of a spinner.
  loadingFallback,
  minHeight = 280,
}) {
  // isPending is true for a *disabled* query too, and stays true
  // forever because nothing will ever fetch. Testing it alone renders a
  // spinner that never resolves -- the failure mode that left the admin
  // panel as a blank dark screen. A spinner is only right while a
  // request is genuinely in flight.
  if (query.isLoading || (query.isPending && query.isFetching)) {
    if (loadingFallback) return loadingFallback;
    return (
      <div className="query-loading" style={{ minHeight }}>
        <Spinner size="lg" />
        <span className="query-loading__label">{loadingLabel}</span>
      </div>
    );
  }

  if (query.isError) {
    return (
      <div className="empty-state empty-state--error" style={{ minHeight }} role="alert">
        <span className="empty-state__mark" aria-hidden="true">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v6M12 17h.01" />
          </svg>
        </span>
        <h2 className="empty-state__title">Couldn&apos;t load this</h2>
        <p className="empty-state__sub">{apiError(query.error)}</p>
        <Button
          variant="primary"
          onClick={() => query.refetch()}
          leftIcon={(
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
            </svg>
          )}
        >
          Retry
        </Button>
      </div>
    );
  }

  // A disabled query that never ran has no data at all. Treat that as
  // empty rather than handing undefined to children, which would throw
  // inside the very boundary meant to prevent broken screens.
  const empty = query.data === undefined
    ? true
    : typeof isEmpty === 'function'
      ? isEmpty(query.data)
      : Array.isArray(query.data) && query.data.length === 0;

  if (empty) {
    return (
      <div className="empty-state" style={{ minHeight }}>
        <h2 className="empty-state__title">{emptyTitle}</h2>
        <p className="empty-state__sub">{emptySub}</p>
      </div>
    );
  }

  return children(query.data);
}
