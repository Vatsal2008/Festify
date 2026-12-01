// GatePanel — control the gate and hand out scanner links.
//
// Managers (and owners) release QR codes, open and close the gate, and
// generate a link per physical gate. Each link is a random token that works
// on the scanner page for this one event only; it is shown once, here, and
// can be revoked at any moment.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNowStrict } from 'date-fns';
import { gateApi, orgDashboardApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { useToast } from '@/store/uiStore';
import { P, can } from '@/lib/permissions';
import { QrCodeIcon, ShieldIcon } from '@/components/icons/Icons';
import { Badge, Btn, DataState, EmptyState, ListSkeleton, Sheet } from '@/ui';

const ago = (dt) => { try { return `${formatDistanceToNowStrict(new Date(dt))} ago`; } catch { return 'never'; } };
const STATE_TONE = { active: 'ok', revoked: 'bad', expired: undefined };

function useCopy() {
  const toast = useToast();
  return async (text, what) => {
    try { await navigator.clipboard.writeText(text); toast.success(`${what} copied`); }
    catch { toast.error('Could not copy — select it and copy by hand.'); }
  };
}

function GateControls({ eventId }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['events', eventId, 'gate'];
  const query = useQuery({ queryKey: key, queryFn: () => gateApi.status(eventId), staleTime: 10_000 });
  const run = (fn, ok) => useMutation({ // eslint-disable-line react-hooks/rules-of-hooks
    mutationFn: fn,
    onSuccess: (data) => { qc.setQueryData(key, (old) => ({ ...old, ...data })); toast.success(ok); },
    onError: (e) => toast.error(apiError(e)),
  });
  const reveal = run(() => gateApi.revealQr(eventId), 'QR codes released');
  const hide = run(() => gateApi.hideQr(eventId), 'QR codes hidden');
  const open = run(() => gateApi.open(eventId), 'Gate open');
  const close = run(() => gateApi.close(eventId), 'Gate closed');

  return (
    <DataState query={query} skeleton={<ListSkeleton rows={2} height={72} />}>
      {(g) => (
        <div className="fx-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
          <div className="fx-card fx-stack" style={{ '--fx-gap': '10px' }}>
            <span className="fx-eyebrow">QR codes</span>
            <p className="fx-h3">{g.qr_revealed ? 'Released to ticket holders' : 'Hidden from ticket holders'}</p>
            <p className="fx-muted" style={{ margin: 0, fontSize: 'var(--fx-text-small)' }}>
              Release them shortly before doors open so a screenshot has little time to travel.
            </p>
            <div>
              {g.qr_revealed
                ? <Btn variant="ghost" size="sm" loading={hide.isPending} onClick={() => hide.mutate()}>Hide codes</Btn>
                : <Btn variant="electric" size="sm" loading={reveal.isPending} onClick={() => reveal.mutate()}>Release codes</Btn>}
            </div>
          </div>
          <div className="fx-card fx-stack" style={{ '--fx-gap': '10px' }}>
            <span className="fx-eyebrow">Gate</span>
            <p className="fx-h3">{g.gate_open ? 'Open — accepting scans' : 'Closed'}</p>
            <p className="fx-muted" style={{ margin: 0, fontSize: 'var(--fx-text-small)' }}>
              {g.checked_in} of {g.tickets_issued} checked in. Offline scanners keep working either way.
            </p>
            <div>
              {g.gate_open
                ? <Btn variant="ghost" size="sm" loading={close.isPending} onClick={() => close.mutate()}>Close gate</Btn>
                : <Btn variant="live" size="sm" loading={open.isPending} onClick={() => open.mutate()}>Open gate</Btn>}
            </div>
          </div>
        </div>
      )}
    </DataState>
  );
}

function NewLinkSheet({ eventId, created, onClose }) {
  const copy = useCopy();
  if (!created) return null;
  const url = `${window.location.origin}/gate/${eventId}#t=${created.token}`;
  const share = async () => {
    try { await navigator.share({ title: `Festify gate: ${created.label || 'scanner'}`, url }); } catch { /* cancelled */ }
  };
  return (
    <Sheet open onClose={onClose} title="Gate link created">
      <div className="fx-stack" style={{ '--fx-gap': '14px' }}>
        <p className="fx-muted" style={{ margin: 0 }}>
          This is the only time the link and PIN are shown. Send it to whoever is on this gate — they don&apos;t need an account.
        </p>
        <div>
          <span className="fx-eyebrow">Link</span>
          <input className="fx-field" readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Gate link" style={{ marginTop: 6 }} />
          <div className="fx-row" style={{ marginTop: 8 }}>
            <Btn size="sm" variant="electric" onClick={() => copy(url, 'Link')}>Copy link</Btn>
            {navigator.share && <Btn size="sm" variant="ghost" onClick={share}>Share…</Btn>}
          </div>
        </div>
        {created.pin && (
          <div>
            <span className="fx-eyebrow">PIN (if they can&apos;t open the link)</span>
            <p className="dash-pin" aria-label={`PIN ${created.pin.split('').join(' ')}`}>{created.pin}</p>
            <Btn size="sm" variant="ghost" onClick={() => copy(created.pin, 'PIN')}>Copy PIN</Btn>
          </div>
        )}
        <Btn variant="primary" block onClick={onClose}>Done</Btn>
      </div>
    </Sheet>
  );
}

function GateLinks({ eventId }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['events', eventId, 'gate-links'];
  const query = useQuery({ queryKey: key, queryFn: () => orgDashboardApi.gateLinks(eventId), staleTime: 10_000 });
  const [label, setLabel] = useState('');
  const [withPin, setWithPin] = useState(true);
  const [created, setCreated] = useState(null);

  const create = useMutation({
    mutationFn: () => orgDashboardApi.createGateLink(eventId, { label: label.trim() || undefined, with_pin: withPin }),
    onSuccess: (data) => { setCreated(data); setLabel(''); qc.invalidateQueries({ queryKey: key }); },
    onError: (e) => toast.error(apiError(e)),
  });
  const revoke = useMutation({
    mutationFn: (id) => orgDashboardApi.revokeGateLink(eventId, id),
    onSuccess: () => { toast.success('Link revoked — it stops working immediately'); qc.invalidateQueries({ queryKey: key }); },
    onError: (e) => toast.error(apiError(e)),
  });

  return (
    <section className="fx-stack" style={{ '--fx-gap': '16px' }} aria-labelledby="links-h">
      <div className="fx-sec-head" style={{ marginBottom: 0 }}><h2 className="fx-h2" id="links-h">Scanner links</h2></div>

      <form className="fx-card fx-stack" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <div className="dash-form">
          <label className="fx-grow">
            <span className="fx-sr">Gate name</span>
            <input className="fx-field" placeholder="Gate name, e.g. North entrance" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <Btn type="submit" variant="primary" loading={create.isPending}><QrCodeIcon size={16} /> Create link</Btn>
        </div>
        <label className="dash-check">
          <input type="checkbox" checked={withPin} onChange={(e) => setWithPin(e.target.checked)} /> Also create an 8-digit PIN
        </label>
      </form>

      <DataState
        query={query}
        skeleton={<ListSkeleton rows={2} height={64} />}
        empty={<EmptyState icon={<ShieldIcon size={24} />} title="No scanner links yet">Create one for each gate. Security staff open it on their phone — no sign-in.</EmptyState>}
      >
        {(links) => (
          <ul className="fx-list-reset fx-stack" style={{ '--fx-gap': '10px' }}>
            {links.map((l) => (
              <li key={l.id} className="fx-card dash-member">
                <div className="fx-grow">
                  <p className="fx-h3">{l.label || 'Unnamed gate'} <Badge tone={STATE_TONE[l.state]}>{l.state}</Badge></p>
                  <p className="fx-muted" style={{ margin: '4px 0 0', fontSize: 'var(--fx-text-small)' }}>
                    {l.last_used_at ? `Used ${ago(l.last_used_at)}` : 'Not used yet'} · {l.use_count} sessions{l.has_pin ? ' · PIN' : ''}
                  </p>
                </div>
                {l.state === 'active' && (
                  <Btn size="sm" variant="ghost" disabled={revoke.isPending}
                    onClick={() => { if (window.confirm(`Revoke “${l.label || 'this gate'}”? Anyone using it is signed out at once.`)) revoke.mutate(l.id); }}>
                    Revoke
                  </Btn>
                )}
              </li>
            ))}
          </ul>
        )}
      </DataState>

      <NewLinkSheet eventId={eventId} created={created} onClose={() => setCreated(null)} />
    </section>
  );
}

export default function GatePanel({ eventId, permissions }) {
  if (!can(permissions, P.MANAGE_GATE)) {
    return (
      <EmptyState icon={<QrCodeIcon size={24} />} title="Open the scanner"
        action={<Btn variant="primary" size="lg" to={`/gate/${eventId}`}>Open scanner</Btn>}>
        Scanning uses a link from your manager — no sign-in needed. If you have one, open it; otherwise ask a manager to create a scanner link for your gate.
      </EmptyState>
    );
  }
  return (
    <div className="fx-stack" style={{ '--fx-gap': '32px' }}>
      <GateControls eventId={eventId} />
      <GateLinks eventId={eventId} />
    </div>
  );
}
