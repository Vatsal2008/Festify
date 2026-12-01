// AttendeesPanel — searchable, paginated attendee list.
import { useState } from 'react';
import { useInfiniteQuery, keepPreviousData } from '@tanstack/react-query';
import { format } from 'date-fns';
import { orgDashboardApi } from '@/lib/api/endpoints';
import { UsersIcon } from '@/components/icons/Icons';
import { Badge, Btn, EmptyState, ErrorState, ListSkeleton, useDebounced } from '@/ui';

const time = (dt) => { try { return format(new Date(dt), 'h:mm a'); } catch { return ''; } };

export default function AttendeesPanel({ eventId }) {
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 250);

  const query = useInfiniteQuery({
    queryKey: ['events', eventId, 'attendees', q],
    queryFn: ({ pageParam }) => orgDashboardApi.attendees(eventId, { q: q || undefined, cursor: pageParam, limit: 50 }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="fx-stack" style={{ '--fx-gap': '16px' }}>
      <label>
        <span className="fx-sr">Search attendees</span>
        <input className="fx-field" type="search" placeholder="Search by name, email or booking code" value={text}
          onChange={(e) => setText(e.target.value)} autoComplete="off" />
      </label>

      {query.isPending ? <ListSkeleton rows={6} height={56} />
        : query.isError && !rows.length ? <ErrorState error={query.error} onRetry={() => query.refetch()} />
        : rows.length === 0 ? (
          <EmptyState icon={<UsersIcon size={24} />} title={q ? 'No one matches' : 'No tickets sold yet'}>
            {q ? 'Try part of a name, or the first characters of a booking code.' : 'Attendees appear here as tickets sell.'}
          </EmptyState>
        ) : (
          <>
            <table className="fx-table" aria-busy={query.isFetching}>
              <thead><tr><th>Attendee</th><th>Booking code</th><th>Ticket</th><th>Check-in</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.ticket_id}>
                    <td className="fx-cell-main">{r.name || 'Guest'}<span className="fx-muted dash-sub">{r.email}</span></td>
                    <td data-label="Code"><code className="dash-code">{r.booking_code}</code></td>
                    <td data-label="Ticket">{r.tier}{r.status !== 'issued' && r.status !== 'scanned' ? <> <Badge tone="warn">{r.status.replace('_', ' ')}</Badge></> : null}</td>
                    <td data-label="In">
                      {r.checked_in ? <Badge tone="ok">In · {time(r.checked_in_at)}{r.gate ? ` · ${r.gate}` : ''}</Badge> : <span className="fx-muted">Not yet</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {query.hasNextPage && (
              <div className="fx-row" style={{ justifyContent: 'center' }}>
                <Btn variant="ghost" loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>Load more</Btn>
              </div>
            )}
          </>
        )}
    </div>
  );
}
