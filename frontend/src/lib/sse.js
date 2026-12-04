// lib/sse.js — server-sent events over fetch.
//
// EventSource cannot send headers, which would force the credential into
// the URL (and into every proxy log). Reading the stream with fetch keeps
// it in a header. Reconnects with backoff; the server ends each stream
// after a while and the client simply opens the next one.
import { BASE_URL } from '@/lib/api/client';

function parseFrame(frame) {
  let event = 'message';
  const data = [];
  let retry;
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const i = line.indexOf(':');
    const field = i === -1 ? line : line.slice(0, i);
    const value = i === -1 ? '' : line.slice(i + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'retry') retry = Number(value);
  }
  return { event, data: data.join('\n'), retry };
}

/**
 * Subscribe to an SSE endpoint. Returns a function that closes it.
 * onEvent(name, parsedJson); onStatus('open' | 'reconnecting' | 'error', info)
 * headers may be a function, called on every (re)connect, so a refreshed
 * session token is picked up.
 */
export function subscribe(path, { headers = {}, onEvent, onStatus } = {}) {
  const controller = new AbortController();
  let delay = 3000;
  let closed = false;

  async function run() {
    while (!closed) {
      try {
        const res = await fetch(`${BASE_URL}${path}`, {
          headers: { Accept: 'text/event-stream', ...(typeof headers === 'function' ? headers() : headers) },
          signal: controller.signal,
          cache: 'no-store',
        });
        if (res.status === 401 || res.status === 403) {
          onStatus?.('error', { status: res.status });
          return; // a credential problem will not fix itself by retrying
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        onStatus?.('open');
        delay = 3000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let cut;
          while ((cut = buffer.indexOf('\n\n')) !== -1) {
            const frame = parseFrame(buffer.slice(0, cut));
            buffer = buffer.slice(cut + 2);
            if (frame.retry > 0) delay = frame.retry;
            if (!frame.data) continue;
            try {
              onEvent?.(frame.event, JSON.parse(frame.data));
            } catch {
              /* a malformed frame is skipped, not fatal */
            }
          }
        }
      } catch (e) {
        if (closed || e?.name === 'AbortError') return;
      }
      if (closed) return;
      onStatus?.('reconnecting');
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30000);
    }
  }

  run();
  return () => {
    closed = true;
    controller.abort();
  };
}
