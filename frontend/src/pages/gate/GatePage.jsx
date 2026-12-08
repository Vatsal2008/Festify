// pages/gate/GatePage.jsx — the gate scanner, built to keep working when
// the venue's network doesn't.
//
// Opened from a gate link (/gate/<event>#t=<token>) on a volunteer's
// phone, or by a signed-in team member. The ticket list is cached on the
// device; each scan is decided locally (green / amber / red, with a sound
// and a buzz), queued, and synced in the background. The server re-checks
// every scan and, when two gates admitted the same ticket offline, keeps
// the earliest and flags the other.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { format } from 'date-fns';
import Button from '@/components/primitives/Button';
import { CameraIcon, IconWrapper, LockIcon, QrCodeIcon } from '@/components/icons/Icons';
import { tokenStore } from '@/lib/api/client';
import { subscribe } from '@/lib/sse';
import { admitted, deviceId, kv } from '@/lib/gate/db';
import {
  GateAuthError, authHeaders, cachedManifest, checkOnline, classify, fetchManifest, forget,
  fromServer, lastSync, maxDays, newScan, pendingAdmits, pendingCount, record, savedToken, saveToken, sync,
} from '@/lib/gate/scanner';
import { signal } from '@/lib/gate/feedback';
import './gate.css';

// The camera decodes the same QR many times while it sits in frame.
const DEDUPE_MS = 3500;
const SYNC_EVERY_MS = 10_000;
const REFRESH_EVERY_MS = 60_000;

function useOnline() {
  return useSyncExternalStore(
    (cb) => {
      window.addEventListener('online', cb);
      window.addEventListener('offline', cb);
      return () => { window.removeEventListener('online', cb); window.removeEventListener('offline', cb); };
    },
    () => navigator.onLine,
  );
}

const timeOf = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? format(d, 'h:mm a') : null;
};

// How each verdict looks. The kinds come from the outcomes the scanner
// already returns; `say` puts the scanner's own instruction ("Don't
// admit", "Couldn't check") in the foot, where the word alone is not enough.
const WIFI_OFF = 'M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5-2.7M19 13a10 10 0 0 0-2.5-1.8M12 20h.01';
const RESULT = {
  admitted: { word: 'Admitted', icon: 'M4 12.5l5 5L20 6.5' },
  repeat: { word: 'Already scanned', icon: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3' },
  blocked: { word: 'Blocked', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.6 5.6l12.8 12.8', say: true },
  invalid: { word: 'Invalid code', icon: 'M6 6l12 12M18 6L6 18', say: true },
  unchecked: { word: 'Not checked', icon: WIFI_OFF, say: true },
  busy: { icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2' },
};

function kindOf(v) {
  if (v.tone === 'busy') return 'busy';
  if (v.outcome === 'admitted') return 'admitted';
  if (v.outcome === 'duplicate') return 'repeat';
  if (v.outcome === 'blocked') return 'blocked';
  if (v.outcome === 'unknown') return 'unchecked';
  return 'invalid';
}

// A real ticket refused for another reason (wrong day) is not a bad code.
const wordOf = (v, kind) => (kind === 'busy' ? v.title : kind === 'invalid' && v.ticketId ? 'Invalid ticket' : RESULT[kind].word);

function ResultIcon({ kind, size }) {
  return <IconWrapper size={size} strokeWidth="2.6"><path d={RESULT[kind].icon} /></IconWrapper>;
}
const pickCounts = (m) => (m ? { tickets_issued: m.tickets_issued, checked_in: m.checked_in, remaining: m.remaining } : null);

function todayNumber(manifest) {
  const start = manifest?.event?.starts_at ? new Date(manifest.event.starts_at).getTime() : null;
  if (!start) return 1;
  const n = Math.floor((Date.now() - start) / 86_400_000) + 1;
  return Math.min(Math.max(n, 1), maxDays(manifest));
}

/** Installable app shell for the gate, registered only on gate pages. */
function useGateShell() {
  useEffect(() => {
    const link = document.createElement('link');
    link.rel = 'manifest';
    link.href = '/gate.webmanifest';
    document.head.appendChild(link);

    // Warm the decoder now, so it is cached before the network goes.
    import('jsqr').catch(() => {});

    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/gate-sw.js', { scope: '/gate' }).then((reg) => {
        // Files this page loaded before the worker took control.
        const urls = performance.getEntriesByType('resource')
          .map((e) => e.name)
          .filter((u) => u.startsWith(`${window.location.origin}/assets/`));
        (reg.active || reg.waiting || reg.installing)?.postMessage({ type: 'cache', urls });
      }).catch(() => {});
    }
    return () => link.remove();
  }, []);
}

function Camera({ onCode, disabled }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const lockRef = useRef(null);
  const onCodeRef = useRef(onCode);
  const [on, setOn] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => { onCodeRef.current = onCode; }, [onCode]);

  const stop = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    lockRef.current?.release?.().catch(() => {});
    lockRef.current = null;
    setOn(false);
  }, []);

  const start = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      streamRef.current = stream;
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
      setOn(true);
      try { lockRef.current = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }

      const jsQR = (await import('jsqr')).default;
      let last = 0;
      const tick = (t) => {
        rafRef.current = requestAnimationFrame(tick);
        if (t - last < 120) return; // ~8 decodes a second is plenty, and kinder to the battery
        last = t;
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas || video.readyState !== video.HAVE_ENOUGH_DATA) return;
        const w = video.videoWidth;
        const h = video.videoHeight;
        canvas.width = w;
        canvas.height = h;
        const c = canvas.getContext('2d', { willReadFrequently: true });
        c.drawImage(video, 0, 0, w, h);
        const found = jsQR(c.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
        if (found?.data) onCodeRef.current(found.data);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (e) {
      stop();
      setError(
        e?.name === 'NotAllowedError' ? 'Camera access was refused. Allow it in the browser settings, then try again.'
          : e?.name === 'NotFoundError' ? 'No camera on this device. Type codes in below.'
            : "Couldn't start the camera.",
      );
    }
  }, [stop]);

  useEffect(() => () => stop(), [stop]);
  useEffect(() => { if (disabled) stop(); }, [disabled, stop]);

  return (
    <section className="gate-cam" aria-label="Camera">
      <div className={`gate-cam__view ${on ? 'gate-cam__view--on' : ''}`}>
        <video ref={videoRef} playsInline muted aria-hidden="true" />
        <canvas ref={canvasRef} hidden />
        <span className="gate-cam__label label-tracked" aria-hidden="true">Camera</span>
        {!on && <p className="gate-cam__idle"><CameraIcon size={28} aria-hidden="true" />Camera off</p>}
        {on && (
          <span className="gate-cam__frame" aria-hidden="true">
            <span className="gate-cam__corner gate-cam__corner--tl" />
            <span className="gate-cam__corner gate-cam__corner--tr" />
            <span className="gate-cam__corner gate-cam__corner--bl" />
            <span className="gate-cam__corner gate-cam__corner--br" />
            <span className="gate-cam__sweep" />
          </span>
        )}
      </div>
      {error && <p className="gate-note gate-note--bad" role="alert">{error}</p>}
      <Button
        variant={on ? 'ghost-canvas' : 'primary'}
        size="lg"
        fullWidth
        className="gate-btn--big"
        isDisabled={disabled}
        onClick={on ? stop : start}
        leftIcon={<CameraIcon size={22} />}
      >
        {on ? 'Stop camera' : 'Start camera'}
      </Button>
    </section>
  );
}

function Verdict({ verdict }) {
  if (!verdict) {
    return (
      <div className="gate-verdict gate-verdict--idle" role="status" aria-live="assertive">
        <span className="gate-verdict__disc" aria-hidden="true"><QrCodeIcon size={56} /></span>
        <p className="gate-verdict__word">Ready</p>
        <p className="gate-verdict__line">Point the camera at a ticket QR.</p>
      </div>
    );
  }
  const kind = kindOf(verdict);
  const foot = [RESULT[kind].say ? verdict.title : null, timeOf(verdict.at)].filter(Boolean).join(' · ');
  return (
    <div className={`gate-verdict gate-verdict--${kind}`} role="status" aria-live="assertive">
      <span className="gate-verdict__disc" aria-hidden="true"><ResultIcon kind={kind} size={64} /></span>
      <p className="gate-verdict__word">{wordOf(verdict, kind)}</p>
      <p className="gate-verdict__line">{verdict.detail}</p>
      {foot && <p className="gate-verdict__foot">{foot}</p>}
    </div>
  );
}

export function GateIndexPage() {
  const [target, setTarget] = useState(undefined);
  useEffect(() => { kv.get('lastEvent').then((id) => setTarget(id || null)).catch(() => setTarget(null)); }, []);
  if (target === undefined) return null;
  if (target) return <Navigate to={`/gate/${target}`} replace />;
  return (
    <main className="gate gate--state">
      <span className="gate-state__mark" aria-hidden="true"><QrCodeIcon size={40} /></span>
      <h1>Gate scanner</h1>
      <p>Open the gate link the organizer sent you to start scanning.</p>
    </main>
  );
}

export default function GatePage() {
  const { eventId } = useParams();
  useGateShell();
  const online = useOnline();

  const [auth, setAuth] = useState(undefined); // undefined: loading, null: none
  const [manifest, setManifest] = useState(null);
  const [authError, setAuthError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [counts, setCounts] = useState(null);
  const [pending, setPending] = useState(0);
  const [pendingIn, setPendingIn] = useState(0);
  const [syncedAt, setSyncedAt] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);
  const [day, setDay] = useState(1);
  const [verdict, setVerdict] = useState(null);
  const [history, setHistory] = useState([]);
  const [conflicts, setConflicts] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [sound, setSound] = useState(true);
  const [manual, setManual] = useState('');
  const [myDevice, setMyDevice] = useState(null);

  const localAdmits = useRef(new Map());
  const lastSeen = useRef({ code: null, at: 0 });
  const soundRef = useRef(sound);
  const syncingRef = useRef(false);
  const dayPicked = useRef(false);
  useEffect(() => { soundRef.current = sound; }, [sound]);

  // 1. Who is scanning, and what this device already knows.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const m = window.location.hash.match(/[#&]t=([^&]+)/);
      if (m) {
        await saveToken(eventId, decodeURIComponent(m[1]));
        // Out of the address bar, history and any screenshot of it.
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
      await kv.set('lastEvent', eventId);
      const [token, cached, admits, count, countIn, synced, dev] = await Promise.all([
        savedToken(eventId), cachedManifest(eventId), admitted.forEvent(eventId),
        pendingCount(eventId), pendingAdmits(eventId), lastSync(eventId), deviceId(),
      ]);
      if (cancelled) return;
      localAdmits.current = admits;
      setPending(count);
      setPendingIn(countIn);
      setSyncedAt(synced);
      setMyDevice(dev);
      if (cached) {
        setManifest(cached);
        setCounts(pickCounts(cached));
        setDay(todayNumber(cached));
      }
      setAuth(token ? { token } : tokenStore.get() ? { session: true } : null);
    })().catch(() => {
      if (!cancelled) setLoadError("This browser can't store the ticket list (private mode?). Use a normal window.");
    });
    return () => { cancelled = true; };
  }, [eventId]);

  // 2. The ticket list: fresh when online, cached otherwise.
  const refresh = useCallback(async () => {
    if (!auth) return;
    try {
      const m = await fetchManifest(eventId, auth);
      setManifest(m);
      if (!dayPicked.current) setDay(todayNumber(m));
      setCounts(pickCounts(m));
      setLoadError(null);
    } catch (e) {
      if (e instanceof GateAuthError) setAuthError(e.message);
      else setLoadError(e.message || "Couldn't download the ticket list.");
    }
  }, [auth, eventId]);

  useEffect(() => {
    if (!auth || !online) return undefined;
    refresh();
    const t = setInterval(refresh, REFRESH_EVERY_MS);
    return () => clearInterval(t);
  }, [auth, online, refresh]);

  // 3. Queue → server.
  const doSync = useCallback(async () => {
    if (!auth || syncingRef.current || !navigator.onLine) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const r = await sync(eventId, auth);
      if (r.counts) setCounts(r.counts);
      if (r.conflicts.length) {
        setConflicts((c) => [...r.conflicts, ...c].slice(0, 20));
        signal('bad', { sound: soundRef.current });
      }
      setSyncError(null);
      setSyncedAt(await lastSync(eventId));
    } catch (e) {
      if (e instanceof GateAuthError) setAuthError(e.message);
      else setSyncError(e.message || "Couldn't sync.");
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      setPending(await pendingCount(eventId).catch(() => 0));
      setPendingIn(await pendingAdmits(eventId).catch(() => 0));
    }
  }, [auth, eventId]);

  useEffect(() => {
    if (!auth || !online) return undefined;
    doSync();
    const t = setInterval(doSync, SYNC_EVERY_MS);
    return () => clearInterval(t);
  }, [auth, online, doSync]);

  // 4. Live counts and other gates' alerts.
  useEffect(() => {
    if (!auth || !online || authError) return undefined;
    return subscribe(`/gate-scanner/${eventId}/live`, {
      headers: authHeaders(auth),
      onEvent: (name, data) => {
        if (name === 'counts') setCounts(data);
        else if (name === 'alert' && data.device_id !== myDevice) setAlerts((a) => [data, ...a].slice(0, 10));
      },
    });
  }, [auth, online, authError, eventId, myDevice]);

  // 5. One scan.
  const handleCode = useCallback(async (raw) => {
    const code = (raw || '').trim();
    if (!code || !manifest) return;
    const now = Date.now();
    if (lastSeen.current.code === code && now - lastSeen.current.at < DEDUPE_MS) return;
    lastSeen.current = { code, at: now };

    const scan = await newScan(eventId, code, day, null);
    let v = await classify(code, manifest, day, localAdmits.current);

    if (v.outcome === 'unknown') {
      if (navigator.onLine) {
        setVerdict({ tone: 'busy', title: 'Checking…', detail: 'Asking the server about this one.' });
        try {
          const { result, counts: c } = await checkOnline(eventId, auth, scan);
          v = fromServer(result);
          if (result.outcome === 'admitted') localAdmits.current.set(`${result.ticket_id}|${day}`, scan.scanned_at);
          if (c) setCounts(c);
        } catch (e) {
          if (e instanceof GateAuthError) setAuthError(e.message);
          v = { outcome: 'unknown', tone: 'warn', title: "Couldn't check", detail: "No answer from the server. Don't admit until it checks out." };
        }
      } else {
        v = { ...v, detail: `${v.detail} Offline: check again once connected, or turn them away.` };
      }
    } else if (v.queue) {
      await record(scan, v);
      if (v.outcome === 'admitted') {
        localAdmits.current.set(`${v.ticketId}|${day}`, scan.scanned_at);
        setPendingIn((p) => p + 1);
      }
      setPending((p) => p + 1);
      if (navigator.onLine) setTimeout(doSync, 300);
    }

    const shown = { ...v, at: scan.scanned_at };
    setVerdict(shown);
    setHistory((h) => [{ id: scan.client_scan_id, ...shown }, ...h].slice(0, 12));
    signal(v.tone, { sound: soundRef.current });
  }, [manifest, eventId, day, auth, doSync]);

  const onForget = async () => {
    const lose = pending > 0 ? ` ${pending} scan${pending === 1 ? '' : 's'} not yet synced will be lost.` : '';
    if (!window.confirm(`Remove this gate link from the device?${lose}`)) return;
    await forget(eventId, { all: true });
    window.location.replace('/gate');
  };

  // ── states before scanning ──
  if (auth === undefined && !loadError) {
    return <main className="gate gate--state" aria-busy="true"><p className="label-tracked">Opening the scanner…</p></main>;
  }
  if (auth === null) {
    return (
      <main className="gate gate--state">
        <span className="gate-state__mark" aria-hidden="true"><LockIcon size={40} /></span>
        <h1>This scanner needs a gate link</h1>
        <p>Ask the organizer for this gate&apos;s link. If you&apos;re on the team, sign in and open the Gate page instead.</p>
        <Link className="btn btn--primary btn--lg gate-btn--big" to="/login">Sign in</Link>
      </main>
    );
  }
  if (authError) {
    return (
      <main className="gate gate--state" role="alert">
        <span className="gate-state__mark gate-state__mark--stop" aria-hidden="true"><ResultIcon kind="blocked" size={40} /></span>
        <h1>This link no longer works</h1>
        <p>{authError}</p>
        {auth?.token && <Button variant="secondary" size="lg" className="gate-btn--big" onClick={onForget}>Forget this link</Button>}
      </main>
    );
  }
  if (!manifest) {
    return (
      <main className="gate gate--state" role="alert">
        <span className="gate-state__mark" aria-hidden="true"><ResultIcon kind={online ? 'busy' : 'unchecked'} size={40} /></span>
        <h1>No ticket list yet</h1>
        <p>{online ? loadError || 'Downloading the ticket list…' : 'This device is offline. Connect once to download the ticket list; after that it works offline.'}</p>
        {online && loadError && <Button variant="primary" size="lg" className="gate-btn--big" onClick={refresh}>Retry</Button>}
      </main>
    );
  }

  const gateOpen = !!manifest.event.gate_open;
  const days = maxDays(manifest);

  return (
    <main className="gate">
      <header className="gate-bar">
        <div className="gate-bar__title">
          <p className="label-tracked gate-eyebrow">Gate · staff</p>
          <h1>{manifest.event.title}</h1>
        </div>
        <div className="gate-bar__status" role="status" aria-live="polite">
          <span className={`gate-chip ${online ? 'gate-chip--ok' : 'gate-chip--warn'}`}>{online ? 'Online' : 'Offline'}</span>
          <span className="gate-chip">{syncing ? 'Syncing…' : syncedAt ? `Synced ${timeOf(syncedAt)}` : 'Never synced'}</span>
        </div>
      </header>

      <div className="gate-metrics">
        {counts && (
          <p className="gate-metric">
            <strong className="gate-metric__value mono tnum">{counts.checked_in?.toLocaleString('en-IN')}</strong>
            <span className="gate-metric__label">in of {counts.tickets_issued?.toLocaleString('en-IN')}</span>
            {pendingIn > 0 && <span className="gate-metric__note">{pendingIn} admitted here, not counted yet</span>}
          </p>
        )}
        <p className={`gate-metric ${pending ? 'gate-metric--waiting' : ''}`} role="status" aria-live="polite">
          <strong className="gate-metric__value mono tnum">{pending.toLocaleString('en-IN')}</strong>
          <span className="gate-metric__label">scan{pending === 1 ? '' : 's'} waiting to sync</span>
        </p>
      </div>

      {syncError && online && <p className="gate-note gate-note--warn">{syncError} Retrying.</p>}

      {!gateOpen && (
        <div className="gate-note gate-note--bad gate-closed" role="alert">
          <span className="gate-closed__icon" aria-hidden="true"><LockIcon size={24} /></span>
          <p><strong>The gate is closed.</strong> The organizer hasn&apos;t opened it, so scanning is paused.</p>
          <Button variant="secondary" onClick={refresh} isDisabled={!online}>Check again</Button>
        </div>
      )}

      {days > 1 && (
        <fieldset className="gate-days">
          <legend className="label-tracked">Day</legend>
          {Array.from({ length: days }, (_, i) => i + 1).map((d) => (
            <label key={d} className={`gate-day mono ${d === day ? 'gate-day--on' : ''}`}>
              <input type="radio" name="day" value={d} checked={d === day} onChange={() => { dayPicked.current = true; setDay(d); }} />
              {d}
            </label>
          ))}
        </fieldset>
      )}

      <div className="gate-stage">
        <Verdict verdict={verdict} />

        <div className="gate-stage__scan">
          <Camera onCode={handleCode} disabled={!gateOpen} />

          <form
            className="gate-manual"
            onSubmit={(e) => { e.preventDefault(); lastSeen.current = { code: null, at: 0 }; handleCode(manual); setManual(''); }}
          >
            <label htmlFor="gate-code" className="label-tracked">Type a ticket code</label>
            <div className="gate-manual__row">
              <input
                id="gate-code"
                className="gate-manual__input mono"
                value={manual}
                onChange={(e) => setManual(e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                disabled={!gateOpen}
              />
              <Button type="submit" variant="secondary" size="lg" className="gate-btn--big" isDisabled={!gateOpen || !manual.trim()}>Check</Button>
            </div>
          </form>

          {!online && (
            <p className="gate-signal">
              <IconWrapper size={16} aria-hidden="true"><path d={WIFI_OFF} /></IconWrapper>
              No signal. Scans are saved here and sync when it&apos;s back.
            </p>
          )}
        </div>
      </div>

      {(conflicts.length > 0 || alerts.length > 0) && (
        <section className="gate-panel" aria-labelledby="gate-attention">
          <h2 id="gate-attention" className="label-tracked">Needs attention</h2>
          <ul role="list">
            {conflicts.map((c) => (
              <li key={`c-${c.client_scan_id}`} className="gate-row gate-row--blocked">
                <span className="gate-row__mark" aria-hidden="true"><ResultIcon kind="blocked" size={18} /></span>
                <span className="gate-row__text">
                  Admitted here at {timeOf(c.scanned_at)}, but {c.outcome === 'duplicate' ? 'another gate scanned it first' : (c.reason || 'the server refused it')}.
                </span>
              </li>
            ))}
            {alerts.map((a) => {
              const kind = a.outcome === 'duplicate' ? 'repeat' : a.outcome === 'blocked' ? 'blocked' : 'invalid';
              return (
                <li key={`a-${a.client_scan_id}`} className={`gate-row gate-row--${kind}`}>
                  <span className="gate-row__mark" aria-hidden="true"><ResultIcon kind={kind} size={18} /></span>
                  <span className="gate-row__text">
                    {a.outcome === 'duplicate' ? 'Repeat scan' : a.outcome === 'blocked' ? 'Blocked ticket' : 'Invalid code'} at another gate, {timeOf(a.scanned_at)}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {history.length > 0 && (
        <section className="gate-panel" aria-labelledby="gate-recent">
          <h2 id="gate-recent" className="label-tracked">Recent</h2>
          <ul role="list">
            {history.map((h) => {
              const kind = kindOf(h);
              return (
                <li key={h.id} className={`gate-row gate-row--${kind}`}>
                  <span className="gate-row__mark" aria-hidden="true"><ResultIcon kind={kind} size={18} /></span>
                  <span className="gate-row__text">
                    <strong>{wordOf(h, kind)}</strong>
                    {RESULT[kind].say && <span className="gate-row__sub"> · {h.title}</span>}
                  </span>
                  <span className="gate-row__time mono">{timeOf(h.at)}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <footer className="gate-foot">
        <div className="gate-foot__actions">
          <Button variant="secondary" onClick={doSync} isDisabled={!online || syncing}>Sync now</Button>
          <Button variant="secondary" onClick={refresh} isDisabled={!online}>Refresh ticket list</Button>
          <Button variant="secondary" aria-pressed={sound} onClick={() => setSound((s) => !s)}>Sound {sound ? 'on' : 'off'}</Button>
          {auth?.token && <Button variant="ghost" className="gate-foot__forget" onClick={onForget}>Forget this link</Button>}
        </div>
        <p className="gate-foot__meta">
          List from {timeOf(manifest.generated_at)} · {manifest.ticket_count?.toLocaleString('en-IN')} tickets · device <span className="mono">{myDevice}</span>
        </p>
      </footer>
    </main>
  );
}
