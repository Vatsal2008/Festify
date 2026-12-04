// lib/workspace.js — attendee vs organizer mode, and what each org lets
// this user do.
//
// Capabilities come from GET /auth/my-roles (per org), the same names the
// API enforces. The UI only hides what the API would refuse anyway; it is
// never the check that matters.
import { useCallback, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthContext';
import { platformApi } from '@/lib/api/endpoints';

export const CAPS = {
  EVENTS_EDIT: 'events.edit',
  SALES_VIEW: 'sales.view',
  ATTENDEES_VIEW: 'attendees.view',
  CHECKIN_ASSIST: 'checkin.assist',
  SCANNER_USE: 'scanner.use',
  PAYOUTS_VIEW: 'payouts.view',
  ROLES_MANAGE: 'roles.manage',
};

export const ROLE_LABELS = { owner: 'Owner', manager: 'Manager', staff: 'Staff', security: 'Security' };

export function useMyRoles() {
  const { isAuthenticated } = useAuth();
  return useQuery({
    queryKey: ['auth', 'my-roles'],
    queryFn: platformApi.myRoles,
    enabled: isAuthenticated,
    staleTime: 5 * 60_000,
  });
}

/** Orgs the user belongs to: [{ org_id, org_name, role, capabilities }]. */
export function useMyOrgs() {
  const q = useMyRoles();
  return { ...q, orgs: q.data?.orgs ?? [] };
}

/** { org, can(cap...), isLoading } for one org. */
export function useOrgAccess(orgId) {
  const { orgs, isLoading, isError, refetch } = useMyOrgs();
  const org = orgs.find((o) => o.org_id === orgId) || null;
  const caps = new Set(org?.capabilities ?? []);
  const can = (...wanted) => wanted.some((c) => caps.has(c));
  return { org, can, isLoading, isError, refetch };
}

// ── per-user preferences (mode, last org) ────────────────────────
// localStorage, keyed by user id, so a shared laptop does not carry one
// person's organizer view into another's session.

const listeners = new Set();
const prefKey = (userId) => `festify_ws:${userId}`;

function readPrefs(userId) {
  if (!userId) return {};
  try {
    return JSON.parse(localStorage.getItem(prefKey(userId)) || '{}');
  } catch {
    return {};
  }
}

export function writePrefs(userId, patch) {
  if (!userId) return;
  localStorage.setItem(prefKey(userId), JSON.stringify({ ...readPrefs(userId), ...patch }));
  listeners.forEach((l) => l());
}

export function useWorkspacePrefs() {
  const { user } = useAuth();
  const userId = user?.id;
  const raw = useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => (userId ? localStorage.getItem(prefKey(userId)) : null),
  );
  let prefs = {};
  try { prefs = JSON.parse(raw || '{}'); } catch { prefs = {}; }
  const set = useCallback((patch) => writePrefs(userId, patch), [userId]);
  return { mode: prefs.mode || 'attendee', lastOrgId: prefs.lastOrgId, set };
}

/** Where "switch to organizer" goes: the last org used, else the first. */
export function organizerHome(orgs, lastOrgId) {
  const target = orgs.find((o) => o.org_id === lastOrgId) || orgs[0];
  return target ? `/org/${target.org_id}` : null;
}

/** Nav for the organizer workspace; each item lists the capabilities that unlock it. */
export function orgNav(orgId) {
  const base = `/org/${orgId}`;
  return [
    { to: base, label: 'Overview', end: true, caps: null },
    { to: `${base}/events`, label: 'Events', caps: [CAPS.EVENTS_EDIT] },
    { to: `${base}/attendees`, label: 'Attendees', caps: [CAPS.ATTENDEES_VIEW] },
    { to: `${base}/sales`, label: 'Sales', caps: [CAPS.SALES_VIEW] },
    { to: `${base}/gate`, label: 'Gate', caps: [CAPS.SCANNER_USE, CAPS.CHECKIN_ASSIST, CAPS.EVENTS_EDIT] },
    { to: `${base}/team`, label: 'Team', caps: [CAPS.ROLES_MANAGE, CAPS.EVENTS_EDIT] },
    { to: `${base}/payouts`, label: 'Payouts', caps: [CAPS.PAYOUTS_VIEW] },
  ];
}
