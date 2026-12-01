// pages/organizer/dashboard/OrgDashboardPage.jsx — role-aware organizer home.
//
// One request (GET /org-groups/:id/dashboard) returns exactly what the
// caller's role may see, plus the permission list. This page renders what
// arrives and offers the actions those permissions allow; a security guard
// gets an events list and a way to the gate, and no money anywhere,
// because the server never sent any.
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { PageShell } from '@/components/layout';
import { orgDashboardApi } from '@/lib/api/endpoints';
import { P, ROLE_BLURB, ROLE_LABEL, can } from '@/lib/permissions';
import { CalendarIcon, PlusIcon, QrCodeIcon } from '@/components/icons/Icons';
import { Badge, Btn, Container, EmptyState, ErrorState, ListSkeleton, Segmented, Skel, StatTile } from '@/ui';
import TeamPanel from './TeamPanel';
import './dashboard.css';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const when = (dt) => { try { return format(new Date(dt), 'd MMM, h:mm a'); } catch { return '—'; } };
const STATUS_TONE = { live: 'live', on_sale: 'live', early_access: 'live', ongoing: 'live', sold_out: 'bad', draft: undefined, pending: 'warn', completed: undefined, cancelled: 'bad', postponed: 'warn' };

function EventRow({ orgId, event, permissions }) {
  const ops = `/org/${orgId}/events/${event.id}/ops`;
  const showSold = event.tickets_sold !== undefined;
  const showRevenue = event.revenue !== undefined;
  return (
    <tr>
      <td className="fx-cell-main">
        <Link to={ops} className="dash-event-link">{event.title}</Link>
      </td>
      <td data-label="When"><CalendarIcon size={13} /> {when(event.starts_at)}</td>
      <td data-label="Status"><Badge tone={STATUS_TONE[event.status]}>{event.status.replace('_', ' ')}</Badge></td>
      {showSold && <td data-label="Sold">{event.tickets_sold}{event.capacity ? ` / ${event.capacity}` : ''}</td>}
      {showRevenue && <td data-label="Revenue">{inr(event.revenue)}</td>}
      <td className="dash-actions">
        {can(permissions, P.VIEW_ATTENDEES) && <Btn size="sm" variant="ghost" to={ops}>Live</Btn>}
        {!can(permissions, P.VIEW_ATTENDEES) && can(permissions, P.SCAN) && (
          <Btn size="sm" variant="ghost" to={`${ops}?tab=gate`}><QrCodeIcon size={14} /> Gate</Btn>
        )}
        {can(permissions, P.MANAGE_EVENTS) && <Btn size="sm" variant="quiet" to={`/org/${orgId}/events/${event.id}/manage`}>Manage</Btn>}
      </td>
    </tr>
  );
}

function Overview({ orgId, data }) {
  const { permissions } = data;
  const sales = data.sales?.available ? data.sales : null;
  const showSold = data.events.some((e) => e.tickets_sold !== undefined);
  const showRevenue = data.events.some((e) => e.revenue !== undefined);

  return (
    <div className="fx-stack" style={{ '--fx-gap': '28px' }}>
      <div className="fx-grid fx-grid--stats">
        <StatTile label="Upcoming" value={data.counts.upcoming} hint={`${data.counts.total} events in total`} />
        {sales && <StatTile label="Tickets sold" value={sales.tickets_sold.toLocaleString('en-IN')} />}
        {sales && <StatTile label="Gross revenue" value={inr(sales.gross_revenue)} />}
        {data.payouts && <StatTile label="Payout pending" value={inr(data.payouts.simulated_pending)} hint="Simulated — Razorpay Route is not enabled" />}
        {data.pending && <StatTile label="Needs attention" value={data.pending.bulk_requests + data.pending.events_awaiting_approval}
          hint={`${data.pending.bulk_requests} bulk · ${data.pending.events_awaiting_approval} awaiting approval`} />}
      </div>
      {data.sales && !data.sales.available && (
        <p className="fx-muted" role="status">Sales figures are unavailable right now (the database function is missing — see migration 0009).</p>
      )}

      <section aria-labelledby="events-h">
        <div className="fx-sec-head">
          <h2 className="fx-h2" id="events-h">Events</h2>
          {can(permissions, P.MANAGE_EVENTS) && (
            <Btn variant="primary" size="sm" to={`/org/${orgId}/events/new`}><PlusIcon size={16} /> New event</Btn>
          )}
        </div>
        {data.events.length === 0 ? (
          <EmptyState icon={<CalendarIcon size={24} />} title="No events yet"
            action={can(permissions, P.MANAGE_EVENTS) && <Btn variant="primary" to={`/org/${orgId}/events/new`}>Create your first event</Btn>}>
            {can(permissions, P.MANAGE_EVENTS) ? 'Publish an event and it will appear here with live sales and check-ins.' : 'Events your organizer publishes will appear here.'}
          </EmptyState>
        ) : (
          <table className="fx-table">
            <thead>
              <tr>
                <th>Event</th><th>When</th><th>Status</th>
                {showSold && <th>Sold</th>}{showRevenue && <th>Revenue</th>}<th><span className="fx-sr">Actions</span></th>
              </tr>
            </thead>
            <tbody>{data.events.map((e) => <EventRow key={e.id} orgId={orgId} event={e} permissions={permissions} />)}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}

export default function OrgDashboardPage() {
  const { orgId } = useParams();
  const [params, setParams] = useSearchParams();
  const query = useQuery({
    queryKey: ['org', orgId, 'dashboard'],
    queryFn: () => orgDashboardApi.dashboard(orgId),
    staleTime: 15_000,
  });

  const data = query.data;
  const tabs = [{ id: 'overview', label: 'Overview' }];
  if (can(data?.permissions, P.MANAGE_EVENTS)) tabs.push({ id: 'team', label: 'Team' });
  const tab = tabs.some((t) => t.id === params.get('tab')) ? params.get('tab') : 'overview';

  return (
    <PageShell>
      <div className="fx-page">
        <Container>
          <header className="dash-head">
            <div className="fx-stack" style={{ '--fx-gap': '8px' }}>
              <p className="fx-eyebrow">Organizer dashboard</p>
              {query.isPending ? <Skel w="55%" h={34} /> : <h1 className="fx-h1">{data?.org?.name ?? 'Organizer'}</h1>}
              {data && (
                <p className="fx-muted" style={{ margin: 0 }}>
                  <Badge tone="info">{ROLE_LABEL[data.role] || data.role}</Badge>{' '}
                  <span>{ROLE_BLURB[data.role]}</span>
                </p>
              )}
            </div>
            {tabs.length > 1 && (
              <Segmented tabs label="Dashboard sections" options={tabs} value={tab}
                onChange={(t) => setParams(t === 'overview' ? {} : { tab: t }, { replace: true })} />
            )}
          </header>

          {query.isError ? (
            <ErrorState error={query.error} onRetry={() => query.refetch()} />
          ) : query.isPending ? (
            <div className="fx-stack" style={{ '--fx-gap': '24px' }}>
              <div className="fx-grid fx-grid--stats">{[0, 1, 2, 3].map((i) => <StatTile key={i} loading label="" />)}</div>
              <ListSkeleton rows={4} height={56} />
            </div>
          ) : tab === 'team' ? (
            <TeamPanel orgId={orgId} permissions={data.permissions} />
          ) : (
            <Overview orgId={orgId} data={data} />
          )}
        </Container>
      </div>
    </PageShell>
  );
}
