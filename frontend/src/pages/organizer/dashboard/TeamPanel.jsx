// TeamPanel — who is on the team and what they can do.
//
// Owners can add, re-role and remove people; managers can see the roster.
// The server refuses removing the last owner; the UI also disables it so
// the failure is explained before it happens, not after.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { orgDashboardApi } from '@/lib/api/endpoints';
import { apiError } from '@/lib/api/client';
import { useToast } from '@/store/uiStore';
import { P, ROLE_BLURB, ROLE_LABEL, can } from '@/lib/permissions';
import { Badge, Btn, DataState, EmptyState, ListSkeleton } from '@/ui';

const ROLES = ['owner', 'manager', 'staff', 'security'];
const norm = (r) => ({ leader: 'owner', ticket_checker: 'security' }[r] || r);

export default function TeamPanel({ orgId, permissions }) {
  const editable = can(permissions, P.MANAGE_ROLES);
  const qc = useQueryClient();
  const toast = useToast();
  const key = ['org', orgId, 'team'];
  const query = useQuery({ queryKey: key, queryFn: () => orgDashboardApi.team(orgId), staleTime: 15_000 });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('staff');

  const done = (msg) => () => { toast.success(msg); qc.invalidateQueries({ queryKey: key }); qc.invalidateQueries({ queryKey: ['org', orgId, 'dashboard'] }); };
  const fail = (e) => toast.error(apiError(e));

  const add = useMutation({
    mutationFn: () => orgDashboardApi.addMember(orgId, { email: email.trim(), role }),
    onSuccess: () => { setEmail(''); done('Added to the team')(); },
    onError: fail,
  });
  const change = useMutation({ mutationFn: ({ id, role: r }) => orgDashboardApi.changeRole(orgId, id, r), onSuccess: done('Role updated'), onError: fail });
  const remove = useMutation({ mutationFn: (id) => orgDashboardApi.removeMember(orgId, id), onSuccess: done('Removed'), onError: fail });

  const owners = (query.data ?? []).filter((m) => norm(m.role) === 'owner').length;

  return (
    <div className="fx-stack" style={{ '--fx-gap': '24px' }}>
      {editable && (
        <form className="fx-card fx-stack" onSubmit={(e) => { e.preventDefault(); if (email.trim()) add.mutate(); }}>
          <h2 className="fx-h3">Add someone</h2>
          <div className="dash-form">
            <label className="fx-grow">
              <span className="fx-sr">Their email</span>
              <input className="fx-field" type="email" required placeholder="Their Festify email" value={email}
                onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
            </label>
            <label>
              <span className="fx-sr">Role</span>
              <select className="fx-field" value={role} onChange={(e) => setRole(e.target.value)}>
                {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
              </select>
            </label>
            <Btn type="submit" variant="primary" loading={add.isPending}>Add</Btn>
          </div>
          <p className="fx-muted" style={{ margin: 0, fontSize: 'var(--fx-text-small)' }}>
            {ROLE_BLURB[role]} They need to have signed in to Festify once.
          </p>
        </form>
      )}

      <DataState
        query={query}
        skeleton={<ListSkeleton rows={3} height={68} />}
        empty={<EmptyState title="Just you so far">Add teammates and choose what each can do.</EmptyState>}
      >
        {(members) => (
          <ul className="fx-list-reset fx-stack" style={{ '--fx-gap': '10px' }}>
            {members.map((m) => {
              const r = norm(m.role);
              const lastOwner = r === 'owner' && owners <= 1;
              return (
                <li key={m.id} className="fx-card dash-member">
                  <div className="fx-grow">
                    <p className="fx-h3">{m.user?.full_name || m.user?.email || 'Team member'}</p>
                    <p className="fx-muted" style={{ margin: '2px 0 0', fontSize: 'var(--fx-text-small)', overflowWrap: 'anywhere' }}>{m.user?.email}</p>
                  </div>
                  {editable ? (
                    <div className="fx-row fx-row--nowrap" style={{ '--fx-gap': '8px' }}>
                      <label>
                        <span className="fx-sr">Role for {m.user?.full_name || 'member'}</span>
                        <select className="fx-field" style={{ minHeight: 40, width: 'auto' }} value={r} disabled={change.isPending || lastOwner}
                          title={lastOwner ? 'Make someone else an owner first' : undefined}
                          onChange={(e) => change.mutate({ id: m.id, role: e.target.value })}>
                          {ROLES.map((x) => <option key={x} value={x}>{ROLE_LABEL[x]}</option>)}
                        </select>
                      </label>
                      <Btn size="sm" variant="ghost" disabled={lastOwner || remove.isPending}
                        onClick={() => { if (window.confirm(`Remove ${m.user?.full_name || 'this person'} from the team?`)) remove.mutate(m.id); }}>
                        Remove
                      </Btn>
                    </div>
                  ) : (
                    <Badge tone="info">{ROLE_LABEL[r] || r}</Badge>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </DataState>
    </div>
  );
}
