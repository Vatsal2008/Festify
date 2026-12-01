// App.jsx — Complete router tree for Festify
//
// Every page except the landing page is loaded on demand. Before this the
// whole app -- super-admin tools, the organizer suite, the QR scanner -- was
// one 686 kB script that every visitor downloaded and parsed before seeing
// anything. Now a visitor to "/" gets the landing page and its shared code;
// the rest arrives when they navigate (and is prefetched on hover).
import { lazy, Suspense, useEffect } from 'react';
import { Routes, Route, Navigate, useLocation, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthContext';
import { platformApi } from '@/lib/api/endpoints';
import { Spinner } from '@/components/primitives/Primitives';
import ToastContainer from '@/components/primitives/ToastContainer';
import ErrorBoundary from '@/components/ErrorBoundary';
import { Btn, Container, EmptyState } from '@/ui';
import HomePage from '@/pages/discovery/HomePage';

/** React.lazy for a module with several named exports. */
const lazyNamed = (loader, name) => lazy(() => loader().then((m) => ({ default: m[name] })));

// ── Discovery ──────────────────────────────────────────────────────
const EventDetailPage = lazy(() => import('@/pages/discovery/EventDetailPage'));
const SearchPage      = lazy(() => import('@/pages/discovery/SearchPage'));

// ── Auth ───────────────────────────────────────────────────────────
const LoginPage      = lazy(() => import('@/pages/auth/LoginPage'));
const OnboardingPage = lazyNamed(() => import('@/pages/auth/LoginPage'), 'OnboardingPage');

// ── Attendee ───────────────────────────────────────────────────────
const ProfilePage        = lazy(() => import('@/pages/attendee/ProfilePage'));
const TicketWalletPage   = lazy(() => import('@/pages/attendee/TicketPages'));
const TicketDetailPage   = lazyNamed(() => import('@/pages/attendee/TicketPages'), 'TicketDetailPage');
const WishlistPage       = lazyNamed(() => import('@/pages/attendee/OtherAttendeePages'), 'WishlistPage');
const FollowingPage      = lazyNamed(() => import('@/pages/attendee/OtherAttendeePages'), 'FollowingPage');
const MyReviewsPage      = lazyNamed(() => import('@/pages/attendee/OtherAttendeePages'), 'MyReviewsPage');
const NotificationsPage  = lazy(() => import('@/pages/attendee/NotificationsPage'));
const JoinGroupPage      = lazy(() => import('@/pages/attendee/JoinGroupPage'));
const PrimePassPage      = lazy(() => import('@/pages/attendee/PrimePassPage'));

// ── Organizer ──────────────────────────────────────────────────────
const OrganizerApplicationPage = lazy(() => import('@/pages/organizer/OrganizerApplicationPage'));
const OrgDashboardPage = lazy(() => import('@/pages/organizer/dashboard/OrgDashboardPage'));
const EventOpsPage     = lazy(() => import('@/pages/organizer/dashboard/EventOpsPage'));
const EventManagePage  = lazy(() => import('@/pages/organizer/EventManagePage'));
const EventMediaPage   = lazy(() => import('@/pages/organizer/EventMediaPage'));
const EventBuilderPage = lazyNamed(() => import('@/pages/organizer/OrgPages'), 'EventBuilderPage');
const BulkRequestsPage = lazyNamed(() => import('@/pages/organizer/OrgPages'), 'BulkRequestsPage');
const OrgMembersPage   = lazyNamed(() => import('@/pages/organizer/OrgPages'), 'OrgMembersPage');
const OrgChatPage      = lazyNamed(() => import('@/pages/organizer/OrgPages'), 'OrgChatPage');
const OrgEventsPage    = lazyNamed(() => import('@/pages/organizer/OrgPages'), 'OrgEventsPage');
const OrgAnalyticsPage = lazyNamed(() => import('@/pages/organizer/OrgPages'), 'OrgAnalyticsPage');

// ── Gate scanner (no sign-in, installable, works offline) ──────────
const GatePage = lazy(() => import('@/pages/gate/GatePage'));

// ── Admin ──────────────────────────────────────────────────────────
const admin = () => import('@/pages/admin/AdminPages');
const CollegeAdminApplicationsPage = lazyNamed(admin, 'CollegeAdminApplicationsPage');
const CollegeAdminEventsPage       = lazyNamed(admin, 'CollegeAdminEventsPage');
const CollegeAdminAnalyticsPage    = lazyNamed(admin, 'CollegeAdminAnalyticsPage');
const SuperAdminDashboardPage      = lazyNamed(admin, 'SuperAdminDashboardPage');
const SuperAdminOrganizersPage     = lazyNamed(admin, 'SuperAdminOrganizersPage');
const SuperAdminSupportPage        = lazyNamed(admin, 'SuperAdminSupportPage');
const SuperAdminConfigPage         = lazyNamed(admin, 'SuperAdminConfigPage');
const SuperAdminAuditLogPage       = lazyNamed(admin, 'SuperAdminAuditLogPage');
const SuperAdminTrendingPage       = lazyNamed(admin, 'SuperAdminTrendingPage');
const AdminManagementPage = lazy(() => import('@/pages/admin/AdminManagementPage'));
const SuperAdminGate      = lazy(() => import('@/pages/admin/SuperAdminGate'));
const SuperLoginPage      = lazy(() => import('@/pages/admin/SuperLoginPage'));
const SuperAdminEventsPage = lazy(() => import('@/pages/admin/SuperAdminEventsPage'));

// ── Scroll to Top on Navigation ───────────────────────────────────
function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

function LoadingScreen() {
  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--color-canvas)' }}>
      <Spinner size="lg" />
    </div>
  );
}

// ── Route guards ───────────────────────────────────────────────────
// These are for the person's benefit -- they stop a stranger landing on a
// page that can only show them errors. They are NOT the access control:
// every API route checks the caller's role on the server.
function RequireAuth({ children }) {
  const { isAuthenticated, isLoading } = useAuth();
  if (isLoading) return <LoadingScreen />;
  if (!isAuthenticated) { sessionStorage.setItem('festify_return_url', window.location.pathname); return <Navigate to="/login" replace />; }
  return children;
}

function NoAccess({ title = 'You don’t have access to this', children, back = '/' }) {
  return (
    <Container className="fx-section">
      <EmptyState title={title} action={<Btn to={back}>Go back</Btn>}>
        {children ?? 'If you think this is a mistake, ask the organizer’s owner to check your role.'}
      </EmptyState>
    </Container>
  );
}

/** Organizer pages: the signed-in user must belong to :orgId, with `permission` if one is given. */
function RequireOrg({ permission, children }) {
  const { orgId } = useParams();
  const { user } = useAuth();
  const membership = user?.org_memberships?.find((m) => m.org_id === orgId);
  if (!membership) return <NoAccess title="This isn’t your organizer account" back="/me" />;
  if (permission && !membership.permissions?.includes(permission)) {
    return (
      <NoAccess title={`The ${membership.role} role can’t open this`} back={`/org/${orgId}/dashboard`}>
        Ask an owner to change your role if you need it.
      </NoAccess>
    );
  }
  return children;
}

/** College-admin pages: only people who administer a college (or super admins). */
function RequireCollegeAdmin({ children }) {
  const roles = useQuery({ queryKey: ['my-roles'], queryFn: platformApi.myRoles, staleTime: 5 * 60_000 });
  if (roles.isPending) return <LoadingScreen />;
  const allowed = roles.data?.is_super_admin || (roles.data?.college_admin_of?.length ?? 0) > 0;
  return allowed ? children : <NoAccess title="This area is for college admins" back="/me" />;
}

function NotFoundPage() {
  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: 'var(--color-ink)', color: 'var(--color-canvas)', gap: 'var(--space-xl)', textAlign: 'center', padding: 'var(--space-xl)' }}>
      <p style={{ fontFamily: 'var(--font-display)', fontSize: 120, lineHeight: 1, fontWeight: 800, color: 'var(--color-accent)' }}>404</p>
      <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 'var(--text-display-md)', fontWeight: 700 }}>Page not found</h1>
      <p style={{ fontFamily: 'var(--font-body)', fontSize: 'var(--text-body-md)', color: 'rgba(251, 247, 240,0.7)' }}>The page you're looking for doesn't exist or has moved.</p>
      <a
        href="/"
        className="impact-flash-on-active"
        style={{ background: 'var(--color-accent)', color: 'var(--color-canvas)', border: '2px solid var(--color-canvas)', padding: '12px 32px', fontFamily: 'var(--font-ui)', fontWeight: 700, textDecoration: 'none', fontSize: 16 }}
      >
        Back to Home
      </a>
    </div>
  );
}

const authed = (el) => <RequireAuth>{el}</RequireAuth>;
const org = (el, permission) => <RequireAuth><RequireOrg permission={permission}>{el}</RequireOrg></RequireAuth>;
const collegeAdmin = (el) => <RequireAuth><RequireCollegeAdmin>{el}</RequireCollegeAdmin></RequireAuth>;

function ScanRedirect() {
  const { orgId, eventId } = useParams();
  return <Navigate to={`/org/${orgId}/events/${eventId}/ops?tab=gate`} replace />;
}

export default function App() {
  return (
    <>
      <ScrollToTop />
      <ErrorBoundary>
        <Suspense fallback={<LoadingScreen />}>
          <Routes>
            {/* ── Public ── */}
            <Route path="/"          element={<HomePage />} />
            <Route path="/events/:id" element={<EventDetailPage />} />
            <Route path="/search"    element={<SearchPage />} />
            <Route path="/login"     element={<LoginPage />} />
            <Route path="/onboarding" element={<OnboardingPage />} />

            {/* ── Gate scanner: its own door, no account ── */}
            <Route path="/gate"          element={<GatePage />} />
            <Route path="/gate/:eventId" element={<GatePage />} />

            {/* ── Attendee (auth required) ── */}
            <Route path="/me"                element={authed(<ProfilePage />)} />
            <Route path="/me/tickets"        element={authed(<TicketWalletPage />)} />
            <Route path="/me/tickets/:id"    element={authed(<TicketDetailPage />)} />
            <Route path="/me/following"      element={authed(<FollowingPage />)} />
            <Route path="/me/reviews"        element={authed(<MyReviewsPage />)} />
            <Route path="/me/groups"         element={authed(<JoinGroupPage />)} />
            <Route path="/me/wishlist"       element={authed(<WishlistPage />)} />
            <Route path="/me/prime-pass"     element={authed(<PrimePassPage />)} />
            <Route path="/me/notifications"  element={authed(<NotificationsPage />)} />
            <Route path="/organizer-application" element={authed(<OrganizerApplicationPage />)} />

            {/* ── Organizer: membership required, and a role where the page needs one ── */}
            <Route path="/org/:orgId/dashboard"                      element={org(<OrgDashboardPage />)} />
            <Route path="/org/:orgId/events"                         element={org(<OrgEventsPage />)} />
            <Route path="/org/:orgId/events/new"                     element={org(<EventBuilderPage />, 'event.manage')} />
            <Route path="/org/:orgId/events/:eventId/ops"            element={org(<EventOpsPage />)} />
            <Route path="/org/:orgId/events/:eventId/scan"           element={org(<ScanRedirect />)} />
            <Route path="/org/:orgId/events/:eventId/bulk-requests"  element={org(<BulkRequestsPage />, 'event.manage')} />
            <Route path="/org/:orgId/events/:eventId/manage"         element={org(<EventManagePage />, 'event.manage')} />
            <Route path="/org/:orgId/events/:eventId/media"          element={org(<EventMediaPage />, 'event.manage')} />
            <Route path="/org/:orgId/members"                        element={org(<OrgMembersPage />, 'event.manage')} />
            <Route path="/org/:orgId/chat"                           element={org(<OrgChatPage />, 'event.manage')} />
            <Route path="/org/:orgId/analytics"                      element={org(<OrgAnalyticsPage />, 'event.view_sales')} />

            {/* ── College Admin ── */}
            {/* Access is a role on the normal account. The pages are only
                shown to people who hold it; the API enforces the
                college_admins check on every request regardless. */}
            <Route path="/admin"              element={collegeAdmin(<CollegeAdminApplicationsPage />)} />
            <Route path="/admin/applications" element={collegeAdmin(<CollegeAdminApplicationsPage />)} />
            <Route path="/admin/events"       element={collegeAdmin(<CollegeAdminEventsPage />)} />
            <Route path="/admin/analytics"    element={collegeAdmin(<CollegeAdminAnalyticsPage />)} />

            {/* ── Super Admin ── */}
            {/* Every super admin route sits behind the emailed-code gate. */}
            <Route path="/super" element={<SuperLoginPage />} />
            <Route path="/super/dashboard"          element={<SuperAdminGate><SuperAdminDashboardPage /></SuperAdminGate>} />
            <Route path="/super/college-admins"     element={<SuperAdminGate><AdminManagementPage /></SuperAdminGate>} />
            <Route path="/super/admin-access"       element={<SuperAdminGate><AdminManagementPage /></SuperAdminGate>} />
            <Route path="/super/applications"       element={<SuperAdminGate><CollegeAdminApplicationsPage /></SuperAdminGate>} />
            <Route path="/super/organizers"         element={<SuperAdminGate><SuperAdminOrganizersPage /></SuperAdminGate>} />
            <Route path="/super/support-tickets"    element={<SuperAdminGate><SuperAdminSupportPage /></SuperAdminGate>} />
            <Route path="/super/events"             element={<SuperAdminGate><SuperAdminEventsPage /></SuperAdminGate>} />
            <Route path="/super/config"             element={<SuperAdminGate><SuperAdminConfigPage /></SuperAdminGate>} />
            <Route path="/super/audit-log"          element={<SuperAdminGate><SuperAdminAuditLogPage /></SuperAdminGate>} />
            <Route path="/super/trending-curation"  element={<SuperAdminGate><SuperAdminTrendingPage /></SuperAdminGate>} />

            {/* ── 404 ── */}
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </Suspense>
      </ErrorBoundary>

      {/* Global toast container */}
      <ToastContainer />

      {/* Inline animation for scanner sweep */}
      <style>{`@keyframes scanner-sweep { 0%, 100% { top: 0; opacity: 0.8; } 50% { top: calc(100% - 2px); opacity: 1; } }`}</style>
    </>
  );
}
