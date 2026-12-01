// lib/permissions.js — permission names, mirroring backend/app/rbac.py.
//
// The server returns each membership's permission list (/auth/me and the
// dashboard response) and the UI renders from that, so these are only names
// to ask "can I?" with -- the mapping from role to permission lives in one
// place, on the server, and is enforced there.
export const P = {
  MEMBER: 'org.member',
  MANAGE_ROLES: 'org.manage_roles',
  VIEW_PAYOUTS: 'org.view_payouts',
  MANAGE_EVENTS: 'event.manage',
  VIEW_SALES: 'event.view_sales',
  VIEW_ATTENDEES: 'event.view_attendees',
  CHECKIN_SUPPORT: 'gate.checkin_support',
  SCAN: 'gate.scan',
  MANAGE_GATE: 'gate.manage',
};

export const ROLE_LABEL = {
  owner: 'Owner',
  manager: 'Manager',
  staff: 'Staff',
  security: 'Security',
};

export const ROLE_BLURB = {
  owner: 'Everything, including payouts and the team.',
  manager: 'Create and edit events, see sales and attendees, run the gate.',
  staff: 'See attendees and help at check-in.',
  security: 'Scan tickets at the gate. Nothing else.',
};

export const can = (permissions, permission) => !!permissions?.includes(permission);
