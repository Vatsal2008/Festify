// components/layout/OrgShell.jsx — the organizer workspace.
//
// Its own chrome, separate from the attendee app (the control booth): an
// ink bar with the wordmark, the org picker and the switch back to
// attendee mode, and a paper rail that lists only what this member's role
// can use. Mobile gets the same nav as a scrollable row of tabs instead
// of a rail.
import { useEffect } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '@/lib/auth/AuthContext';
import { orgNav, ROLE_LABELS, useMyOrgs, useOrgAccess, useWorkspacePrefs } from '@/lib/workspace';
import { Skeleton } from '@/components/primitives/Primitives';
import Button from '@/components/primitives/Button';
import './org-shell.css';

function OrgPicker({ orgId }) {
  const { orgs } = useMyOrgs();
  const navigate = useNavigate();
  const current = orgs.find((o) => o.org_id === orgId);
  if (orgs.length <= 1) {
    return <span className="org-shell__org-name">{current?.org_name || 'Organization'}</span>;
  }
  return (
    <label className="org-shell__picker">
      <span className="visually-hidden">Organization</span>
      <select value={orgId} onChange={(e) => navigate(`/org/${e.target.value}`)}>
        {orgs.map((o) => <option key={o.org_id} value={o.org_id}>{o.org_name || 'Untitled org'}</option>)}
      </select>
    </label>
  );
}

function NoAccess() {
  return (
    <div className="org-shell__state" role="alert">
      <h1 className="type-heading-lg">You&apos;re not on this team</h1>
      <p>This organization&apos;s workspace is only open to its members. If you should have access, ask its Owner to add you.</p>
      <Link className="org-shell__back" to="/">Back to Festify</Link>
    </div>
  );
}

/** Body for a page whose capability this member lacks. */
export function NeedsCapability({ what = 'this page' }) {
  return (
    <div className="org-shell__state" role="alert">
      <h1 className="type-heading-lg">Not available for your role</h1>
      <p>Your role in this organization doesn&apos;t include {what}. The Owner can change roles under Team.</p>
    </div>
  );
}

export default function OrgShell({ orgId, children }) {
  const { user } = useAuth();
  const { org, can, isLoading, isError, refetch } = useOrgAccess(orgId);
  const { set } = useWorkspacePrefs();

  // Entering the workspace is choosing organizer mode, for this org.
  useEffect(() => {
    if (org && user?.id) set({ mode: 'organizer', lastOrgId: orgId });
  }, [org, orgId, user?.id, set]);

  const nav = orgNav(orgId).filter((item) => !item.caps || can(...item.caps));

  let body = children;
  if (isLoading) {
    body = (
      <div className="org-shell__loading" aria-busy="true" aria-label="Loading workspace">
        <Skeleton height={36} width="40%" />
        <Skeleton height={120} />
        <Skeleton height={240} />
      </div>
    );
  } else if (isError) {
    body = (
      <div className="org-shell__state" role="alert">
        <h1 className="type-heading-lg">Couldn&apos;t load your teams</h1>
        <Button variant="primary" size="sm" onClick={() => refetch()}>Retry</Button>
      </div>
    );
  } else if (!org) {
    body = <NoAccess />;
  }

  return (
    <div className="org-shell">
      <a href="#org-content" className="skip-link">Skip to content</a>
      <header className="org-shell__bar on-ink">
        <Link to={`/org/${orgId}`} className="org-shell__logo" aria-label="Organizer overview">
          festify<span aria-hidden="true">.</span>
        </Link>
        <span className="org-shell__mode" aria-hidden="true">Organizer</span>
        <OrgPicker orgId={orgId} />
        <Link
          to="/"
          className="org-shell__switch"
          onClick={() => set({ mode: 'attendee' })}
        >
          Attendee view
        </Link>
      </header>

      {org && (
        <nav className="org-shell__nav" aria-label="Organizer">
          <ul role="list">
            {nav.map((item) => (
              <li key={item.to}>
                <NavLink to={item.to} end={item.end} className="org-shell__link">
                  {item.label}
                </NavLink>
              </li>
            ))}
          </ul>
          <p className="org-shell__role">
            {ROLE_LABELS[org.role] || org.role}
          </p>
        </nav>
      )}

      <main id="org-content" className="org-shell__content" tabIndex={-1}>
        {body}
      </main>
    </div>
  );
}
