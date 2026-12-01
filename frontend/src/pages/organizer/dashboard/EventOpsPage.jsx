// pages/organizer/dashboard/EventOpsPage.jsx — everything about running one
// event on the day: live check-ins, who is coming, the gate, and sales.
// Tabs appear only for what the caller's role allows.
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { PageShell } from '@/components/layout';
import { useAuth } from '@/lib/auth/AuthContext';
import { eventsApi } from '@/lib/api/endpoints';
import { P, can } from '@/lib/permissions';
import { ArrowLeftIcon } from '@/components/icons/Icons';
import { Container, ErrorState, Segmented, Skel } from '@/ui';
import LivePanel from './LivePanel';
import AttendeesPanel from './AttendeesPanel';
import GatePanel from './GatePanel';
import SalesPanel from './SalesPanel';
import './dashboard.css';

export default function EventOpsPage() {
  const { orgId, eventId } = useParams();
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const permissions = user?.org_memberships?.find((m) => m.org_id === orgId)?.permissions ?? [];

  const event = useQuery({ queryKey: ['events', eventId, 'ops-head'], queryFn: () => eventsApi.get(eventId), staleTime: 60_000 });

  const tabs = [
    can(permissions, P.VIEW_ATTENDEES) && { id: 'live', label: 'Live' },
    can(permissions, P.VIEW_ATTENDEES) && { id: 'attendees', label: 'Attendees' },
    (can(permissions, P.SCAN) || can(permissions, P.MANAGE_GATE)) && { id: 'gate', label: 'Gate' },
    can(permissions, P.VIEW_SALES) && { id: 'sales', label: 'Sales' },
  ].filter(Boolean);
  const wanted = params.get('tab');
  const tab = tabs.find((t) => t.id === wanted)?.id ?? tabs[0]?.id;

  const ev = event.data;
  let when = '';
  try { when = ev ? format(new Date(ev.start_date), 'EEE d MMM, h:mm a') : ''; } catch { /* leave blank */ }

  return (
    <PageShell>
      <div className="fx-page">
        <Container>
          <header className="dash-head">
            <div className="fx-stack" style={{ '--fx-gap': '8px' }}>
              <Link to={`/org/${orgId}/dashboard`} className="dash-back"><ArrowLeftIcon size={14} /> Dashboard</Link>
              {event.isPending ? <Skel w="60%" h={34} /> : <h1 className="fx-h1">{ev?.title ?? 'Event'}</h1>}
              {ev && <p className="fx-muted" style={{ margin: 0 }}>{when}{ev.venue ? ` · ${ev.venue}` : ''}</p>}
            </div>
            {tabs.length > 1 && (
              <Segmented tabs label="Event sections" options={tabs} value={tab}
                onChange={(t) => setParams({ tab: t }, { replace: true })} />
            )}
          </header>

          {event.isError && <ErrorState error={event.error} onRetry={() => event.refetch()} />}
          {!event.isError && tab === 'live' && <LivePanel eventId={eventId} permissions={permissions} />}
          {!event.isError && tab === 'attendees' && <AttendeesPanel eventId={eventId} />}
          {!event.isError && tab === 'gate' && <GatePanel eventId={eventId} permissions={permissions} />}
          {!event.isError && tab === 'sales' && <SalesPanel eventId={eventId} />}
        </Container>
      </div>
    </PageShell>
  );
}
