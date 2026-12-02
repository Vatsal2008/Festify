// engine.js — the scanner's brain: sign-in, offline ticket list, local
// verification, the unsynced queue, and syncing it when the network is back.
//
// Rules this encodes:
//   * Scanning never waits on the network. Everything needed to decide is
//     already on the device (public key + ticket list + this device's scans).
//   * A scan is written to IndexedDB BEFORE anything else happens, so a
//     crash, a locked phone or a dead battery cannot lose it.
//   * Syncing is idempotent: every scan carries a client_scan_id, so
//     retrying a batch that half-landed is always safe.
//   * The server re-verifies everything. If it disagrees with the device
//     (someone at another gate got in first), the person at the door is
//     told in a notice -- the record is the server's.
import { useCallback, useEffect, useRef, useState } from 'react';
import { gateApi, GateApiError } from './api';
import { openGateDb, gateStore } from './store';
import { dayNumber, decideScan, OUTCOME } from './decide';
import { useOnline } from '@/ui';

const SYNC_BATCH = 100;
const AUTO_SYNC_MS = 15_000;
const STATUS_MS = 30_000;
const STALE_LIST_MS = 10 * 60_000;
const ALERTABLE = new Set(['duplicate', 'bad_signature', 'unknown_key', 'blocked', 'wrong_event']);

function deviceId() {
  try {
    let id = localStorage.getItem('festify-gate-device');
    if (!id) { id = crypto.randomUUID(); localStorage.setItem('festify-gate-device', id); }
    return id;
  } catch { return 'unknown-device'; }
}

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export function useGateEngine(eventId) {
  const online = useOnline();
  const [phase, setPhase] = useState('boot');          // boot | signin | loading | ready | blocked
  const [error, setError] = useState('');
  const [session, setSession] = useState(null);
  const [event, setEvent] = useState(null);
  const [progress, setProgress] = useState(null);
  const [pending, setPending] = useState(0);
  const [admitted, setAdmitted] = useState(0);
  const [reachable, setReachable] = useState(false);
  const [gateOpen, setGateOpen] = useState(null);
  const [lastSyncAt, setLastSyncAt] = useState(null);
  const [skewSeconds, setSkewSeconds] = useState(0);
  const [notices, setNotices] = useState([]);
  const [recent, setRecent] = useState([]);
  const [ticketCount, setTicketCount] = useState(0);
  const [syncing, setSyncing] = useState(false);

  const storeRef = useRef(null);
  const tokenRef = useRef(null);
  const keyRef = useRef(null);
  const eventRef = useRef(null);
  const ticketsRef = useRef(new Map());
  const blockedRef = useRef(new Set());
  const scansRef = useRef(new Map());                  // "ticket:day" -> { at, gate }
  const syncingRef = useRef(false);
  const lastCodeRef = useRef({ code: '', at: 0 });

  const refreshCounts = useCallback(async () => {
    const store = storeRef.current;
    if (!store) return;
    const all = await store.allScans();
    setPending(all.filter((s) => s.synced === 0).length);
    setAdmitted(scansRef.current.size);
  }, []);

  const rebuildScans = useCallback(async () => {
    const all = await storeRef.current.allScans();
    const map = new Map();
    // Oldest first, so the earliest scan of a ticket is the one remembered.
    all.sort((a, b) => a.scanned_at.localeCompare(b.scanned_at)).forEach((s) => {
      if (s.local_outcome === OUTCOME.DUPLICATE || s.local_outcome === OUTCOME.DENY) return;
      const key = `${s.ticket_id}:${s.day_number}`;
      if (!map.has(key)) map.set(key, { at: s.scanned_at, gate: s.gate_label });
    });
    scansRef.current = map;
    await refreshCounts();
  }, [refreshCounts]);

  const block = useCallback((message) => { setError(message); setPhase('blocked'); }, []);

  const handleAuthError = useCallback((e) => {
    if (e instanceof GateApiError && e.status === 401) {
      block(e.body?.message || e.message || 'This gate link is no longer valid.');
      return true;
    }
    return false;
  }, [block]);

  // ---- the ticket list --------------------------------------------------
  const loadManifest = useCallback(async () => {
    const token = tokenRef.current;
    const store = storeRef.current;
    const all = [];
    let cursor;
    let first;
    setProgress({ loaded: 0 });
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await gateApi.manifest(eventId, token, cursor);
      if (!first) first = page;
      all.push(...page.tickets);
      setProgress({ loaded: all.length });
      cursor = page.next_cursor;
    } while (cursor);

    await store.clearTickets();
    await store.putTickets(all);
    await store.setMeta('manifest', { at: Date.now(), count: all.length });
    await store.setMeta('event', first.event);
    await store.setMeta('publicKey', first.public_key);

    // Scans other gates already recorded, so this device does not re-admit them.
    await store.putScans((first.scans || []).map((s) => ({
      client_scan_id: `srv:${s.ticket_id}:${s.day_number}`, ticket_id: s.ticket_id, day_number: s.day_number,
      scanned_at: s.scanned_at, gate_label: s.gate_label, synced: 1, server: true,
    })));

    ticketsRef.current = new Map(all.map((t) => [t.id, t]));
    blockedRef.current = new Set(first.blocked_ticket_ids || []);
    keyRef.current = first.public_key;
    eventRef.current = first.event;
    setEvent(first.event);
    setGateOpen(first.event.gate_open);
    setTicketCount(all.length);
    setProgress(null);
    await rebuildScans();
  }, [eventId, rebuildScans]);

  const hydrate = useCallback(async (sess) => {
    const store = storeRef.current;
    tokenRef.current = sess.token;
    setSession(sess);
    const [ev, key, manifest, tickets] = await Promise.all([
      store.getMeta('event'), store.getMeta('publicKey'), store.getMeta('manifest'), store.allTickets(),
    ]);
    if (!ev || !key || !manifest) {
      // Signed in but never finished downloading the list: needs a connection.
      setPhase('loading');
      try { await loadManifest(); setPhase('ready'); }
      catch (e) { if (!handleAuthError(e)) { setError('Connect to the internet once to download the ticket list.'); setPhase('loading'); } }
      return;
    }
    keyRef.current = key; eventRef.current = ev; setEvent(ev); setGateOpen(ev.gate_open);
    ticketsRef.current = new Map(tickets.map((t) => [t.id, t]));
    setTicketCount(tickets.length);
    await rebuildScans();
    setPhase('ready');
    // Refresh a stale list in the background; never block scanning on it.
    if (Date.now() - manifest.at > STALE_LIST_MS) loadManifest().catch(() => {});
  }, [handleAuthError, loadManifest, rebuildScans]);

  const signIn = useCallback(async (credentials) => {
    setError('');
    try {
      const res = await gateApi.auth(eventId, credentials);
      const sess = { token: res.session_token, label: res.gate.label || 'Gate', expires_at: res.gate.expires_at };
      await storeRef.current.setMeta('session', sess);
      tokenRef.current = sess.token;
      setSession(sess);
      setPhase('loading');
      await loadManifest();
      setReachable(true);
      setPhase('ready');
      return true;
    } catch (e) {
      setPhase('signin');
      if (e instanceof GateApiError) {
        if (e.status === 429) setError('Too many attempts. Wait a minute, then try again.');
        else if (e.offline) setError('No connection. Sign in once while online — after that the scanner works offline.');
        else setError(e.body?.message || e.message);
      } else setError('Something went wrong. Try again.');
      return false;
    }
  }, [eventId, loadManifest]);

  const signOut = useCallback(async () => {
    await storeRef.current?.setMeta('session', null);
    tokenRef.current = null;
    setSession(null);
    setPhase('signin');
  }, []);

  // ---- boot --------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const db = await openGateDb(eventId);
        if (cancelled) return;
        storeRef.current = gateStore(db);

        // A link carries its token in the #fragment, which the browser never
        // sends to a server. Use it once, then remove it from the address bar.
        const frag = new URLSearchParams(window.location.hash.slice(1)).get('t');
        if (frag) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
          setPhase('loading');
          await signIn({ token: frag });
          return;
        }
        const sess = await storeRef.current.getMeta('session');
        if (!sess) { setPhase('signin'); return; }
        await hydrate(sess);
      } catch {
        if (!cancelled) { setError('This browser cannot store scans offline (private mode?). Use a normal tab.'); setPhase('signin'); }
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId]);

  // ---- sync --------------------------------------------------------------
  const syncNow = useCallback(async () => {
    if (syncingRef.current || !tokenRef.current || !storeRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const queue = (await storeRef.current.pendingScans()).slice(0, SYNC_BATCH);
        if (!queue.length) break;
        // eslint-disable-next-line no-await-in-loop
        const res = await gateApi.sync(eventId, tokenRef.current, {
          device_id: deviceId(),
          scans: queue.map((s) => ({
            client_scan_id: s.client_scan_id, payload: s.payload, code: s.code,
            scanned_at: s.scanned_at, day_number: s.day_number,
          })),
        });
        const byId = new Map(res.results.map((r) => [r.client_scan_id, r]));
        const flagged = [];
        // eslint-disable-next-line no-await-in-loop
        await storeRef.current.markSynced(queue.map((s) => {
          const r = byId.get(s.client_scan_id) || {};
          // Device said "let them in" but the server disagrees: surface it.
          if (r.result && r.result !== 'accepted' && (s.local_outcome === OUTCOME.ADMIT || s.local_outcome === OUTCOME.WARN)) {
            flagged.push({ id: s.client_scan_id, kind: r.result, detail: r.detail, at: s.scanned_at, gate: s.gate_label });
          }
          return { id: s.client_scan_id, result: r.result, detail: r.detail };
        }));
        if (flagged.length) setNotices((n) => [...flagged, ...n].slice(0, 50));
        blockedRef.current = new Set([...blockedRef.current, ...(res.blocked_ticket_ids || [])]);
        setReachable(true);
        setLastSyncAt(Date.now());
        // eslint-disable-next-line no-await-in-loop
        await refreshCounts();
      }
    } catch (e) {
      if (!handleAuthError(e)) setReachable(!(e instanceof GateApiError && e.offline));
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [eventId, handleAuthError, refreshCounts]);

  const refreshStatus = useCallback(async () => {
    if (!tokenRef.current) return;
    try {
      const s = await gateApi.status(eventId, tokenRef.current);
      setReachable(true);
      setGateOpen(s.event.gate_open);
      blockedRef.current = new Set([...blockedRef.current, ...(s.blocked_ticket_ids || [])]);
      setSkewSeconds(Math.round((new Date(s.server_time).getTime() - Date.now()) / 1000));
    } catch (e) {
      if (!handleAuthError(e)) setReachable(false);
    }
  }, [eventId, handleAuthError]);

  useEffect(() => {
    if (phase !== 'ready') return undefined;
    refreshStatus();
    const status = setInterval(() => { if (navigator.onLine) refreshStatus(); }, STATUS_MS);
    const sync = setInterval(() => { if (navigator.onLine) syncNow(); }, AUTO_SYNC_MS);
    return () => { clearInterval(status); clearInterval(sync); };
  }, [phase, refreshStatus, syncNow]);

  // The moment the connection returns, sync -- don't wait for the timer.
  useEffect(() => {
    if (online && phase === 'ready') { refreshStatus(); syncNow(); }
    if (!online) setReachable(false);
  }, [online, phase, refreshStatus, syncNow]);

  // ---- scanning ------------------------------------------------------------
  const remember = useCallback((entry) => setRecent((r) => [entry, ...r].slice(0, 8)), []);

  const scan = useCallback(async (payload) => {
    const now = Date.now();
    // The camera sees the same QR many times a second; judge it once.
    if (lastCodeRef.current.code === payload && now - lastCodeRef.current.at < 2500) return null;
    lastCodeRef.current = { code: payload, at: now };

    // Online and the organizer has the gate shut: refuse, and write nothing.
    // (Offline we cannot know, so we do not block -- see the sync notes.)
    if (reachable && gateOpen === false) {
      const d = { outcome: OUTCOME.DENY, title: 'Gate closed', detail: 'Ask the organizer to open the gate.', reason: 'gate_closed' };
      remember({ ...d, at: now });
      return d;
    }

    const decision = await decideScan(payload, {
      publicKey: keyRef.current, eventId, eventStart: eventRef.current?.starts_at,
      tickets: ticketsRef.current, blocked: blockedRef.current,
      scannedKey: (t, d) => scansRef.current.get(`${t}:${d}`), now: new Date(now),
    });

    const admitted_ = decision.outcome === OUTCOME.ADMIT || decision.outcome === OUTCOME.WARN;
    const alertable = decision.outcome === OUTCOME.DUPLICATE || (decision.outcome === OUTCOME.DENY && ALERTABLE.has(decision.reason));
    if (admitted_ || alertable) {
      const row = {
        client_scan_id: uuid(),
        payload,
        ticket_id: decision.ticket?.ticketId ?? null,
        day_number: decision.day ?? 1,
        scanned_at: new Date(now).toISOString(),
        gate_label: session?.label ?? null,
        synced: 0,
        local_outcome: decision.outcome,
      };
      await storeRef.current.addScan(row);          // durable first
      if (admitted_) scansRef.current.set(`${row.ticket_id}:${row.day_number}`, { at: row.scanned_at, gate: row.gate_label });
      await refreshCounts();
      if (navigator.onLine) syncNow();
    }
    remember({ ...decision, at: now, name: decision.listed?.name });
    return decision;
  }, [eventId, gateOpen, reachable, refreshCounts, remember, session?.label, syncNow]);

  /** Typed booking code: needs the server, since the list holds no secrets. */
  const manualCode = useCallback(async (code) => {
    if (!reachable) return { outcome: OUTCOME.DENY, title: 'Needs a connection', detail: 'Typed codes are checked by the server. Scan the QR code instead.', reason: 'offline' };
    try {
      // A typed code names a booking, not a day. The day is today's, counted
      // from the event's first day; the device cannot yet know how many days
      // this ticket covers, so it sends the calendar day and the server clamps
      // it to the ticket (see plan_scans). Always sending 1 recorded day 2 of a
      // festival pass as day 1, then refused the real day-1 scan as a duplicate.
      const start = eventRef.current?.starts_at;
      const today = start ? dayNumber(start, new Date(), 365) : 1;
      const res = await gateApi.liveScan(eventId, tokenRef.current, {
        client_scan_id: uuid(), code: code.trim(), scanned_at: new Date().toISOString(), day_number: today, device_id: deviceId(),
      });
      const r = res.results[0];
      const outcome = r.result === 'accepted' ? OUTCOME.ADMIT : r.result === 'duplicate' ? OUTCOME.DUPLICATE : OUTCOME.DENY;
      if (r.result === 'accepted' && r.ticket_id) {
        const days = ticketsRef.current.get(r.ticket_id)?.days ?? 1;
        const day = start ? dayNumber(start, new Date(), days) : 1;   // the server's clamp, mirrored
        scansRef.current.set(`${r.ticket_id}:${day}`, { at: new Date().toISOString(), gate: session?.label });
      }
      await refreshCounts();
      const decision = {
        outcome,
        title: { accepted: 'Admit', duplicate: 'Already scanned' }[r.result] ?? 'Not accepted',
        detail: r.detail || '', reason: r.result,
      };
      remember({ ...decision, at: Date.now() });
      return decision;
    } catch (e) {
      if (e instanceof GateApiError && e.status === 409 && e.body?.code === 'gate_closed') {
        return { outcome: OUTCOME.DENY, title: 'Gate closed', detail: 'Ask the organizer to open the gate.', reason: 'gate_closed' };
      }
      if (!handleAuthError(e)) return { outcome: OUTCOME.DENY, title: 'Could not check', detail: e.message, reason: 'error' };
      return null;
    }
  }, [eventId, handleAuthError, reachable, refreshCounts, remember, session?.label]);

  return {
    phase, error, session, event, progress, ticketCount,
    pending, admitted, online, reachable, gateOpen, lastSyncAt, skewSeconds, syncing,
    notices, recent,
    signIn, signOut, scan, manualCode, syncNow,
    dismissNotices: () => setNotices([]),
    reloadList: () => loadManifest().catch(() => {}),
  };
}
