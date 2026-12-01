// pages/gate/GatePage.jsx — the security gate scanner.
//
// No account. A security guard opens a link (or types a PIN), the phone
// downloads the ticket list once, and from then on it scans with no
// network at all: every QR is verified on the device against the public
// key, and the scans queue up and sync when the connection returns.
//
// Built for one-handed use in the dark: black ground, a viewfinder that
// fills the screen, a result panel that is unmistakable from an arm's
// length (green / amber / red, big type, a buzz), 44px+ targets.
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Btn, Skel } from '@/ui';
import { OUTCOME } from './decide';
import { useGateEngine } from './engine';
import Camera from './Camera';
import './gate.css';

const TONE = {
  [OUTCOME.ADMIT]: { cls: 'ok', glyph: '✓' },
  [OUTCOME.WARN]: { cls: 'ok', glyph: '✓' },
  [OUTCOME.DUPLICATE]: { cls: 'dup', glyph: '!' },
  [OUTCOME.DENY]: { cls: 'no', glyph: '✕' },
};

/** Registers the offline shell and tells the worker which files this page used. */
function useOfflineShell() {
  useEffect(() => {
    const link = document.createElement('link');
    link.rel = 'manifest'; link.href = '/gate.webmanifest';
    document.head.appendChild(link);
    const theme = document.querySelector('meta[name="theme-color"]');
    const previous = theme?.getAttribute('content');
    theme?.setAttribute('content', '#000000');

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/gate-sw.js', { scope: '/gate' })
        .then(() => navigator.serviceWorker.ready)
        .then((reg) => {
          // The first visit loads its files before the worker controls the
          // page, so hand it the list to keep for next time.
          const urls = performance.getEntriesByType('resource')
            .map((r) => r.name).filter((u) => u.startsWith(window.location.origin) && /\/assets\//.test(u));
          reg.active?.postMessage({ type: 'precache', urls });
        })
        .catch(() => { /* the scanner still works online without it */ });
    }
    return () => { link.remove(); if (previous) theme?.setAttribute('content', previous); };
  }, []);
}

function beep(ok) {
  try {
    const ctx = (beep.ctx ||= new (window.AudioContext || window.webkitAudioContext)());
    const osc = ctx.createOscillator(); const gain = ctx.createGain();
    osc.frequency.value = ok ? 880 : 220; osc.type = ok ? 'sine' : 'square';
    gain.gain.value = 0.08;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + (ok ? 0.12 : 0.28));
  } catch { /* audio is a nicety */ }
}

function SignIn({ engine, hasEvent }) {
  const [mode, setMode] = useState('pin');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    await engine.signIn(mode === 'pin' ? { pin: value.trim() } : { token: value.trim() });
    setBusy(false);
  };
  return (
    <main className="gate gate--center">
      <form className="gate-card" onSubmit={submit}>
        <p className="gate-eyebrow">Festify gate scanner</p>
        <h1>Sign in to scan</h1>
        <p className="gate-muted">
          {hasEvent
            ? 'Open the link your organizer sent you, or enter the PIN. You only need a connection for this step.'
            : 'Open the gate link your organizer sent you.'}
        </p>
        {hasEvent && (
          <>
            <div className="gate-seg" role="group" aria-label="Sign-in method">
              <button type="button" aria-pressed={mode === 'pin'} onClick={() => { setMode('pin'); setValue(''); }}>PIN</button>
              <button type="button" aria-pressed={mode === 'token'} onClick={() => { setMode('token'); setValue(''); }}>Link code</button>
            </div>
            <input
              className="gate-input" autoFocus autoComplete="one-time-code" spellCheck={false}
              inputMode={mode === 'pin' ? 'numeric' : 'text'} value={value} onChange={(e) => setValue(e.target.value)}
              placeholder={mode === 'pin' ? '8-digit PIN' : 'Paste the code from your link'}
              aria-label={mode === 'pin' ? 'PIN' : 'Link code'}
            />
            {engine.error && <p className="gate-error" role="alert">{engine.error}</p>}
            <Btn type="submit" variant="live" size="lg" block loading={busy}>Start scanning</Btn>
          </>
        )}
      </form>
    </main>
  );
}

function Result({ decision, onDismiss }) {
  const tone = TONE[decision.outcome] ?? TONE[OUTCOME.DENY];
  const tier = decision.listed?.tier || decision.ticket?.tier;
  return (
    <button type="button" className={`gate-result gate-result--${tone.cls}`} onClick={onDismiss} role="alert" aria-live="assertive">
      <span className="gate-result__glyph" aria-hidden="true">{tone.glyph}</span>
      <span className="gate-result__title">{decision.title}</span>
      {decision.listed?.name && <span className="gate-result__name">{decision.listed.name}</span>}
      {(tier || decision.day > 1) && <span className="gate-result__meta">{tier}{decision.day > 1 ? ` · Day ${decision.day}` : ''}</span>}
      {decision.detail && <span className="gate-result__detail">{decision.detail}</span>}
      <span className="gate-result__hint">Tap to scan the next ticket</span>
    </button>
  );
}

function Scanner({ engine }) {
  const [decision, setDecision] = useState(null);
  const [manual, setManual] = useState('');
  const [showNotices, setShowNotices] = useState(false);
  const timer = useRef();

  const show = (d) => {
    if (!d) return;
    setDecision(d);
    const good = d.outcome === OUTCOME.ADMIT || d.outcome === OUTCOME.WARN;
    navigator.vibrate?.(good ? 60 : [140, 70, 140]);
    beep(good);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDecision(null), good ? 2200 : 4500);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const onCode = async (code) => show(await engine.scan(code));
  const submitManual = async (e) => {
    e.preventDefault();
    if (manual.trim().length < 6) return;
    show(await engine.manualCode(manual));
    setManual('');
  };

  const { event, online, reachable, pending, admitted, ticketCount, gateOpen, skewSeconds, notices, syncing } = engine;
  const skewMin = Math.abs(Math.round(skewSeconds / 60));
  const status = !online || !reachable ? { cls: 'off', text: online ? 'Server unreachable — scanning offline' : 'Offline — scanning from this phone' } : { cls: 'on', text: 'Online' };

  return (
    <main className="gate gate--scan">
      <header className="gate-bar">
        <div className="gate-bar__title">
          <strong>{event?.title ?? 'Event'}</strong>
          <span>{engine.session?.label}</span>
        </div>
        <span className={`gate-pill gate-pill--${status.cls}`} title={status.text}>
          <i aria-hidden="true" /> {status.cls === 'on' ? 'Online' : 'Offline'}
        </span>
      </header>

      {status.cls === 'off' && <p className="gate-banner gate-banner--info" role="status">{status.text}. Scans are saved and will sync automatically.</p>}
      {reachable && gateOpen === false && <p className="gate-banner gate-banner--warn" role="status">The gate is closed — ask the organizer to open it.</p>}
      {skewMin >= 2 && <p className="gate-banner gate-banner--warn" role="status">This phone&apos;s clock is {skewMin} min off. Fix the date &amp; time — it affects who counts as first in.</p>}

      <div className="gate-stage">
        <Camera onCode={onCode} paused={!!decision} />
        {decision && <Result decision={decision} onDismiss={() => setDecision(null)} />}
      </div>

      <section className="gate-stats" aria-label="Scanner status">
        <div><b>{admitted}</b><span>Admitted</span></div>
        <div><b>{ticketCount}</b><span>Tickets</span></div>
        <button type="button" onClick={engine.syncNow} disabled={syncing || (!pending && !notices.length)} aria-label={`${pending} scans waiting to sync. Tap to sync now.`}>
          <b className={pending ? 'gate-warn' : ''}>{pending}</b><span>{syncing ? 'Syncing…' : 'To sync'}</span>
        </button>
      </section>

      {notices.length > 0 && (
        <button type="button" className="gate-banner gate-banner--warn gate-banner--btn" onClick={() => setShowNotices((s) => !s)} aria-expanded={showNotices}>
          {notices.length} scan{notices.length === 1 ? ' was' : 's were'} flagged when syncing — {showNotices ? 'hide' : 'show'}
        </button>
      )}
      {showNotices && (
        <ul className="gate-notices">
          {notices.map((n) => (
            <li key={n.id}><b>{n.kind.replace('_', ' ')}</b> {n.detail} <small>{new Date(n.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</small></li>
          ))}
          <li><button type="button" className="gate-link" onClick={() => { engine.dismissNotices(); setShowNotices(false); }}>Clear</button></li>
        </ul>
      )}

      <form className="gate-manual" onSubmit={submitManual}>
        <label htmlFor="manual-code" className="gate-sr">Booking code</label>
        <input id="manual-code" className="gate-input" value={manual} onChange={(e) => setManual(e.target.value)}
          placeholder="Or type a booking code" autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={32} />
        <Btn type="submit" variant="ghost" disabled={manual.trim().length < 6}>Check</Btn>
      </form>

      <footer className="gate-foot">
        <span>Last sync {engine.lastSyncAt ? new Date(engine.lastSyncAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—'}</span>
        <button type="button" className="gate-link" onClick={engine.reloadList} disabled={!reachable}>Refresh list</button>
        <button type="button" className="gate-link" onClick={() => { if (!pending || window.confirm(`${pending} scans haven't synced. Sign out anyway? They stay on this phone.`)) engine.signOut(); }}>Sign out</button>
      </footer>
    </main>
  );
}

export default function GatePage() {
  const { eventId } = useParams();
  useOfflineShell();

  if (!eventId) {
    return (
      <main className="gate gate--center">
        <div className="gate-card">
          <p className="gate-eyebrow">Festify gate scanner</p>
          <h1>Open your gate link</h1>
          <p className="gate-muted">Your organizer sends each gate its own link. Open that link on this phone to start scanning — no account needed.</p>
          <Link to="/" className="gate-link">Back to Festify</Link>
        </div>
      </main>
    );
  }
  return <GateRoot eventId={eventId} />;
}

function GateRoot({ eventId }) {
  const engine = useGateEngine(eventId);

  if (engine.phase === 'boot') return <main className="gate gate--center"><Skel w={220} h={20} /></main>;
  if (engine.phase === 'signin') return <SignIn engine={engine} hasEvent />;
  if (engine.phase === 'loading') {
    return (
      <main className="gate gate--center">
        <div className="gate-card" role="status">
          <h1>Getting the ticket list…</h1>
          <p className="gate-muted">
            {engine.progress ? `${engine.progress.loaded.toLocaleString('en-IN')} tickets downloaded` : 'Connecting…'}
          </p>
          {engine.error && <p className="gate-error" role="alert">{engine.error}</p>}
          {engine.error && <Btn variant="live" onClick={() => window.location.reload()}>Try again</Btn>}
        </div>
      </main>
    );
  }
  if (engine.phase === 'blocked') {
    return (
      <main className="gate gate--center">
        <div className="gate-card" role="alert">
          <h1>This gate link has stopped working</h1>
          <p className="gate-muted">{engine.error}</p>
          <p className="gate-muted">Scans already on this phone are kept and will sync once you sign in with a current link.</p>
          <Btn variant="live" onClick={engine.signOut}>Sign in again</Btn>
        </div>
      </main>
    );
  }
  return <Scanner engine={engine} />;
}
