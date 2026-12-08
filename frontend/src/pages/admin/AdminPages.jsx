// pages/admin/AdminPages.jsx — College Admin + Super Admin pages in the control-booth look
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import { DashboardShell } from '@/components/layout';
import { EventStateChip } from '@/components/domain';
import Button from '@/components/primitives/Button';
import { Avatar } from '@/components/primitives/Primitives';
import { useToast } from '@/store/uiStore';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { platformApi, adminApi, supportApi, theftApi, eventsApi, collegeAdminApi, mediaMaintenanceApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { queryKeys } from '@/constants/queryKeys';
import { ZapIcon, PlusIcon } from '@/components/icons/Icons';
import '@/pages/pages.css';

// ── Display helpers ──────────────────────────────────────────────
const toDate = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
const thisYear = (d) => d.getFullYear() === new Date().getFullYear();
/** "Sat 12 Dec", with the year only when it is not this one. */
const fmtDay = (v) => {
  const d = toDate(v);
  return d ? format(d, thisYear(d) ? 'EEE d MMM' : 'EEE d MMM yyyy') : '—';
};
/** "Mon 7 Dec, 4:14 PM", with the year only when it is not this one. */
const fmtWhen = (v) => {
  const d = toDate(v);
  return d ? format(d, thisYear(d) ? 'EEE d MMM, h:mm a' : 'EEE d MMM yyyy, h:mm a') : '—';
};
/** Status words in sentence case: "on_hold" -> "On hold". */
const word = (s) => (s ? `${s[0].toUpperCase()}${s.slice(1)}`.replace(/_/g, ' ') : s);

/** Error block with the circled mark and a Retry. */
function LoadError({ title, error, onRetry }) {
  return (
    <div className="empty-state empty-state--error" role="alert">
      <span className="empty-state__mark" aria-hidden="true">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v6M12 17h.01" />
        </svg>
      </span>
      <h2 className="empty-state__title">{title}</h2>
      <p className="empty-state__sub">{apiError(error)}</p>
      <Button variant="primary" onClick={onRetry}>Retry</Button>
    </div>
  );
}

// ── College Admin Login ──────────────────────────────────────────
export function CollegeAdminLoginPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState({ email: 'admin@bits.ac.in', password: '••••••••' });
  const [loading, setLoading] = useState(false);

  const handleLogin = (e) => {
    e?.preventDefault();
    setLoading(true);
    setTimeout(() => {
      setLoading(false);
      navigate('/admin/applications');
    }, 600);
  };

  return (
    <div className="adm-login on-ink">
      <div className="adm-login__card">
        <div>
          <p className="adm-login__logo">Fest<span>ify</span></p>
          <p className="label-tracked adm-login__kicker">College Admin Portal</p>
        </div>
        <h1 className="adm-login__title">Admin Sign In</h1>
        <form onSubmit={handleLogin} className="adm-login__form">
          <input type="email" className="input-field" placeholder="admin@college.edu" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} required />
          <input type="password" className="input-field" placeholder="Password" value={form.password} onChange={e => setForm(f => ({ ...f, password: e.target.value }))} required />
          <Button type="submit" variant="primary" fullWidth isLoading={loading}>Sign In</Button>
        </form>
        <div className="adm-login__foot">
          <Button variant="ghost-canvas" size="sm" fullWidth onClick={() => handleLogin()}>
            Quick Demo Sign In as College Admin
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── College Admin: Applications ───────────────────────────────────
const APP_TONE = { approved: 'ok', rejected: 'stop', pending: 'wait' };

export function CollegeAdminApplicationsPage() {
  const toast = useToast();
  const qc = useQueryClient();

  // This page used to render three hardcoded applications and approve
  // them by mutating local state, so real submissions never appeared and
  // no decision reached the server.
  const rolesQuery = useQuery({ queryKey: ['auth', 'my-roles'], queryFn: platformApi.myRoles });
  const roles = rolesQuery.data;
  const isSuper = !!roles?.is_super_admin;
  const collegeId = (roles?.college_admin_of ?? [])[0];

  // A super admin reviews everything, including applications submitted
  // without a college -- those are routed to super_admin and carry no
  // college_id, so the college-scoped listing can never return them.
  const appsQuery = useQuery({
    queryKey: ['organizer-applications', isSuper ? 'all' : collegeId],
    queryFn: () => (isSuper ? adminApi.allApplications() : adminApi.pendingApplications(collegeId)),
    enabled: !!roles && (isSuper || !!collegeId),
  });

  const decide = useMutation({
    mutationFn: ({ id, approve }) =>
      approve ? adminApi.approveApplication(id) : adminApi.rejectApplication(id),
    onSuccess: (_d, { approve }) => {
      qc.invalidateQueries({ queryKey: ['organizer-applications'] });
      toast[approve ? 'success' : 'info'](approve ? 'Organizer approved.' : 'Application rejected.');
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const apps = appsQuery.data ?? [];
  const pending = apps.filter(a => a.status === 'pending');
  const decided = apps.filter(a => a.status !== 'pending');

  const Row = ({ app }) => (
    <li className="adm-item">
      <div className="adm-item__body">
        <div className="adm-item__meta">
          <span className="adm-kind">Organizer application</span>
          <span className={`status-chip ${APP_TONE[app.status] ? `status-chip--${APP_TONE[app.status]}` : ''}`}>
            {word(app.status)}
          </span>
          <span className="adm-when tnum">{fmtWhen(app.created_at)}</span>
        </div>
        <strong className="adm-item__title">{app.applicant?.full_name || 'Unknown applicant'}</strong>
        <dl className="adm-facts tnum">
          <dt>Email</dt><dd>{app.applicant?.email || '—'}</dd>
          <dt>College</dt><dd>{app.college?.name || <span className="adm-muted">No college</span>}</dd>
          <dt>Reviewed by</dt><dd>{app.routed_to === 'college_admin' ? 'College admin' : 'Festify team'}</dd>
        </dl>
      </div>
      {app.status === 'pending' && (
        <div className="adm-item__actions">
          <Button variant="primary" size="sm" isLoading={decide.isPending && decide.variables?.id === app.id}
            onClick={() => decide.mutate({ id: app.id, approve: true })}>Approve</Button>
          <Button variant="secondary" size="sm"
            onClick={() => decide.mutate({ id: app.id, approve: false })}>Reject</Button>
        </div>
      )}
    </li>
  );

  return (
    <DashboardShell orgId={null} sidebarType={isSuper ? 'super-admin' : 'college-admin'}>
      <div className="adm">
        <header className="ws-head">
          <div>
            <h1>Organizer applications</h1>
            <p>
              {isSuper
                ? 'Every application across the platform, including those with no college.'
                : 'Applications from students at your college.'}
            </p>
          </div>
        </header>

        {rolesQuery.isLoading && <p className="adm-status" role="status">Checking your access…</p>}

        {!rolesQuery.isLoading && !isSuper && !collegeId && (
          <div className="empty-state">
            <h2 className="empty-state__title">You do not review applications</h2>
            <p className="empty-state__sub">
              This page is for college admins and super admins. Ask a super admin to grant you access.
            </p>
          </div>
        )}

        {appsQuery.isError && (
          <LoadError title="Couldn't load applications" error={appsQuery.error} onRetry={() => appsQuery.refetch()} />
        )}

        {appsQuery.isSuccess && apps.length === 0 && (
          <div className="empty-state">
            <h2 className="empty-state__title">No applications yet</h2>
            <p className="empty-state__sub">
              Applications appear here as soon as someone applies from their profile page.
            </p>
          </div>
        )}

        {apps.length > 0 && (
          <>
            <section className="adm-block">
              <h2 className="label-tracked adm-h2">Pending <span className="tnum">· {pending.length}</span></h2>
              {pending.length > 0
                ? <ul className="adm-queue">{pending.map(a => <Row key={a.id} app={a} />)}</ul>
                : <div className="ws-empty"><strong>Nothing waiting on you.</strong></div>}
            </section>

            {decided.length > 0 && (
              <section className="adm-block">
                <h2 className="label-tracked adm-h2">Decided <span className="tnum">· {decided.length}</span></h2>
                <ul className="adm-queue">{decided.map(a => <Row key={a.id} app={a} />)}</ul>
              </section>
            )}
          </>
        )}
      </div>
    </DashboardShell>
  );
}

export function CollegeAdminEventsPage() {
  const toast = useToast();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [collegeId, setCollegeId] = useState(null);

  // This called the *public* events endpoint and showed its first five
  // rows, so it listed other colleges' events and hid the college's own
  // drafts -- backwards for a moderation screen. Its Approve and Reject
  // buttons printed a toast and changed nothing.
  const scopeQuery = useQuery({
    queryKey: queryKeys.collegeAdmin.scope(),
    queryFn: collegeAdminApi.scope,
    staleTime: 5 * 60000,
  });
  const eventsQuery = useQuery({
    queryKey: queryKeys.collegeAdmin.events(collegeId),
    queryFn: () => collegeAdminApi.events(collegeId),
  });

  const colleges = scopeQuery.data?.colleges ?? [];
  const events = eventsQuery.data?.events ?? [];
  const active = collegeId ?? eventsQuery.data?.college_id ?? null;

  const moderate = useMutation({
    mutationFn: ({ id, to }) => collegeAdminApi.setEventState(id, to),
    onSuccess: (updated, { to }) => {
      qc.invalidateQueries({ queryKey: ['college-admin'] });
      qc.invalidateQueries({ queryKey: ['events'] });
      toast.success(
        to === 'on_sale' ? `${updated.title} is published and on sale.`
          : to === 'draft' ? `${updated.title} is back to draft and hidden from discovery.`
          : `${updated.title} is cancelled.`
      );
    },
    onError: (e) => toast.error(apiError(e)),
  });

  return (
    <DashboardShell orgId={null} sidebarType="college-admin">
      <div className="adm">
        <header className="ws-head">
          <div>
            <h1>College Events</h1>
            <p>Every event run under this college, drafts included.</p>
          </div>
          <div className="adm-head__actions">
            {colleges.length > 1 && (
              <select
                className="ws-field"
                value={active ?? ''}
                onChange={(e) => setCollegeId(e.target.value)}
                aria-label="Choose a college"
              >
                {colleges.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            )}
            <Button variant="primary" size="sm" onClick={() => navigate('/admin/create-event')}>
              <PlusIcon size={16} /> Create Event
            </Button>
          </div>
        </header>

        {scopeQuery.isSuccess && colleges.length === 0 && (
          <div className="empty-state">
            <h2 className="empty-state__title">No college assigned</h2>
            <p className="empty-state__sub">
              This account does not administer a college yet. A super admin can grant that from Admin Access.
            </p>
          </div>
        )}

        {eventsQuery.isError && (
          <LoadError title="Couldn't load events" error={eventsQuery.error} onRetry={() => eventsQuery.refetch()} />
        )}

        {eventsQuery.isSuccess && events.length === 0 && colleges.length > 0 && (
          <div className="empty-state">
            <h2 className="empty-state__title">No events yet</h2>
            <p className="empty-state__sub">Events created by this college&apos;s clubs appear here automatically.</p>
          </div>
        )}

        {events.length > 0 && (
          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead>
                <tr><th>Event</th><th>Organizer</th><th>Starts</th><th className="num">Sold</th><th>Status</th><th>Actions</th></tr>
              </thead>
              <tbody>
                {events.map(e => {
                  const isDraft = e.state === 'draft';
                  const isDead = e.state === 'cancelled' || e.state === 'completed';
                  const busy = moderate.isPending && moderate.variables?.id === e.id;
                  return (
                    <tr key={e.id}>
                      <td>
                        <strong>{e.title}</strong>
                        <span className="adm-sub">{e.venue || 'No venue set'}</span>
                      </td>
                      <td>{e.organizer?.name ?? '—'}</td>
                      <td className="adm-muted">{fmtDay(e.start_date)}</td>
                      <td className="num">
                        {e.tickets_sold}{e.capacity ? ` / ${e.capacity}` : ''}
                      </td>
                      <td><EventStateChip state={e.state} /></td>
                      <td>
                        <div className="admin-actions">
                          {isDraft && (
                            <Button variant="primary" size="sm" isLoading={busy}
                              onClick={() => moderate.mutate({ id: e.id, to: 'on_sale' })}>Publish</Button>
                          )}
                          {!isDraft && !isDead && (
                            <Button variant="secondary" size="sm" isLoading={busy}
                              onClick={() => moderate.mutate({ id: e.id, to: 'draft' })}>Unpublish</Button>
                          )}
                          {!isDead && (
                            <Button variant="danger" size="sm" isLoading={busy}
                              onClick={() => moderate.mutate({ id: e.id, to: 'cancelled' })}>Cancel</Button>
                          )}
                          <Button variant="ghost" size="sm" onClick={() => navigate(`/events/${e.id}`)}>View</Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </DashboardShell>
  );
}

// -- College Admin: Analytics --------------------------------------
export function CollegeAdminAnalyticsPage() {
  const toast = useToast();
  const [collegeId, setCollegeId] = useState(null);
  // A window that actually changes the query. The old control offered
  // 7d / 30d / YTD / All and re-rendered the same fixed array whichever
  // was chosen.
  const [months, setMonths] = useState(8);

  const scopeQuery = useQuery({
    queryKey: queryKeys.collegeAdmin.scope(),
    queryFn: collegeAdminApi.scope,
    staleTime: 5 * 60000,
  });
  const statsQuery = useQuery({
    queryKey: queryKeys.collegeAdmin.analytics(collegeId, months),
    queryFn: () => collegeAdminApi.analytics(collegeId, months),
  });

  const colleges = scopeQuery.data?.colleges ?? [];
  const data = statsQuery.data;
  const active = collegeId ?? data?.college_id ?? null;
  const monthly = data?.monthly ?? [];
  const maxRev = Math.max(1, ...monthly.map(m => m.revenue));
  const hasRevenue = monthly.some(m => m.revenue > 0);
  const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

  // A real file, built from the figures on screen. This used to raise a
  // toast saying the report had downloaded, while producing nothing.
  const exportCsv = () => {
    if (!data) return;
    const rows = [
      ['Festify college analytics'], ['College', data.college_name],
      ['Generated', new Date().toISOString()], [],
      ['Metric', 'Value'], ...data.metrics.map(m => [m.label, m.value]), [],
      ['Month', 'Revenue (INR)', 'Tickets'], ...monthly.map(m => [m.month, m.revenue, m.tickets]), [],
      [`Category share (by ${data.category_basis})`, 'Count', 'Percent'],
      ...data.categories.map(c => [c.name, c.count, `${c.pct}%`]),
    ];
    const csv = rows.map(r => r.map(cell => {
      const v = String(cell ?? '');
      return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    }).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `festify-${data.college_name.toLowerCase().replace(/\s+/g, '-')}-analytics.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    toast.success('Report saved.');
  };

  return (
    <DashboardShell orgId={null} sidebarType="college-admin">
      <div className="adm">
        <header className="ws-head">
          <div>
            <h1>College Analytics &amp; Reports</h1>
            <p>{data?.college_name ?? 'Loading'} · revenue, ticket sales and what its clubs run.</p>
          </div>
          <div className="adm-head__actions">
            {colleges.length > 1 && (
              <select className="ws-field" value={active ?? ''}
                onChange={(e) => setCollegeId(e.target.value)} aria-label="Choose a college">
                {colleges.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            )}
            <select className="ws-field" value={months}
              onChange={(e) => setMonths(Number(e.target.value))} aria-label="How far back to report">
              {[3, 6, 8, 12, 24].map(m => <option key={m} value={m}>Last {m} months</option>)}
            </select>
            <Button variant="primary" size="sm" onClick={exportCsv} isDisabled={!data}>Export CSV</Button>
          </div>
        </header>

        {statsQuery.isError && (
          <LoadError title="Couldn't load analytics" error={statsQuery.error} onRetry={() => statsQuery.refetch()} />
        )}

        {data && (
          <>
            {/* Was 12 clubs, 28 events, 18,400 tickets and Rs 48.2 lakh,
                none of it read from anything. */}
            <div className="ws-metrics">
              {data.metrics.map(m => (
                <div key={m.key} className="ws-metric">
                  <p className="ws-metric__value">
                    {m.format === 'currency' ? money(m.value) : Number(m.value).toLocaleString('en-IN')}
                  </p>
                  <p className="ws-metric__label">{m.label}</p>
                </div>
              ))}
            </div>

            <div className="ca__grid">
              <section className="ws-card adm-panel">
                <h2 className="adm-panel__title">Revenue by month</h2>
                {hasRevenue ? (
                  <div className="ca__chart">
                    {monthly.map(m => (
                      <div key={m.key} className="ca__bar-col">
                        <span className="ca__bar-val">{m.revenue ? money(m.revenue) : ''}</span>
                        <div className="ca__bar" style={{ height: `${(m.revenue / maxRev) * 100}%` }}
                          title={`${m.month}: ${money(m.revenue)}, ${m.tickets} ticket(s)`} />
                        <span className="ca__bar-label">{m.month}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="adm-help">
                    No tickets have sold in this window, so there is nothing to chart yet.
                  </p>
                )}
              </section>

              <section className="ws-card adm-panel">
                <h2 className="adm-panel__title">
                  Category share{data.category_basis === 'events' ? ' (by events)' : ''}
                </h2>
                {/* Named honestly: with no sales the split is of events
                    listed, not tickets sold. */}
                {data.categories.length === 0 ? (
                  <p className="adm-help">No events yet.</p>
                ) : (
                  <ul className="adm-share">
                    {data.categories.map(cat => (
                      <li key={cat.name}>
                        <div className="adm-share__head">
                          <span className="adm-share__name">{cat.name}</span>
                          <span className="tnum">{cat.pct}%</span>
                        </div>
                        <span className="adm-share__track">
                          <span className="adm-share__fill" style={{ width: `${cat.pct}%` }} />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </DashboardShell>
  );
}

// ── Super Admin: Dashboard ─────────────────────────────────────────
export function SuperAdminDashboardPage() {
  const auditQuery = useQuery({ queryKey: queryKeys.superAdmin.auditLog({}), queryFn: platformApi.auditLog });
  const statsQuery = useQuery({
    queryKey: queryKeys.superAdmin.stats(14),
    queryFn: () => platformApi.stats(14),
    staleTime: 60_000,
  });
  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm">
        <header className="ws-head">
          <div>
            <h1>Super Admin Dashboard</h1>
          </div>
        </header>
        <div className="ws-metrics">
          {/* These were hard-coded -- 23 organisers, Rs 2.4Cr revenue --
              and had never been connected to anything. A fabricated
              metric is worse than a missing one: it looks like a
              measurement, so it gets believed and acted on. */}
          {(statsQuery.data?.metrics ?? []).map(m => (
            <div key={m.key} className="ws-metric">
              <p className="ws-metric__value">
                {m.format === 'currency'
                  ? `₹${Number(m.value || 0).toLocaleString('en-IN')}`
                  : Number(m.value || 0).toLocaleString('en-IN')}
              </p>
              <p className="ws-metric__label">{m.label}</p>
            </div>
          ))}
        </div>
        {statsQuery.isError && (
          <p className="adm-metrics-note">
            Platform figures are unavailable right now.
          </p>
        )}
        <section className="adm-block">
          <h2 className="label-tracked adm-h2">Recent Audit Events</h2>
          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead><tr><th>Action</th><th>Actor</th><th>Target</th><th>Time</th></tr></thead>
              <tbody>
                {(auditQuery.data ?? []).slice(0, 4).map(log => (
                  <tr key={log.id}>
                    <td><code className="adm-code">{log.action_type}</code></td>
                    <td>{log.actor}</td>
                    <td className="adm-muted">{log.target}</td>
                    <td className="adm-muted">{fmtWhen(log.timestamp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </DashboardShell>
  );
}

// ── Super Admin: College Admins Management ────────────────────────
const ADMIN_TONE = { active: 'ok', pending: 'wait' };

export function SuperAdminCollegeAdminsPage() {
  const toast = useToast();
  const [collegeAdmins, setCollegeAdmins] = useState([
    { id: 'ca-1', name: 'Dr. R. K. Sharma', college: 'BITS Pilani', email: 'admin@bits.ac.in', events_count: 14, status: 'active', joined: '2025-01-15' },
    { id: 'ca-2', name: 'Prof. Anjali Gupta', college: 'IIT Bombay', email: 'admin@iitb.ac.in', events_count: 9, status: 'active', joined: '2025-02-10' },
    { id: 'ca-3', name: 'Dr. Suresh Verma', college: 'IIT Kanpur', email: 'admin@iitk.ac.in', events_count: 6, status: 'active', joined: '2025-03-01' },
    { id: 'ca-4', name: 'Meenakshi Sundaram', college: 'Delhi University', email: 'admin@du.ac.in', events_count: 0, status: 'pending', joined: '2026-08-10' },
  ]);

  const approve = (id) => {
    setCollegeAdmins(admins => admins.map(a => a.id === id ? { ...a, status: 'active' } : a));
    toast.success('College Admin approved!');
  };

  const revoke = (id) => {
    setCollegeAdmins(admins => admins.map(a => a.id === id ? { ...a, status: 'suspended' } : a));
    toast.error('College Admin access suspended');
  };

  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm">
        <header className="ws-head">
          <div><h1>College Admins Management</h1></div>
        </header>
        <div className="ws-table-wrap">
          <table className="ws-table">
            <thead>
              <tr><th>Admin Name</th><th>College / University</th><th>Email</th><th className="num">Events</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {collegeAdmins.map(admin => (
                <tr key={admin.id}>
                  <td><strong>{admin.name}</strong></td>
                  <td>{admin.college}</td>
                  <td className="adm-muted">{admin.email}</td>
                  <td className="num">{admin.events_count}</td>
                  <td>
                    <span className={`status-chip status-chip--${ADMIN_TONE[admin.status] ?? 'stop'}`}>
                      {word(admin.status)}
                    </span>
                  </td>
                  <td>
                    <div className="admin-actions">
                      {admin.status === 'pending' && (
                        <Button variant="primary" size="sm" onClick={() => approve(admin.id)}>Approve</Button>
                      )}
                      {admin.status === 'active' && (
                        <Button variant="danger" size="sm" onClick={() => revoke(admin.id)}>Suspend</Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </DashboardShell>
  );
}

// ── Super Admin: Organizers ────────────────────────────────────────
export function SuperAdminOrganizersPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const orgsQuery = useQuery({ queryKey: queryKeys.superAdmin.organizers({}), queryFn: platformApi.orgGroups });
  const orgs = orgsQuery.data ?? [];

  const banMutation = useMutation({
    mutationFn: ({ id, stage }) => adminApi.banOrg(id, { stage }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.superAdmin.organizers({}) });
      toast.success('Ban issued.');
    },
    onError: (e) => toast.error(apiError(e)),
  });
  const ban = (id, stage) => banMutation.mutate({ id, stage });

  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm">
        <header className="ws-head">
          <div><h1>Organizers</h1></div>
        </header>
        <div className="ws-table-wrap">
          <table className="ws-table">
            <thead><tr><th>Organizer</th><th>Tier</th><th className="num">Score</th><th className="num">Events</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {orgs.map(org => (
                <tr key={org.id}>
                  <td><div className="adm-org"><Avatar name={org.name} src={org.avatar} size="sm" /><strong>{org.name}</strong></div></td>
                  <td>
                    <span className={`status-chip ${org.trust_tier === 'trusted' ? 'status-chip--ok' : ''}`}>{word(org.trust_tier)}</span>
                  </td>
                  <td className="num">{(org.score_points ?? 0).toLocaleString('en-IN')}</td>
                  <td className="num">{org.successful_events_count ?? 0}</td>
                  <td>
                    <span className={`status-chip ${org.banned ? 'status-chip--stop' : 'status-chip--ok'}`}>
                      {org.banned ? `Banned (${org.ban_stage})` : 'Active'}
                    </span>
                  </td>
                  <td>
                    {!org.banned && (
                      <div className="admin-actions">
                        <Button variant="secondary" size="sm" onClick={() => { toast.success(`Bonus granted to ${org.name}`); }}>Grant Bonus</Button>
                        <Button variant="danger" size="sm" onClick={() => ban(org.id, '7d')}>Ban 7d</Button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </DashboardShell>
  );
}

// ── Super Admin: Support Tickets ───────────────────────────────────
const SUPPORT_TONE = { open: 'wait', pending: 'wait', resolved: 'ok', approved: 'ok' };

export function SuperAdminSupportPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const ticketsQuery = useQuery({ queryKey: queryKeys.superAdmin.support({}), queryFn: platformApi.allSupportTickets });
  // Stolen-ticket reports share this list (source 'theft_report') but live
  // in their own table: they are decided through /theft-reports. Sending
  // them to the support-ticket resolve endpoint answered 404.
  const resolveMutation = useMutation({
    mutationFn: ({ id, source, approve }) =>
      source === 'theft_report'
        ? (approve ? theftApi.approve(id) : theftApi.reject(id))
        : supportApi.resolve(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.superAdmin.support({}) }),
  });
  const decide = (t, approve) => resolveMutation.mutate({ id: t.id, source: t.source, approve }, {
    onSuccess: () => toast.success(
      t.source !== 'theft_report' ? 'Ticket resolved' : approve ? 'Ticket reissued' : 'Report rejected',
    ),
    onError: (e) => toast.error(apiError(e)),
  });
  const tickets = ticketsQuery.data ?? [];

  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm">
        <header className="ws-head">
          <div>
            <h1>Support Tickets</h1>
            <p>Support requests and stolen-ticket reports, open ones first.</p>
          </div>
        </header>
        {ticketsQuery.isSuccess && tickets.length === 0 && (
          <div className="ws-empty"><strong>Nothing in the queue.</strong></div>
        )}
        {tickets.length > 0 && (
          <ul className="adm-queue">
            {tickets.map(t => (
              <li key={t.id} className="adm-item">
                <div className="adm-item__body">
                  <div className="adm-item__meta">
                    <span className="adm-kind">{t.kind}</span>
                    <span className={`status-chip ${SUPPORT_TONE[t.status] ? `status-chip--${SUPPORT_TONE[t.status]}` : ''}`}>
                      {word(t.status)}
                    </span>
                    {t.created_at && <span className="adm-when tnum">{fmtWhen(t.created_at)}</span>}
                  </div>
                  <strong className="adm-item__title">{t.subject ?? t.kind}</strong>
                  <dl className="adm-facts tnum">
                    <dt>Raised by</dt><dd>{t.raised_by_user?.full_name || t.raised_by_user?.email || '—'}</dd>
                    <dt>College</dt><dd>{t.college || '—'}</dd>
                  </dl>
                </div>
                {/* Support tickets are stored as 'open'; theft reports as 'pending'. */}
                {['open', 'pending'].includes(t.status) && (t.source === 'theft_report' ? (
                  <div className="adm-item__actions">
                    <Button variant="primary" size="sm" isLoading={resolveMutation.isPending && resolveMutation.variables?.id === t.id}
                      onClick={() => decide(t, true)}>Reissue ticket</Button>
                    <Button variant="secondary" size="sm" onClick={() => decide(t, false)}>Reject</Button>
                  </div>
                ) : (
                  <div className="adm-item__actions">
                    <Button variant="primary" size="sm" onClick={() => decide(t)}>Resolve</Button>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
    </DashboardShell>
  );
}

// ── Super Admin: Platform Config ───────────────────────────────────
// The API stores config as free-form key/value rows in scoring_config,
// so this page edits the keys the platform actually reads today rather
// than a fixed struct. Each field saves independently via PUT.
const CONFIG_FIELDS = [
  { key: 'platform_fee_flat', label: 'Platform fee per ticket (₹)', hint: 'Flat rupee amount added per ticket, not a percentage.' },
  { key: 'reservation_hold_minutes', label: 'Checkout hold (minutes)', hint: 'How long a tier is reserved during checkout.' },
  { key: 'max_refund_tiers', label: 'Max refund policy tiers', hint: 'Cap on how many tiers an organizer may define.' },
  { key: 'min_refund_floor_pct', label: 'Minimum refund floor (%)', hint: 'No organizer policy may refund below this.' },
];

export function SuperAdminConfigPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const configQuery = useQuery({ queryKey: queryKeys.superAdmin.config(), queryFn: platformApi.scoringConfig });
  const [drafts, setDrafts] = useState({});

  const saveMutation = useMutation({
    mutationFn: ({ key, value }) => platformApi.setScoringConfig(key, value),
    onSuccess: (_d, { key }) => {
      qc.invalidateQueries({ queryKey: queryKeys.superAdmin.config() });
      setDrafts(d => { const next = { ...d }; delete next[key]; return next; });
      toast.success(`Saved ${key}`);
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const stored = Object.fromEntries((configQuery.data ?? []).map(r => [r.key, r.value]));

  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm adm--narrow">
        <header className="ws-head">
          <div><h1>Platform Config</h1></div>
        </header>
        <div className="adm-cfg">
          {CONFIG_FIELDS.map(({ key, label, hint }) => {
            const value = drafts[key] ?? stored[key] ?? '';
            const dirty = drafts[key] !== undefined && drafts[key] !== stored[key];
            return (
              <div key={key} className="input-wrapper">
                <label className="input-label" htmlFor={`cfg-${key}`}>{label}</label>
                <div className="adm-cfg__row">
                  <input
                    id={`cfg-${key}`}
                    type="number"
                    className="ws-field adm-cfg__input tnum"
                    value={value}
                    placeholder={configQuery.isPending ? 'Loading…' : 'Not set'}
                    onChange={e => setDrafts(d => ({ ...d, [key]: e.target.value }))}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    isDisabled={!dirty}
                    isLoading={saveMutation.isPending && saveMutation.variables?.key === key}
                    onClick={() => saveMutation.mutate({ key, value: Number(drafts[key]) })}
                  >
                    Save
                  </Button>
                </div>
                <span className="input-hint">{hint}</span>
              </div>
            );
          })}
          <StorageSweepPanel />

          <p className="adm-footnote">
            Prime Pass pricing, level thresholds and ban durations are still marked open in the system design, so they are not editable here yet.
          </p>
        </div>
      </div>
    </DashboardShell>
  );
}

// -- Storage sweep ------------------------------------------------
// Deleting media marks the row and leaves the file, so a mistake stays
// recoverable. Nothing reclaimed those files afterwards, which made
// every deletion a permanent storage charge for something no longer
// reachable. Preview and sweep are separate calls: anything that
// deletes files should say what it will delete before it does.
function StorageSweepPanel() {
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [result, setResult] = useState(null);

  const previewQuery = useQuery({
    queryKey: ['media', 'sweep-preview', days],
    queryFn: () => mediaMaintenanceApi.preview(days),
  });

  const sweep = useMutation({
    mutationFn: () => mediaMaintenanceApi.sweep(days),
    onSuccess: (data) => {
      setResult(data);
      previewQuery.refetch();
      toast.success(data.swept === 0 ? 'Nothing needed reclaiming.'
        : `Reclaimed ${data.swept} file${data.swept === 1 ? '' : 's'}.`);
      if (data.failed) toast.warning(`${data.failed} could not be deleted and will be retried.`);
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const count = previewQuery.data?.count ?? 0;
  const kb = previewQuery.data?.bytes_kb ?? 0;

  return (
    <section className="adm-sweep" aria-label="Storage maintenance">
      <h2 className="label-tracked adm-h2">Storage maintenance</h2>
      <p className="adm-help">
        Removed photos keep their file so a mistake can be undone. Once the undo window has passed the
        file is only costing storage, and this deletes it for good.
      </p>
      <div className="adm-sweep__row">
        <label className="adm-sweep__label">
          <span className="label-tracked adm-label">Keep removed files for</span>
          <select className="ws-field" value={days}
            onChange={(e) => { setDays(Number(e.target.value)); setResult(null); }}>
            {[7, 30, 90, 365].map(d => <option key={d} value={d}>{d} days</option>)}
          </select>
        </label>
        <p className="adm-sweep__status tnum" role="status">
          {previewQuery.isLoading ? 'Checking...'
            : count === 0 ? 'Nothing to reclaim.'
            : `${count} file${count === 1 ? '' : 's'} older than ${days} days${kb ? `, about ${Math.round(kb / 1024)}MB` : ''}.`}
        </p>
        <Button variant="danger" size="sm" isDisabled={count === 0 || previewQuery.isLoading}
          isLoading={sweep.isPending} onClick={() => sweep.mutate()}>
          Delete permanently
        </Button>
      </div>
      {result && (
        <p className="adm-sweep__result tnum">
          Reclaimed {result.swept}. {result.failed > 0
            ? `${result.failed} could not be deleted; their records were kept so the next run tries again.`
            : 'Nothing was left behind.'}
        </p>
      )}
    </section>
  );
}

// ── Super Admin: Audit Log ─────────────────────────────────────────
export function SuperAdminAuditLogPage() {
  const auditQuery = useQuery({ queryKey: queryKeys.superAdmin.auditLog({}), queryFn: platformApi.auditLog });
  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm">
        <header className="ws-head">
          <div><h1>Audit Log</h1></div>
        </header>
        <div className="ws-table-wrap">
          <table className="ws-table">
            <thead><tr><th>Action</th><th>Actor</th><th>Target</th><th>Changed</th><th>Timestamp</th></tr></thead>
            <tbody>
              {(auditQuery.data ?? []).map(log => (
                <tr key={log.id}>
                  <td><code className="adm-code">{log.action_type}</code></td>
                  <td>{log.actor}</td>
                  <td className="adm-muted">{log.target}</td>
                  <td><code className="adm-code adm-muted">{log.summary || '—'}</code></td>
                  <td className="adm-muted">{fmtWhen(log.timestamp)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </DashboardShell>
  );
}

// ── Super Admin: Trending Curation ─────────────────────────────────
export function SuperAdminTrendingPage() {
  const toast = useToast();
  const eventsQuery = useQuery({ queryKey: queryKeys.events.list({ curation: true }), queryFn: () => eventsApi.list({}) });
  const [featured, setFeatured] = useState([]);

  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm">
        <header className="ws-head">
          <div>
            <h1>Trending Curation</h1>
            <p>Add events to the featured/trending section on the home page. These are pinned above the algorithm-driven list.</p>
          </div>
        </header>
        <div className="ws-table-wrap">
          <table className="ws-table">
            <thead><tr><th>Event</th><th>Organizer</th><th className="num">Hypes</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {(eventsQuery.data ?? []).map(e => (
                <tr key={e.id}>
                  <td><strong>{e.title}</strong></td>
                  <td>{e.organizer?.name ?? '—'}</td>
                  <td className="num">{(e.hype_count ?? 0).toLocaleString('en-IN')}</td>
                  <td><EventStateChip state={e.state} /></td>
                  <td>
                    {featured.includes(e.id)
                      ? <Button variant="secondary" size="sm" onClick={() => { setFeatured(f => f.filter(id => id !== e.id)); toast.info('Removed from trending'); }}>Remove</Button>
                      : <Button variant="primary" size="sm" onClick={() => { setFeatured(f => [...f, e.id]); toast.success('Added to trending!'); }}>Pin</Button>
                    }
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </DashboardShell>
  );
}

// ── Super Admin Login ─────────────────────────────────────────────
export function SuperAdminLoginPage() {
  const navigate = useNavigate();
  const [code, setCode] = useState('ADMIN');
  const [error, setError] = useState('');

  const handleLogin = (e) => {
    e?.preventDefault();
    if (code.trim() === 'ADMIN') { navigate('/super/dashboard'); }
    else { setError('Invalid access code'); }
  };

  return (
    <div className="adm-login on-ink">
      <div className="adm-login__card">
        <p className="adm-login__logo">
          <ZapIcon size={24} filled /> Super Admin
        </p>
        <h1 className="adm-login__title">Restricted Access</h1>
        <form onSubmit={handleLogin} className="adm-login__form">
          <input type="password" className="input-field adm-login__code" placeholder="Access code (ADMIN)" value={code} onChange={e => { setCode(e.target.value); setError(''); }} />
          {error && <p className="adm-login__error">{error}</p>}
          <Button type="submit" variant="primary" fullWidth>Enter Dashboard</Button>
        </form>

        <div className="adm-login__foot">
          <p className="adm-login__hint">Access Code: ADMIN</p>
          <Button variant="ghost-canvas" size="sm" fullWidth onClick={() => handleLogin()}>
            1-Click Auto Login to Super Admin
          </Button>
        </div>
      </div>
    </div>
  );
}
