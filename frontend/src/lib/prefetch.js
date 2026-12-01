// lib/prefetch.js — start the work for a page before the click lands.
//
// A pointer hovering a card (or a finger touching it) is a strong hint the
// next navigation is that event. Fetching its data and its code chunk then
// means the page often renders with nothing left to wait for.
import { eventsApi } from '@/lib/api/endpoints';
import { queryKeys } from '@/constants/queryKeys';

let detailChunk;
const loadDetailChunk = () => (detailChunk ??= import('@/pages/discovery/EventDetailPage'));

const warmed = new Set();

export function prefetchEvent(queryClient, id) {
  if (!id || warmed.has(id)) return;
  warmed.add(id);
  // Forget after a minute so a long-open tab does not serve a stale event.
  setTimeout(() => warmed.delete(id), 60_000);

  queryClient.prefetchQuery({
    queryKey: queryKeys.events.detail(id),
    queryFn: () => eventsApi.get(id),
    staleTime: 30_000,
  });
  loadDetailChunk().catch(() => {});
}

/** Handlers to spread on a link/card: hover, keyboard focus and touch all count. */
export function prefetchHandlers(queryClient, id) {
  const go = () => prefetchEvent(queryClient, id);
  return { onPointerEnter: go, onFocus: go, onTouchStart: go };
}
