// lib/live.js — live organizer counters over server-sent events.
//
// The dashboard used to poll. Now the server pushes a fresh snapshot when a
// scan syncs, a ticket sells or a gate link changes, and the client only
// listens. EventSource cannot send an Authorization header (and a JWT in a
// URL ends up in logs), so this reads the stream with fetch() instead.
//
// If the stream cannot be kept open (a proxy that buffers it, a flaky
// network) the hook falls back to polling every 10s, so the numbers still
// move -- just less instantly. `status` says which mode is active.
import { useEffect, useRef, useState } from 'react';
import { tokenStore } from '@/lib/api/client';
import { orgDashboardApi } from '@/lib/api/endpoints';

const BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

async function readStream(path, { onSnapshot, onOpen, signal }) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${tokenStore.get()}`, Accept: 'text/event-stream' },
    signal,
  });
  if (!res.ok || !res.body) throw Object.assign(new Error(`stream ${res.status}`), { status: res.status });
  onOpen?.();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = 'message';
      const data = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (event === 'snapshot' && data.length) {
        try { onSnapshot(JSON.parse(data.join('\n'))); } catch { /* a bad frame is skipped, not fatal */ }
      } else if (event === 'forbidden') {
        // The server re-checks access while a stream is open (a member removed
        // mid-event is cut off). Treat it exactly like a 403 on connect.
        throw Object.assign(new Error('stream forbidden'), { status: 403 });
      }
    }
  }
}

/**
 * @returns {{ data: object|null, status: 'connecting'|'live'|'reconnecting'|'polling'|'forbidden', error: Error|null }}
 */
export function useLiveCheckins(eventId, enabled = true) {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState('connecting');
  const [error, setError] = useState(null);
  const failures = useRef(0);

  useEffect(() => {
    if (!eventId || !enabled) return undefined;
    const ctrl = new AbortController();
    let pollTimer;
    let stopped = false;

    const poll = async () => {
      if (stopped) return;
      try {
        setData(await orgDashboardApi.checkins(eventId));
        setError(null);
      } catch (e) {
        setError(e);
        if (e?.response?.status === 403) { setStatus('forbidden'); return; }
      }
      pollTimer = setTimeout(poll, 10_000);
    };

    const run = async () => {
      while (!stopped) {
        try {
          await readStream(`/events/${eventId}/checkins/stream`, {
            signal: ctrl.signal,
            onOpen: () => { failures.current = 0; setStatus('live'); setError(null); },
            onSnapshot: setData,
          });
          // The server ends a stream after ~30 minutes: just reconnect.
        } catch (e) {
          if (stopped || e?.name === 'AbortError') return;
          if (e?.status === 403 || e?.status === 401) { setStatus('forbidden'); setError(e); return; }
          failures.current += 1;
          if (failures.current >= 3) { setStatus('polling'); poll(); return; }
          setStatus('reconnecting');
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** failures.current, 10_000)));
        }
      }
    };

    // Do not hold a connection open for a tab nobody is looking at.
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && status === 'reconnecting') failures.current = 0;
    };
    document.addEventListener('visibilitychange', onVisibility);

    run();
    return () => {
      stopped = true;
      ctrl.abort();
      clearTimeout(pollTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, enabled]);

  return { data, status, error };
}
