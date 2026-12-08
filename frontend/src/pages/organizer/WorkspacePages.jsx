// pages/organizer/WorkspacePages.jsx — the organizer workspace (/org/:orgId/*).
//
// Each page asks the member's capabilities (from /auth/my-roles) what to
// show. That is presentation only: the API enforces the same names and
// refuses anything a hidden button would have sent.
import { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { DashboardShell } from '@/components/layout';
import { NeedsCapability } from '@/components/layout/OrgShell';
import { EventStateChip } from '@/components/domain';
import Button from '@/components/primitives/Button';
import { Skeleton } from '@/components/primitives/Primitives';
import { gateApi, gateLinksApi, orgsApi } from '@/lib/api/endpoints';
import { errorInfo, tokenStore } from '@/lib/api/client';
import { subscribe } from '@/lib/sse';
import { CAPS, ROLE_LABELS, organizerHome, useMyOrgs, useOrgAccess, useWorkspacePrefs } from '@/lib/workspace';
import { queryKeys } from '@/constants/queryKeys';
import { useToast } from '@/store/uiStore';
import '@/pages/pages.css';

// ── small shared pieces ───────────────────────────────────────────

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
// "Sat 12 Dec", with the year only when it isn't this year.
const dayOf = (d) => format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM' : 'EEE d MMM yyyy');
const day = (iso) => (iso ? dayOf(new Date(iso)) : '—');
// "Mon 7 Dec, 4:14 PM", or the given pattern.
const when = (iso, pattern) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return pattern ? format(d, pattern) : `${dayOf(d)}, ${format(d, 'h:mm a')}`;
};
// Status words arrive as raw values ("on_hold"); chips show them in sentence case.
const sentence = (s) => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1).replace(/_/g, ' ')}` : s);
const soldOf = (e) => (e.tiers || []).reduce((a, t) => a + (t.sold_count || 0), 0);
// Org events come through serialize_event (start_date/end_date); the
// sales and gate payloads carry the columns (starts_at/ends_at).
const startOf = (e) => e.start_date ?? e.starts_at;
const isOver = (e, now = Date.now()) => {
  const end = e.end_date ?? e.ends_at ?? startOf(e);
  return end ? new Date(end).getTime() < now : false;
};

function useDebounced(value, ms = 350) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function useOrgEvents(orgId) {
  return useQuery({
    queryKey: queryKeys.org.events(orgId, {}),
    queryFn: () => orgsApi.events(orgId),
    enabled: !!orgId,
  });
}

function Head({ title, sub, children }) {
  return (
    <header className="ws-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children && <div className="ws-row">{children}</div>}
    </header>
  );
}

function LoadError({ error, onRetry, what = 'this' }) {
  return (
    <div className="ws-error" role="alert">
      <span>{errorInfo(error, `Couldn't load ${what}.`).message}</span>
      <Button variant="secondary" size="sm" onClick={onRetry}>Retry</Button>
    </div>
  );
}

function Empty({ title, children }) {
  return (
    <div className="ws-empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

function TableSkeleton({ rows = 5 }) {
  return (
    <div className="org-skel" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} height={44} />)}
    </div>
  );
}

function Metric({ value, label }) {
  return (
    <div className="ws-metric">
      <p className="ws-metric__value">{value}</p>
      <p className="ws-metric__label">{label}</p>
    </div>
  );
}

/** Event <select>, kept in the URL (?event=) so a link or reload keeps it. */
function EventPicker({ events, label = 'Event' }) {
  const [params, setParams] = useSearchParams();
  const value = params.get('event') || '';
  return (
    <label className="org-field">
      <span className="org-field__label">{label}</span>
      <select
        className="ws-field"
        value={value}
        onChange={(e) => setParams((p) => { p.set('event', e.target.value); return p; }, { replace: true })}
      >
        <option value="" disabled>Choose an event</option>
        {events.map((e) => (
          <option key={e.id} value={e.id}>{e.title} · {day(startOf(e))}</option>
        ))}
      </select>
    </label>
  );
}

/** The event from ?event=, defaulting to the one to look at next. */
function useSelectedEvent(events) {
  const [params, setParams] = useSearchParams();
  const chosen = params.get('event');
  const fallback = useMemo(() => {
    const upcoming = events.filter((e) => !isOver(e)).sort((a, b) => new Date(startOf(a)) - new Date(startOf(b)));
    return upcoming[0] || events[0] || null;
  }, [events]);
  useEffect(() => {
    if (!chosen && fallback) setParams((p) => { p.set('event', fallback.id); return p; }, { replace: true });
  }, [chosen, fallback, setParams]);
  return events.find((e) => e.id === chosen) || (chosen ? null : fallback);
}

// ── /org → the org you were last in ───────────────────────────────

export function OrgHomeRedirect() {
  const { orgs, isLoading } = useMyOrgs();
  const { lastOrgId } = useWorkspacePrefs();
  if (isLoading) return null;
  return <Navigate to={organizerHome(orgs, lastOrgId) || '/organizer/apply'} replace />;
}

// ── Overview ──────────────────────────────────────────────────────

export function OrgOverviewPage() {
  const { orgId } = useParams();
  const { org, can } = useOrgAccess(orgId);
  const eventsQuery = useOrgEvents(orgId);
  const salesQuery = useQuery({
    queryKey: ['org', orgId, 'sales'],
    queryFn: () => orgsApi.sales(orgId),
    enabled: !!orgId && can(CAPS.SALES_VIEW),
  });

  const events = eventsQuery.data ?? [];
  const upcoming = events
    .filter((e) => !isOver(e))
    .sort((a, b) => new Date(startOf(a)) - new Date(startOf(b)));
  const canGate = can(CAPS.SCANNER_USE, CAPS.CHECKIN_ASSIST, CAPS.EVENTS_EDIT);

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head
        title={org?.org_name || 'Overview'}
        sub={org ? `You're ${ROLE_LABELS[org.role] === 'Owner' ? 'the' : 'a'} ${ROLE_LABELS[org.role] || org.role} here.` : null}
      >
        {can(CAPS.EVENTS_EDIT) && (
          <Link className="btn btn--primary btn--sm" to={`/org/${orgId}/events/new`}>Create event</Link>
        )}
      </Head>

      <section className="ws-metrics" aria-label="Summary">
        <Metric value={eventsQuery.isLoading ? '…' : events.length.toLocaleString('en-IN')} label="Events" />
        <Metric value={eventsQuery.isLoading ? '…' : upcoming.length.toLocaleString('en-IN')} label="Upcoming" />
        {can(CAPS.SALES_VIEW) && (
          <>
            <Metric value={salesQuery.data ? salesQuery.data.totals.tickets.toLocaleString('en-IN') : '…'} label="Tickets sold" />
            <Metric value={salesQuery.data ? money(salesQuery.data.totals.revenue) : '…'} label="Gross revenue" />
          </>
        )}
      </section>

      <section aria-labelledby="next-up">
        <div className="org-section-head">
          <h2 id="next-up" className="org-section-title">Next up</h2>
        </div>
        {eventsQuery.isLoading ? (
          <TableSkeleton rows={3} />
        ) : eventsQuery.isError ? (
          <LoadError error={eventsQuery.error} onRetry={eventsQuery.refetch} what="your events" />
        ) : upcoming.length === 0 ? (
          <Empty title="Nothing scheduled">
            {can(CAPS.EVENTS_EDIT) ? 'Create an event to start selling tickets.' : 'Upcoming events will show here.'}
          </Empty>
        ) : (
          <ul role="list" className="org-list">
            {upcoming.slice(0, 5).map((e) => (
              <li key={e.id} className="ws-card org-next">
                <div className="org-next__main">
                  <p className="org-next__title">{e.title}</p>
                  <p className="org-next__meta">{when(startOf(e))} · {soldOf(e).toLocaleString('en-IN')} sold</p>
                </div>
                <div className="org-actions">
                  {e.state && <EventStateChip state={e.state} />}
                  {can(CAPS.EVENTS_EDIT) && (
                    <Link className="btn btn--secondary btn--sm" to={`/org/${orgId}/events/${e.id}/manage`}>Manage</Link>
                  )}
                  {canGate && (
                    <Link className="btn btn--ghost btn--sm" to={`/org/${orgId}/gate?event=${e.id}`}>Gate</Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </DashboardShell>
  );
}

// ── Events ────────────────────────────────────────────────────────

export function OrgEventsListPage() {
  const { orgId } = useParams();
  const { can } = useOrgAccess(orgId);
  const eventsQuery = useOrgEvents(orgId);
  const events = eventsQuery.data ?? [];

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head title="Events" sub="Every event this organization runs, drafts included.">
        {can(CAPS.EVENTS_EDIT) && (
          <Link className="btn btn--primary btn--sm" to={`/org/${orgId}/events/new`}>Create event</Link>
        )}
      </Head>
      {!can(CAPS.EVENTS_EDIT) ? (
        <NeedsCapability what="editing events" />
      ) : eventsQuery.isLoading ? (
        <TableSkeleton />
      ) : eventsQuery.isError ? (
        <LoadError error={eventsQuery.error} onRetry={eventsQuery.refetch} what="events" />
      ) : events.length === 0 ? (
        <Empty title="No events yet">Create your first event to start selling tickets.</Empty>
      ) : (
        // On phones the rows stack as cards (org-events-table in
        // organizer.css): nobody scrolls a table sideways to find an event.
        <div className="ws-table-wrap org-events-wrap">
          <table className="ws-table org-events-table">
            <thead>
              <tr><th>Event</th><th>Starts</th><th>Status</th><th className="num">Sold</th><th><span className="visually-hidden">Actions</span></th></tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td className="org-events-table__title"><strong>{e.title}</strong></td>
                  <td data-label="Starts">{when(startOf(e))}</td>
                  <td data-label="Status">{e.state && <EventStateChip state={e.state} />}</td>
                  <td data-label="Sold" className="num">{soldOf(e).toLocaleString('en-IN')}</td>
                  <td className="org-events-table__actions">
                    <div className="org-actions org-actions--end">
                      <Link className="btn btn--secondary btn--sm" to={`/org/${orgId}/events/${e.id}/manage`}>Manage</Link>
                      <Link className="btn btn--ghost btn--sm" to={`/org/${orgId}/gate?event=${e.id}`}>Gate</Link>
                      <Link className="btn btn--ghost btn--sm" to={`/events/${e.id}`}>Public page</Link>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </DashboardShell>
  );
}

// ── Attendees ─────────────────────────────────────────────────────

export function OrgAttendeesPage() {
  const { orgId } = useParams();
  const { can } = useOrgAccess(orgId);
  const allowed = can(CAPS.ATTENDEES_VIEW);
  const eventsQuery = useOrgEvents(orgId);
  const events = eventsQuery.data ?? [];
  const event = useSelectedEvent(events);
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim());
  // The API only filters on 3+ characters; shorter would list everyone.
  const effectiveQ = q.length >= 3 ? q : '';

  const attendees = useInfiniteQuery({
    queryKey: ['org', orgId, 'attendees', event?.id, effectiveQ],
    queryFn: ({ pageParam }) =>
      orgsApi.attendees(orgId, event.id, { limit: 50, ...(pageParam ? { cursor: pageParam } : {}), ...(effectiveQ ? { q: effectiveQ } : {}) }),
    initialPageParam: null,
    getNextPageParam: (last) => last.next_cursor || undefined,
    enabled: allowed && !!event,
  });
  const rows = attendees.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head title="Attendees" sub="Ticket holders and who's checked in. Names and booking codes only." />
      {!allowed ? (
        <NeedsCapability what="the attendee list" />
      ) : eventsQuery.isLoading ? (
        <TableSkeleton />
      ) : eventsQuery.isError ? (
        <LoadError error={eventsQuery.error} onRetry={eventsQuery.refetch} what="events" />
      ) : events.length === 0 ? (
        <Empty title="No events yet">Attendees appear here once an event sells tickets.</Empty>
      ) : (
        <>
          <div className="ws-row org-filters">
            <EventPicker events={events} />
            <label className="org-field">
              <span className="org-field__label">Booking code</span>
              <input
                className="ws-field"
                type="search"
                inputMode="text"
                autoComplete="off"
                placeholder="First 3+ characters"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </div>
          {attendees.isLoading ? (
            <TableSkeleton />
          ) : attendees.isError ? (
            <LoadError error={attendees.error} onRetry={attendees.refetch} what="attendees" />
          ) : rows.length === 0 ? (
            <Empty title={effectiveQ ? 'No match' : 'No tickets yet'}>
              {effectiveQ ? `No booking code starts with "${effectiveQ.toUpperCase()}".` : 'Nobody holds a ticket for this event yet.'}
            </Empty>
          ) : (
            <>
              <div className="ws-table-wrap">
                <table className="ws-table">
                  <thead>
                    <tr><th>Holder</th><th>Booking code</th><th>Tier</th><th>Status</th><th>Checked in</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((a) => (
                      <tr key={a.ticket_id}>
                        <td>{a.holder}</td>
                        <td><code className="mono">{a.booking_code}</code></td>
                        <td>{a.tier || '—'}</td>
                        <td><span className="ws-pill">{sentence(a.status)}</span></td>
                        <td>
                          {a.checked_in
                            ? <span className="ws-pill ws-pill--ok">In</span>
                            : <span className="ws-pill">Not yet</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {attendees.hasNextPage && (
                <div className="org-more">
                  <Button variant="secondary" size="sm" isLoading={attendees.isFetchingNextPage} onClick={() => attendees.fetchNextPage()}>
                    Load more
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </DashboardShell>
  );
}

// ── Sales ─────────────────────────────────────────────────────────

export function OrgSalesPage() {
  const { orgId } = useParams();
  const { can } = useOrgAccess(orgId);
  const allowed = can(CAPS.SALES_VIEW);
  const sales = useQuery({
    queryKey: ['org', orgId, 'sales'],
    queryFn: () => orgsApi.sales(orgId),
    enabled: !!orgId && allowed,
  });
  const data = sales.data;

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head title="Sales" sub="Tickets and gross revenue from paid orders." />
      {!allowed ? (
        <NeedsCapability what="sales figures" />
      ) : sales.isLoading ? (
        <TableSkeleton />
      ) : sales.isError ? (
        <LoadError error={sales.error} onRetry={sales.refetch} what="sales" />
      ) : (
        <>
          <section className="ws-metrics" aria-label="Totals">
            <Metric value={data.totals.tickets.toLocaleString('en-IN')} label="Tickets sold" />
            <Metric value={money(data.totals.revenue)} label="Gross revenue" />
            <Metric value={data.events.length.toLocaleString('en-IN')} label="Events" />
          </section>
          {data.events.length === 0 ? (
            <Empty title="No sales yet">Sales show here once an event has paid orders.</Empty>
          ) : (
            <div className="ws-table-wrap">
              <table className="ws-table">
                <caption className="visually-hidden">Sales by event</caption>
                <thead>
                  <tr><th>Event</th><th>Starts</th><th className="num">Sold</th><th className="num">Capacity</th><th className="org-fill">Fill</th><th className="num">Revenue</th></tr>
                </thead>
                <tbody>
                  {data.events.map((e) => (
                    <tr key={e.id}>
                      <td><strong>{e.title}</strong></td>
                      <td>{day(e.starts_at)}</td>
                      <td className="num">{e.tickets.toLocaleString('en-IN')}</td>
                      <td className="num">{e.capacity ? e.capacity.toLocaleString('en-IN') : '—'}</td>
                      <td className="org-fill">
                        {/* Sold against capacity, drawn; the numbers sit in the two cells before it. */}
                        {e.capacity ? (
                          <span className="tier-budget__bar" aria-hidden="true">
                            <span className="tier-budget__fill" style={{ width: `${Math.min(100, (e.tickets / e.capacity) * 100)}%` }} />
                          </span>
                        ) : '—'}
                      </td>
                      <td className="num">{money(e.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">Total</th>
                    <td />
                    <td className="num">{data.totals.tickets.toLocaleString('en-IN')}</td>
                    <td />
                    <td />
                    <td className="num">{money(data.totals.revenue)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </>
      )}
    </DashboardShell>
  );
}

// ── Team ──────────────────────────────────────────────────────────

const ROLE_HELP = {
  owner: 'Everything, including roles and payouts.',
  manager: 'Edit events, see sales and attendees, run the gate.',
  staff: 'See attendees and help at check-in.',
  security: 'Scan tickets at the gate. Nothing else.',
};
const ROLE_ORDER = ['owner', 'manager', 'staff', 'security'];

export function OrgTeamPage() {
  const { orgId } = useParams();
  const { can } = useOrgAccess(orgId);
  const manage = can(CAPS.ROLES_MANAGE);
  const allowed = manage || can(CAPS.EVENTS_EDIT);
  const qc = useQueryClient();
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('staff');

  const members = useQuery({
    queryKey: queryKeys.org.members(orgId),
    queryFn: () => orgsApi.members(orgId),
    enabled: !!orgId && allowed,
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: queryKeys.org.members(orgId) });
    qc.invalidateQueries({ queryKey: ['auth', 'my-roles'] });
  };
  const fail = (e, fallback) => toast.error(errorInfo(e, fallback).message);

  const add = useMutation({
    mutationFn: () => orgsApi.addMember(orgId, email.trim(), role),
    onSuccess: () => { toast.success('Added to the team.'); setEmail(''); refresh(); },
    onError: (e) => fail(e, "Couldn't add them."),
  });
  const change = useMutation({
    mutationFn: ({ id, next }) => orgsApi.setMemberRole(orgId, id, next),
    onSuccess: () => { toast.success('Role updated.'); refresh(); },
    // e.g. 409 when this would leave the org without an Owner.
    onError: (e) => { fail(e, "Couldn't change the role."); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (id) => orgsApi.removeMember(orgId, id),
    onSuccess: () => { toast.success('Removed from the team.'); refresh(); },
    onError: (e) => fail(e, "Couldn't remove them."),
  });

  const list = members.data ?? [];

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head title="Team" sub={manage ? 'Who can do what in this organization.' : 'Only the Owner can change roles.'} />
      {!allowed ? (
        <NeedsCapability what="the team list" />
      ) : (
        <>
          {manage && (
            <form
              className="ws-card org-team-form"
              onSubmit={(e) => { e.preventDefault(); if (email.includes('@')) add.mutate(); }}
            >
              <h2 className="org-section-title">Add someone</h2>
              <p className="org-small">They need a Festify account first: ask them to sign in once.</p>
              <div className="ws-row org-team-form__row">
                <label className="org-field org-field--grow">
                  <span className="org-field__label">Email</span>
                  <input className="ws-field" type="email" required autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
                </label>
                <label className="org-field">
                  <span className="org-field__label">Role</span>
                  <select className="ws-field" value={role} onChange={(e) => setRole(e.target.value)}>
                    {ROLE_ORDER.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                  </select>
                </label>
                <Button type="submit" variant="primary" size="sm" isLoading={add.isPending}>Add</Button>
              </div>
              <p className="org-small">{ROLE_LABELS[role]}: {ROLE_HELP[role]}</p>
            </form>
          )}

          {members.isLoading ? (
            <TableSkeleton rows={4} />
          ) : members.isError ? (
            <LoadError error={members.error} onRetry={members.refetch} what="the team" />
          ) : list.length === 0 ? (
            <Empty title="No members">Add someone above.</Empty>
          ) : (
            <div className="ws-table-wrap">
              <table className="ws-table">
                <thead>
                  <tr><th>Member</th><th>Role</th><th><span className="visually-hidden">Actions</span></th></tr>
                </thead>
                <tbody>
                  {list.map((m) => {
                    const name = m.user?.full_name || m.user?.email || 'Member';
                    return (
                      <tr key={m.id}>
                        <td>
                          <strong>{name}</strong>
                          {m.user?.email && m.user.full_name && <span className="org-cell-sub">{m.user.email}</span>}
                        </td>
                        <td>
                          {manage ? (
                            <select
                              className="ws-field"
                              aria-label={`Role for ${name}`}
                              value={m.role}
                              disabled={change.isPending}
                              onChange={(e) => change.mutate({ id: m.id, next: e.target.value })}
                            >
                              {ROLE_ORDER.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                            </select>
                          ) : (
                            <span className="org-role">{ROLE_LABELS[m.role] || m.role}</span>
                          )}
                        </td>
                        <td className="org-cell-end">
                          {manage && (
                            <Button
                              variant="ghost"
                              size="sm"
                              ariaLabel={`Remove ${name}`}
                              isDisabled={remove.isPending}
                              onClick={() => { if (window.confirm(`Remove ${name} from the team?`)) remove.mutate(m.id); }}
                            >
                              Remove
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </DashboardShell>
  );
}

// ── Gate ──────────────────────────────────────────────────────────

const ALERT_TEXT = {
  duplicate: 'Already scanned',
  invalid: 'Not a valid ticket',
  blocked: 'Ticket blocked',
};

/** Live counts and alerts over SSE; falls back to polling if the stream fails. */
function useGateLive(eventId) {
  const qc = useQueryClient();
  const key = ['gate', eventId, 'status'];
  const [live, setLive] = useState('connecting');
  const [alerts, setAlerts] = useState([]);

  const status = useQuery({
    queryKey: key,
    queryFn: () => gateApi.status(eventId),
    enabled: !!eventId,
    refetchInterval: live === 'open' ? false : 15_000,
  });

  useEffect(() => {
    if (!eventId) return undefined;
    setAlerts([]);
    setLive('connecting');
    const close = subscribe(`/gate-scanner/${eventId}/live`, {
      headers: { Authorization: `Bearer ${tokenStore.get()}` },
      onStatus: (s) => setLive(s),
      onEvent: (name, data) => {
        if (name === 'counts') {
          qc.setQueryData(['gate', eventId, 'status'], (old) => (old ? { ...old, ...data } : old));
        } else if (name === 'alert') {
          setAlerts((list) => [data, ...list].slice(0, 20));
        }
      },
    });
    return close;
  }, [eventId, qc]);

  return { status, live, alerts };
}

function GateLinks({ eventId }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [label, setLabel] = useState('');
  const [fresh, setFresh] = useState(null);
  const key = ['gate', eventId, 'links'];
  const links = useQuery({ queryKey: key, queryFn: () => gateLinksApi.list(eventId), enabled: !!eventId });

  const create = useMutation({
    mutationFn: () => gateLinksApi.create(eventId, label.trim() || null),
    onSuccess: (row) => {
      setFresh(`${window.location.origin}${row.path}`);
      setLabel('');
      qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.error(errorInfo(e, "Couldn't create the link.").message),
  });
  const revoke = useMutation({
    mutationFn: (id) => gateLinksApi.revoke(eventId, id),
    onSuccess: () => { toast.success('Link revoked. Devices using it stop syncing.'); qc.invalidateQueries({ queryKey: key }); },
    onError: (e) => toast.error(errorInfo(e, "Couldn't revoke the link.").message),
  });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(fresh);
      toast.success('Link copied.');
    } catch {
      toast.warning('Copy failed: select the link and copy it by hand.');
    }
  };

  // A new link replaces whatever was showing; the old one is gone for good.
  useEffect(() => { setFresh(null); }, [eventId]);

  const rows = links.data ?? [];
  return (
    <section className="ws-card org-links" aria-labelledby="gate-links">
      <h2 id="gate-links" className="org-section-title">Scanner links</h2>
      <p className="org-small">
        A link lets a volunteer&apos;s phone scan this event without a Festify account, offline too.
        Anyone with the link can scan, so share it only with gate staff, and revoke it when they&apos;re done.
      </p>
      <form className="ws-row org-links__form" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <label className="org-field org-field--grow">
          <span className="org-field__label">Label (optional)</span>
          <input className="ws-field" maxLength={60} placeholder="e.g. North gate, phone 2" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <Button type="submit" variant="primary" size="sm" isLoading={create.isPending}>New link</Button>
      </form>

      {fresh && (
        <div className="ws-once" role="status">
          <p><strong>Copy this now.</strong> It is shown once and can&apos;t be retrieved later.</p>
          <input className="ws-field" readOnly value={fresh} onFocus={(e) => e.target.select()} aria-label="New scanner link" />
          <div className="ws-row">
            <Button variant="secondary" size="sm" onClick={copy}>Copy link</Button>
            <Button variant="ghost" size="sm" onClick={() => setFresh(null)}>Done</Button>
          </div>
        </div>
      )}

      {links.isLoading ? (
        <TableSkeleton rows={2} />
      ) : links.isError ? (
        <LoadError error={links.error} onRetry={links.refetch} what="links" />
      ) : rows.length === 0 ? (
        <p className="org-small">No links yet.</p>
      ) : (
        <ul role="list" className="org-links__list">
          {rows.map((l) => (
            <li key={l.id} className="org-links__row">
              <div>
                <p className="org-links__name">{l.label || 'Unlabelled link'}</p>
                <p className="org-small tnum">
                  Created {when(l.created_at)} · {l.last_used_at ? `last used ${when(l.last_used_at)}` : 'not used yet'}
                </p>
              </div>
              {l.revoked_at ? (
                <span className="ws-pill ws-pill--bad">Revoked</span>
              ) : (
                <Button variant="ghost" size="sm" isDisabled={revoke.isPending} onClick={() => revoke.mutate(l.id)}>Revoke</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function OrgGatePage() {
  const { orgId } = useParams();
  const { can } = useOrgAccess(orgId);
  const allowed = can(CAPS.SCANNER_USE, CAPS.CHECKIN_ASSIST, CAPS.EVENTS_EDIT);
  const control = can(CAPS.EVENTS_EDIT);
  const toast = useToast();
  const qc = useQueryClient();
  const eventsQuery = useOrgEvents(orgId);
  const events = eventsQuery.data ?? [];
  const event = useSelectedEvent(events);
  const { status, live, alerts } = useGateLive(allowed ? event?.id : null);
  const s = status.data;

  const act = useMutation({
    mutationFn: (fn) => fn(event.id),
    onSuccess: (data) => qc.setQueryData(['gate', event.id, 'status'], (old) => ({ ...old, ...data })),
    onError: (e) => toast.error(errorInfo(e, "Couldn't update the gate.").message),
  });

  const liveLabel = { open: 'Live', connecting: 'Connecting…', reconnecting: 'Reconnecting…', error: 'Updating every 15 s' }[live] || 'Live';

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head title="Gate" sub="Check-in counts as they happen, and the switches for the door.">
        {event && can(CAPS.SCANNER_USE) && (
          <Link className="btn btn--primary btn--sm" to={`/gate/${event.id}`}>Open scanner</Link>
        )}
      </Head>
      {!allowed ? (
        <NeedsCapability what="the gate" />
      ) : eventsQuery.isLoading ? (
        <TableSkeleton />
      ) : eventsQuery.isError ? (
        <LoadError error={eventsQuery.error} onRetry={eventsQuery.refetch} what="events" />
      ) : events.length === 0 ? (
        <Empty title="No events yet">The gate opens per event.</Empty>
      ) : (
        <div className="org-stack">
          <div className="ws-row org-gate-bar">
            <EventPicker events={events} />
            <span className={`ws-pill ${live === 'open' ? 'ws-pill--ok' : 'ws-pill--warn'}`} role="status" aria-live="polite">
              <span className="ws-dot" aria-hidden="true" /> {liveLabel}
            </span>
          </div>

          {status.isLoading ? (
            <TableSkeleton rows={2} />
          ) : status.isError ? (
            <LoadError error={status.error} onRetry={status.refetch} what="the gate" />
          ) : s && (
            <>
              <section className="ws-metrics" aria-label="Check-in">
                <Metric value={s.checked_in.toLocaleString('en-IN')} label="Checked in" />
                <Metric value={s.remaining.toLocaleString('en-IN')} label="Still to come" />
                <Metric value={s.tickets_issued.toLocaleString('en-IN')} label="Tickets" />
              </section>

              <section className="ws-card org-door" aria-labelledby="gate-switches">
                <h2 id="gate-switches" className="org-section-title">Door</h2>
                <div className="ws-row">
                  <span className={`ws-pill ${s.gate_open ? 'ws-pill--ok' : ''}`}>Gate {s.gate_open ? 'open' : 'closed'}</span>
                  <span className={`ws-pill ${s.qr_revealed ? 'ws-pill--ok' : ''}`}>QR codes {s.qr_revealed ? 'visible to holders' : 'hidden'}</span>
                </div>
                {control ? (
                  <div className="ws-row">
                    {s.gate_open ? (
                      <Button variant="secondary" size="sm" isLoading={act.isPending} onClick={() => act.mutate(gateApi.close)}>Close gate</Button>
                    ) : (
                      <Button variant="primary" size="sm" isLoading={act.isPending} onClick={() => act.mutate(gateApi.open)}>Open gate</Button>
                    )}
                    {s.qr_revealed ? (
                      <Button variant="ghost" size="sm" isDisabled={act.isPending} onClick={() => act.mutate(gateApi.hideQr)}>Hide QR codes</Button>
                    ) : (
                      <Button variant="ghost" size="sm" isDisabled={act.isPending} onClick={() => act.mutate(gateApi.revealQr)}>Show QR codes</Button>
                    )}
                  </div>
                ) : (
                  <p className="org-small">A Manager or the Owner opens and closes the gate.</p>
                )}
              </section>
            </>
          )}

          <section aria-labelledby="gate-alerts">
            <div className="org-section-head">
              <h2 id="gate-alerts" className="org-section-title">Alerts</h2>
            </div>
            {alerts.length === 0 ? (
              <p className="org-small">Repeat, invalid and blocked scans show up here as they happen.</p>
            ) : (
              <ul role="log" aria-live="polite" className="org-list org-stack--tight">
                {alerts.map((a) => (
                  <li key={a.client_scan_id} className="ws-row ws-card org-alert">
                    <span className={`ws-pill ${a.outcome === 'duplicate' ? 'ws-pill--warn' : 'ws-pill--bad'}`}>{ALERT_TEXT[a.outcome] || a.outcome}</span>
                    <span className="org-alert__meta">
                      {when(a.scanned_at, 'h:mm:ss a')}{a.gate_id ? ` · ${a.gate_id}` : ''}{a.day_number > 1 ? ` · day ${a.day_number}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {control && event && !isOver(event) && <GateLinks eventId={event.id} />}
        </div>
      )}
    </DashboardShell>
  );
}

// ── Payouts ───────────────────────────────────────────────────────

export function OrgPayoutsPage() {
  const { orgId } = useParams();
  const { can } = useOrgAccess(orgId);
  const allowed = can(CAPS.PAYOUTS_VIEW);
  const payouts = useQuery({
    queryKey: queryKeys.org.payouts(orgId),
    queryFn: () => orgsApi.payouts(orgId),
    enabled: !!orgId && allowed,
  });
  const data = payouts.data;

  return (
    <DashboardShell orgId={orgId} sidebarType="organizer">
      <Head title="Payouts" sub="What each paid order owes the organization, after the platform fee." />
      {!allowed ? (
        <NeedsCapability what="payouts" />
      ) : payouts.isLoading ? (
        <TableSkeleton />
      ) : payouts.isError ? (
        <LoadError error={payouts.error} onRetry={payouts.refetch} what="payouts" />
      ) : (
        <>
          <section className="ws-metrics" aria-label="Payout totals">
            <Metric value={money(data.simulated_pending_total)} label="Pending (not sent)" />
            <Metric value={money(data.actually_transferred_total)} label="Transferred" />
          </section>
          <p className="org-muted org-payout-note">
            Payments run in test mode: pending amounts are what would be transferred once payouts go live. No money has moved.
          </p>
          {data.ledger.length === 0 ? (
            <Empty title="No payouts yet">Each paid order adds a line here.</Empty>
          ) : (
            <div className="ws-table-wrap">
              <table className="ws-table">
                <thead>
                  <tr><th>Date</th><th className="num">Gross</th><th className="num">Fee</th><th className="num">Net</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {data.ledger.map((r) => (
                    <tr key={r.id}>
                      <td>{day(r.created_at)}</td>
                      <td className="num">{money(r.gross_amount)}</td>
                      <td className="num">{money(r.platform_fee)}</td>
                      <td className="num">{money(r.net_amount)}</td>
                      <td><span className={`ws-pill ${r.status === 'transferred' ? 'ws-pill--ok' : ''}`}>{sentence(r.status)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </DashboardShell>
  );
}
