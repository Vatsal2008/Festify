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

const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null);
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
        {!on && <p className="gate-cam__idle">Camera off</p>}
        {on && <span className="gate-cam__frame" aria-hidden="true" />}
      </div>
      {error && <p className="gate-note gate-note--bad" role="alert">{error}</p>}
      <button type="button" className="gate-btn gate-btn--primary" disabled={disabled} onClick={on ? stop : start}>
        {on ? 'Stop camera' : 'Start camera'}
      </button>
    </section>
  );
}

function Verdict({ verdict }) {
  if (!verdict) {
    return (
      <div className="gate-verdict gate-verdict--idle" role="status" aria-live="assertive">
        <p className="gate-verdict__title">Ready</p>
        <p className="gate-verdict__detail">Point the camera at a ticket QR.</p>
      </div>
    );
  }
  return (
    <div className={`gate-verdict gate-verdict--${verdict.tone}`} role="status" aria-live="assertive">
      <p className="gate-verdict__title">{verdict.title}</p>
      <p className="gate-verdict__detail">{verdict.detail}</p>
      {verdict.at && <p className="gate-verdict__meta">{timeOf(verdict.at)}</p>}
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
    return <main className="gate gate--state" aria-busy="true"><p>Opening the scanner…</p></main>;
  }
  if (auth === null) {
    return (
      <main className="gate gate--state">
        <h1>This scanner needs a gate link</h1>
        <p>Ask the organizer for this gate&apos;s link. If you&apos;re on the team, sign in and open the Gate page instead.</p>
        <Link className="gate-btn gate-btn--primary" to="/login">Sign in</Link>
      </main>
    );
  }
  if (authError) {
    return (
      <main className="gate gate--state" role="alert">
        <h1>This link no longer works</h1>
        <p>{authError}</p>
        {auth?.token && <button type="button" className="gate-btn" onClick={onForget}>Forget this link</button>}
      </main>
    );
  }
  if (!manifest) {
    return (
      <main className="gate gate--state" role="alert">
        <h1>No ticket list yet</h1>
        <p>{online ? loadError || 'Downloading the ticket list…' : 'This device is offline. Connect once to download the ticket list; after that it works offline.'}</p>
        {online && loadError && <button type="button" className="gate-btn gate-btn--primary" onClick={refresh}>Try again</button>}
      </main>
    );
  }

  const gateOpen = !!manifest.event.gate_open;
  const days = maxDays(manifest);

  return (
    <main className="gate">
      <header className="gate-bar">
        <div className="gate-bar__title">
          <p className="gate-eyebrow">Gate</p>
          <h1>{manifest.event.title}</h1>
        </div>
        <div className="gate-bar__status" role="status" aria-live="polite">
          <span className={`gate-chip ${online ? 'gate-chip--ok' : 'gate-chip--warn'}`}>{online ? 'Online' : 'Offline'}</span>
          <span className={`gate-chip ${pending ? 'gate-chip--warn' : ''}`}>{pending} unsynced</span>
          <span className="gate-chip">{syncing ? 'Syncing…' : syncedAt ? `Synced ${timeOf(syncedAt)}` : 'Never synced'}</span>
        </div>
      </header>

      {counts && (
        <p className="gate-counts">
          <strong>{counts.checked_in?.toLocaleString('en-IN')}</strong> in of {counts.tickets_issued?.toLocaleString('en-IN')}
          {pendingIn > 0 && <span> · {pendingIn} admitted here, not counted yet</span>}
        </p>
      )}

      {syncError && online && <p className="gate-note gate-note--warn">{syncError} Retrying.</p>}

      {!gateOpen && (
        <div className="gate-note gate-note--bad" role="alert">
          <p><strong>The gate is closed.</strong> The organizer hasn&apos;t opened it, so scanning is paused.</p>
          <button type="button" className="gate-btn" onClick={refresh} disabled={!online}>Check again</button>
        </div>
      )}

      {days > 1 && (
        <fieldset className="gate-days">
          <legend>Day</legend>
          {Array.from({ length: days }, (_, i) => i + 1).map((d) => (
            <label key={d} className={`gate-day ${d === day ? 'gate-day--on' : ''}`}>
              <input type="radio" name="day" value={d} checked={d === day} onChange={() => { dayPicked.current = true; setDay(d); }} />
              {d}
            </label>
          ))}
        </fieldset>
      )}

      <Verdict verdict={verdict} />

      <Camera onCode={handleCode} disabled={!gateOpen} />

      <form
        className="gate-manual"
        onSubmit={(e) => { e.preventDefault(); lastSeen.current = { code: null, at: 0 }; handleCode(manual); setManual(''); }}
      >
        <label htmlFor="gate-code">Type a ticket code</label>
        <div className="gate-manual__row">
          <input
            id="gate-code"
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={!gateOpen}
          />
          <button type="submit" className="gate-btn" disabled={!gateOpen || !manual.trim()}>Check</button>
        </div>
      </form>

      {(conflicts.length > 0 || alerts.length > 0) && (
        <section className="gate-panel" aria-labelledby="gate-attention">
          <h2 id="gate-attention">Needs attention</h2>
          <ul role="list">
            {conflicts.map((c) => (
              <li key={`c-${c.client_scan_id}`} className="gate-row gate-row--bad">
                Admitted here at {timeOf(c.scanned_at)}, but {c.outcome === 'duplicate' ? 'another gate scanned it first' : (c.reason || 'the server refused it')}.
              </li>
            ))}
            {alerts.map((a) => (
              <li key={`a-${a.client_scan_id}`} className="gate-row gate-row--warn">
                {a.outcome === 'duplicate' ? 'Repeat scan' : a.outcome === 'blocked' ? 'Blocked ticket' : 'Invalid code'} at another gate, {timeOf(a.scanned_at)}
              </li>
            ))}
          </ul>
        </section>
      )}

      {history.length > 0 && (
        <section className="gate-panel" aria-labelledby="gate-recent">
          <h2 id="gate-recent">Recent</h2>
          <ul role="list">
            {history.map((h) => (
              <li key={h.id} className={`gate-row gate-row--${h.tone}`}>
                <span>{h.title}</span>
                <span className="gate-row__time">{timeOf(h.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="gate-foot">
        <button type="button" className="gate-btn" onClick={doSync} disabled={!online || syncing}>Sync now</button>
        <button type="button" className="gate-btn" onClick={refresh} disabled={!online}>Refresh ticket list</button>
        <button type="button" className="gate-btn" aria-pressed={sound} onClick={() => setSound((s) => !s)}>Sound {sound ? 'on' : 'off'}</button>
        {auth?.token && <button type="button" className="gate-btn gate-btn--quiet" onClick={onForget}>Forget this link</button>}
        <p className="gate-foot__meta">
          List from {timeOf(manifest.generated_at)} · {manifest.ticket_count?.toLocaleString('en-IN')} tickets · device {myDevice}
        </p>
      </footer>
    </main>
  );
}
