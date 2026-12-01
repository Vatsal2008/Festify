// LivePanel — check-in counters and the duplicate / fraud alert list,
// pushed from the server as scans arrive from any gate, online or synced
// later from offline.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNowStrict } from 'date-fns';
import { orgDashboardApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { useToast } from '@/store/uiStore';
import { useLiveCheckins } from '@/lib/live';
import { P, can } from '@/lib/permissions';
import { AlertTriangleIcon, CheckIcon } from '@/components/icons/Icons';
import { Badge, Btn, EmptyState, ErrorState, ListSkeleton, StatTile } from '@/ui';

const KIND = {
  duplicate: { label: 'Duplicate scan', tone: 'warn' },
  forged: { label: 'Forged QR', tone: 'bad' },
  blocked: { label: 'Blocked ticket', tone: 'bad' },
  wrong_event: { label: 'Wrong event', tone: 'warn' },
  invalid: { label: 'Invalid', tone: 'warn' },
};

function ago(dt) {
  try { return `${formatDistanceToNowStrict(new Date(dt))} ago`; } catch { return ''; }
}

function Connection({ status }) {
  const map = {
    connecting: ['Connecting…', undefined],
    live: ['Live', 'live'],
    reconnecting: ['Reconnecting…', 'warn'],
    polling: ['Updating every 10s', 'info'],
    forbidden: ['No access', 'bad'],
  };
  const [label, tone] = map[status] ?? map.connecting;
  return <Badge tone={tone}><span className={`fx-dot ${status === 'live' ? 'fx-dot--pulse' : ''}`} aria-hidden="true" /> {label}</Badge>;
}

export default function LivePanel({ eventId, permissions }) {
  const { data, status, error } = useLiveCheckins(eventId);
  const qc = useQueryClient();
  const toast = useToast();
  const canAck = can(permissions, P.CHECKIN_SUPPORT);

  const ack = useMutation({
    mutationFn: (id) => orgDashboardApi.ackAlert(eventId, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['events', eventId] }),
    onError: (e) => toast.error(apiError(e)),
  });

  if (!data) {
    if (status === 'forbidden') return <ErrorState error={error} title="You can’t see check-ins for this event" />;
    return (
      <div className="fx-stack" style={{ '--fx-gap': '20px' }}>
        <div className="fx-grid fx-grid--stats">{[0, 1, 2, 3].map((i) => <StatTile key={i} loading label="" />)}</div>
        <ListSkeleton rows={3} />
      </div>
    );
  }

  const pct = data.tickets_issued ? Math.round((data.checked_in / data.tickets_issued) * 100) : 0;
  // After the optimistic ack the stream will drop the alert on its own; hide
  // it right away so the click feels instant.
  const alerts = data.alerts.filter((a) => !(ack.isPending && ack.variables === a.id));

  return (
    <div className="fx-stack" style={{ '--fx-gap': '28px' }}>
      <div className="fx-spread">
        <Connection status={status} />
        <span className="fx-muted" style={{ fontSize: 'var(--fx-text-small)' }}>
          {data.last_scan_at ? `Last scan ${ago(data.last_scan_at)}` : 'No scans yet'}
        </span>
      </div>

      <div className="fx-grid fx-grid--stats">
        <StatTile label="Checked in" value={data.checked_in.toLocaleString('en-IN')} hint={`${pct}% of tickets`} />
        <StatTile label="Still to come" value={data.remaining.toLocaleString('en-IN')} />
        <StatTile label="Tickets" value={data.tickets_issued.toLocaleString('en-IN')} />
        <StatTile label="Gates online" value={`${data.gates_online} / ${data.gates_total}`} hint={data.gate_open ? 'Gate is open' : 'Gate is closed'} />
      </div>
      <div className="fx-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Check-in progress">
        <i style={{ width: `${pct}%` }} />
      </div>

      <section aria-labelledby="alerts-h">
        <div className="fx-sec-head">
          <h2 className="fx-h2" id="alerts-h">
            Alerts {alerts.length > 0 && <Badge tone="bad">{alerts.length}</Badge>}
          </h2>
        </div>
        {alerts.length === 0 ? (
          <EmptyState icon={<CheckIcon size={24} />} title="No alerts">
            Duplicate scans, forged codes and blocked tickets show up here the moment a gate reports them.
          </EmptyState>
        ) : (
          <ul className="fx-list-reset fx-stack" style={{ '--fx-gap': '10px' }}>
            {alerts.map((a) => {
              const k = KIND[a.kind] ?? KIND.invalid;
              return (
                <li key={a.id} className="fx-card dash-alert">
                  <AlertTriangleIcon size={20} />
                  <div className="fx-grow">
                    <p className="fx-h3"><Badge tone={k.tone}>{k.label}</Badge>{a.gate ? ` · ${a.gate}` : ''}</p>
                    <p className="fx-muted" style={{ margin: '4px 0 0', fontSize: 'var(--fx-text-small)' }}>{a.detail} · {ago(a.scanned_at || a.created_at)}</p>
                  </div>
                  {canAck && <Btn size="sm" variant="ghost" onClick={() => ack.mutate(a.id)}>Dismiss</Btn>}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {data.by_gate.length > 0 && (
        <section aria-labelledby="gates-h">
          <div className="fx-sec-head"><h2 className="fx-h2" id="gates-h">By gate</h2></div>
          <ul className="fx-list-reset fx-stack" style={{ '--fx-gap': '8px' }}>
            {data.by_gate.map((g) => (
              <li key={g.gate} className="fx-card dash-gate-row">
                <span className="fx-h3">{g.gate}</span>
                <span className="fx-stat__value" style={{ fontSize: '1.4rem' }}>{g.count}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
