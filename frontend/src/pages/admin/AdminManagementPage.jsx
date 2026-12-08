// pages/admin/AdminManagementPage.jsx
// Grant and revoke admin roles. Admin access is a role on a normal
// Google account — there is no separate admin login — so granting it
// means finding an existing user and promoting them.
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { DashboardShell } from '@/components/layout';
import Button from '@/components/primitives/Button';
import { Avatar, Spinner } from '@/components/primitives/Primitives';
import { superAuthApi, platformApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { useAuth } from '@/lib/auth/AuthContext';
import { useToast } from '@/store/uiStore';
import '@/pages/pages.css';

/** "Mon 7 Dec, 4:14 PM", with the year only when it is not this one. */
const fmtWhen = (v) => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM, h:mm a' : 'EEE d MMM yyyy, h:mm a');
};

/** Search for a user, then run an action on the one you pick. */
function UserPicker({ actionLabel, onPick, isPending, extraControl }) {
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState(null);

  const searchQuery = useQuery({
    queryKey: ['users', 'search', q],
    queryFn: () => platformApi.searchUsers(q),
    enabled: q.trim().length >= 2,
  });

  return (
    <div className="adm-picker">
      <div className="input-wrapper">
        <label className="input-label" htmlFor="user-search">Find a user by name or email</label>
        <input
          id="user-search"
          className="ws-field"
          placeholder="e.g. vatsal@gmail.com"
          value={q}
          onChange={(e) => { setQ(e.target.value); setSelected(null); }}
        />
        <span className="input-hint">
          They must have signed in with Google at least once before they can be given a role.
        </span>
      </div>

      {searchQuery.isPending && q.trim().length >= 2 && (
        <div className="adm-status">
          <Spinner size="sm" /> <span>Searching…</span>
        </div>
      )}

      {searchQuery.data?.length === 0 && (
        <p className="adm-help">
          No user matches “{q}”. They need to sign in once first.
        </p>
      )}

      {(searchQuery.data ?? []).map(u => (
        <button
          key={u.id}
          onClick={() => setSelected(u)}
          className={`admin-user-row ${selected?.id === u.id ? 'admin-user-row--on' : ''}`}
          aria-pressed={selected?.id === u.id}
        >
          <Avatar name={u.full_name || u.email} src={u.avatar_url} size="sm" />
          <span className="admin-user-row__text">
            <span className="admin-user-row__name">{u.full_name || '—'}</span>
            <span className="admin-user-row__email">{u.email}</span>
          </span>
          {selected?.id === u.id && <span className="status-chip">Selected</span>}
        </button>
      ))}

      {selected && extraControl}

      <Button
        variant="primary"
        size="sm"
        isDisabled={!selected}
        isLoading={isPending}
        onClick={() => onPick(selected)}
      >
        {actionLabel}
      </Button>
    </div>
  );
}

export default function AdminManagementPage() {
  const { user } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [collegeId, setCollegeId] = useState('');

  const rolesQuery = useQuery({ queryKey: ['auth', 'my-roles'], queryFn: platformApi.myRoles });
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const superAdminsQuery = useQuery({ queryKey: ['super-admins'], queryFn: superAuthApi.admins });
  const collegeAdminsQuery = useQuery({ queryKey: ['college-admins'], queryFn: platformApi.collegeAdmins });
  const collegesQuery = useQuery({ queryKey: ['colleges'], queryFn: platformApi.colleges });

  // Approval is by email, not by picking an existing account: the point
  // is to grant access to someone who may never have signed in, so
  // searching the users table would not find them.
  const addSuper = useMutation({
    mutationFn: (email) => superAuthApi.addAdmin(email),
    onSuccess: (d, email) => {
      qc.invalidateQueries({ queryKey: ['super-admins'] });
      setNewAdminEmail('');
      // The grant stands even when the invite email fails; say so, so
      // the news gets passed on some other way.
      if (d?.invite_email?.sent === false) {
        toast.warning(`${email} can now sign in at /super, but the invite email didn't send. Let them know yourself.`, { duration: 10000 });
      } else {
        toast.success(`${email} can now sign in at /super. Invite email sent.`);
      }
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const removeSuper = useMutation({
    mutationFn: (adminId) => superAuthApi.removeAdmin(adminId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['super-admins'] });
      toast.info('Super admin access removed.');
    },
    onError: (e) => toast.error(apiError(e)),
  });

  const addCollege = useMutation({
    mutationFn: (u) => platformApi.addCollegeAdmin(u.id, collegeId),
    onSuccess: (d, u) => {
      qc.invalidateQueries({ queryKey: ['college-admins'] });
      if (d?.invite_email?.sent === false) {
        toast.warning(`${u.email} now administers that college, but the email didn't send. Let them know yourself.`, { duration: 10000 });
      } else {
        toast.success(`${u.email} now administers that college.`);
      }
    },
    onError: (e) => toast.error(apiError(e)),
  });

  if (rolesQuery.isPending) {
    return (
      <DashboardShell orgId={null} sidebarType="super-admin">
        <div className="adm-status adm-status--center">
          <Spinner size="lg" />
        </div>
      </DashboardShell>
    );
  }

  if (!rolesQuery.data?.is_super_admin) {
    return (
      <DashboardShell orgId={null} sidebarType="super-admin">
        <div className="empty-state">
          <h2 className="empty-state__title">Super admin only</h2>
          <p className="empty-state__sub">
            You&apos;re signed in as {user?.email}, which doesn&apos;t have super admin access.
          </p>
        </div>
      </DashboardShell>
    );
  }

  const superAdmins = superAdminsQuery.data ?? { admins: [], bootstrap_emails: [] };

  return (
    <DashboardShell orgId={null} sidebarType="super-admin">
      <div className="adm adm--mid">
        <header className="ws-head">
          <div>
            <h1>Admin Access</h1>
            <p>Super admins sign in at /super with an emailed code. College admins use their normal account.</p>
          </div>
        </header>

        {/* ── Super admins ── */}
        <section className="adm-block">
          <h2 className="adm-h2-lg">Super admins</h2>

          {superAdmins.bootstrap_emails.length > 0 && (
            <div className="adm-note">
              <p className="label-tracked adm-label">From server config</p>
              <p className="adm-note__body">
                {superAdmins.bootstrap_emails.join(', ')}
              </p>
              <p className="adm-help">
                Set via SUPER_ADMIN_EMAILS so there is always a way in. Change it on the server, not here.
              </p>
            </div>
          )}

          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead><tr><th>Email</th><th>Signed in</th><th>Last login</th><th><span className="visually-hidden">Actions</span></th></tr></thead>
              <tbody>
                {superAdmins.admins.length === 0 && (
                  <tr className="adm-empty-row"><td colSpan={4}>
                    No super admins approved yet.
                  </td></tr>
                )}
                {superAdmins.admins.map(a => (
                  <tr key={a.id}>
                    <td><strong>{a.email}</strong></td>
                    <td>
                      <span className={`status-chip ${a.user_id ? 'status-chip--ok' : ''}`}>
                        {a.user_id ? 'Yes' : 'Never'}
                      </span>
                    </td>
                    <td className="adm-muted">
                      {a.last_login_at ? fmtWhen(a.last_login_at) : '—'}
                    </td>
                    <td>
                      {(a.email || '').toLowerCase() !== (user?.email || '').toLowerCase() && (
                        <Button variant="danger" size="sm"
                          isLoading={removeSuper.isPending && removeSuper.variables === a.id}
                          onClick={() => removeSuper.mutate(a.id)}>Remove</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <form
            className="adm-form"
            onSubmit={(e) => { e.preventDefault(); if (newAdminEmail.includes('@')) addSuper.mutate(newAdminEmail.trim().toLowerCase()); }}
          >
            <div className="adm-form__field">
              <label className="label-tracked adm-label" htmlFor="new-admin">
                Approve an email
              </label>
              <input
                id="new-admin"
                type="email"
                className="ws-field"
                placeholder="colleague@example.com"
                value={newAdminEmail}
                onChange={(e) => setNewAdminEmail(e.target.value)}
              />
            </div>
            <Button variant="primary" size="sm" type="submit"
              isDisabled={!newAdminEmail.includes('@')} isLoading={addSuper.isPending}>
              Approve
            </Button>
          </form>
          <p className="adm-help">
            They sign in at <strong>/super</strong> with this address and a emailed code. No account needed beforehand.
          </p>
        </section>

        {/* ── College admins ── */}
        <section className="adm-block">
          <h2 className="adm-h2-lg">College admins</h2>

          <div className="ws-table-wrap">
            <table className="ws-table">
              <thead><tr><th>Admin</th><th>Email</th><th>College</th><th>Status</th></tr></thead>
              <tbody>
                {(collegeAdminsQuery.data ?? []).length === 0 && (
                  <tr className="adm-empty-row"><td colSpan={4}>
                    No college admins yet.
                  </td></tr>
                )}
                {(collegeAdminsQuery.data ?? []).map(a => (
                  <tr key={a.id}>
                    <td>{a.user?.full_name || '—'}</td>
                    <td className="adm-muted">{a.user?.email}</td>
                    <td>{a.college?.name || '—'}</td>
                    <td>
                      <span className={`status-chip ${a.status === 'active' ? 'status-chip--ok' : ''}`}>
                        {a.status ? `${a.status[0].toUpperCase()}${a.status.slice(1)}` : a.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <UserPicker
            actionLabel="Make college admin"
            isPending={addCollege.isPending}
            onPick={(u) => {
              if (!collegeId) { toast.warning('Pick a college first.'); return; }
              addCollege.mutate(u);
            }}
            extraControl={
              <div className="input-wrapper">
                <label className="input-label" htmlFor="college-select">College</label>
                <select
                  id="college-select"
                  className="ws-field"
                  value={collegeId}
                  onChange={(e) => setCollegeId(e.target.value)}
                >
                  <option value="">Select a college…</option>
                  {(collegesQuery.data ?? []).map(c => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
            }
          />
        </section>
      </div>
    </DashboardShell>
  );
}
