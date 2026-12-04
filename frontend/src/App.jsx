// App.jsx — Complete router tree for Festify
//
// Every page but the landing page is its own chunk, loaded when its route
// is first visited: the first paint no longer downloads the organizer,
// admin and scanner code an attendee never opens.
import { lazy, Suspense, useEffect } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '@/lib/auth/AuthContext';
import { Spinner } from '@/components/primitives/Primitives';
import ToastContainer from '@/components/primitives/ToastContainer';
import ErrorBoundary from '@/components/ErrorBoundary';
import { organizerHome, useMyOrgs, useWorkspacePrefs } from '@/lib/workspace';
import HomePage from '@/pages/discovery/HomePage';

const named = (loader, name) => lazy(() => loader().then((m) => ({ default: m[name] })));

// ── Discovery ──────────────────────────────────────────────────────
const EventDetailPage = lazy(() => import('@/pages/discovery/EventDetailPage'));
const SearchPage      = lazy(() => import('@/pages/discovery/SearchPage'));

// ── Auth ───────────────────────────────────────────────────────────
const loginPages     = () => import('@/pages/auth/LoginPage');
const LoginPage      = lazy(loginPages);
const OnboardingPage = named(loginPages, 'OnboardingPage');

// ── Attendee ───────────────────────────────────────────────────────
const ticketPages       = () => import('@/pages/attendee/TicketPages');
const otherAttendee     = () => import('@/pages/attendee/OtherAttendeePages');
const ProfilePage       = lazy(() => import('@/pages/attendee/ProfilePage'));
const TicketWalletPage  = lazy(ticketPages);
const TicketDetailPage  = named(ticketPages, 'TicketDetailPage');
const WishlistPage      = named(otherAttendee, 'WishlistPage');
const FollowingPage     = named(otherAttendee, 'FollowingPage');
const MyReviewsPage     = named(otherAttendee, 'MyReviewsPage');
const NotificationsPage = lazy(() => import('@/pages/attendee/NotificationsPage'));
const JoinGroupPage     = lazy(() => import('@/pages/attendee/JoinGroupPage'));
const PrimePassPage     = lazy(() => import('@/pages/attendee/PrimePassPage'));

// ── Organizer ──────────────────────────────────────────────────────
const orgPages        = () => import('@/pages/organizer/OrgPages');
const workspace       = () => import('@/pages/organizer/WorkspacePages');
const OrganizerApplicationPage = lazy(() => import('@/pages/organizer/OrganizerApplicationPage'));
const EventManagePage = lazy(() => import('@/pages/organizer/EventManagePage'));
const EventMediaPage  = lazy(() => import('@/pages/organizer/EventMediaPage'));
const EventBuilderPage  = named(orgPages, 'EventBuilderPage');
const BulkRequestsPage  = named(orgPages, 'BulkRequestsPage');
const OrgChatPage       = named(orgPages, 'OrgChatPage');
const OrgHomeRedirect   = named(workspace, 'OrgHomeRedirect');
const OrgOverviewPage   = named(workspace, 'OrgOverviewPage');
const OrgEventsListPage = named(workspace, 'OrgEventsListPage');
const OrgAttendeesPage  = named(workspace, 'OrgAttendeesPage');
const OrgSalesPage      = named(workspace, 'OrgSalesPage');
const OrgTeamPage       = named(workspace, 'OrgTeamPage');
const OrgGatePage       = named(workspace, 'OrgGatePage');
const OrgPayoutsPage    = named(workspace, 'OrgPayoutsPage');

// ── Gate scanner (public: a gate link or a signed-in member) ──────
const gatePages     = () => import('@/pages/gate/GatePage');
const GatePage      = lazy(gatePages);
const GateIndexPage = named(gatePages, 'GateIndexPage');

// ── Admin ──────────────────────────────────────────────────────────
const adminPages = () => import('@/pages/admin/AdminPages');
const CollegeAdminApplicationsPage = named(adminPages, 'CollegeAdminApplicationsPage');
const CollegeAdminEventsPage       = named(adminPages, 'CollegeAdminEventsPage');
const CollegeAdminAnalyticsPage    = named(adminPages, 'CollegeAdminAnalyticsPage');
const SuperAdminDashboardPage      = named(adminPages, 'SuperAdminDashboardPage');
const SuperAdminOrganizersPage     = named(adminPages, 'SuperAdminOrganizersPage');
const SuperAdminSupportPage        = named(adminPages, 'SuperAdminSupportPage');
const SuperAdminConfigPage         = named(adminPages, 'SuperAdminConfigPage');
const SuperAdminAuditLogPage       = named(adminPages, 'SuperAdminAuditLogPage');
const SuperAdminTrendingPage       = named(adminPages, 'SuperAdminTrendingPage');
const SuperAdminEventsPage = lazy(() => import('@/pages/admin/SuperAdminEventsPage'));
const AdminManagementPage  = lazy(() => import('@/pages/admin/AdminManagementPage'));
const SuperAdminGate       = lazy(() => import('@/pages/admin/SuperAdminGate'));
const SuperLoginPage       = lazy(() => import('@/pages/admin/SuperLoginPage'));

// ── Scroll to Top on Navigation ───────────────────────────────────
function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

// ── Route guards ───────────────────────────────────────────────────
function RequireAuth({ children }) {
  const { isAuthenticated, isLoading } = useAuth();
  if (isLoading) return <LoadingScreen />;
  if (!isAuthenticated) { sessionStorage.setItem('festify_return_url', window.location.pathname); return <Navigate to="/login" replace />; }
  return children;
}

function LoadingScreen() {
  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--color-canvas)' }}>
      <Spinner size="lg" />
    </div>
  );
}

/** <Navigate> that carries route params over: /org/:orgId/members -> /org/:orgId/team. */
function RedirectTo({ to }) {
  const params = useParams();
  return <Navigate to={to.replace(/:(\w+)/g, (_, k) => params[k])} replace />;
}

/** Someone who left in organizer mode comes back to it, once per visit.
    The landing page renders meanwhile, so this never delays it. */
function RestoreMode({ children }) {
  const { isAuthenticated } = useAuth();
  const { orgs } = useMyOrgs();
  const { mode, lastOrgId } = useWorkspacePrefs();
  const navigate = useNavigate();
  useEffect(() => {
    if (!isAuthenticated || mode !== 'organizer' || sessionStorage.getItem('festify_mode_restored')) return;
    const home = organizerHome(orgs, lastOrgId);
    if (!home) return;
    sessionStorage.setItem('festify_mode_restored', '1');
    navigate(home, { replace: true });
  }, [isAuthenticated, mode, orgs, lastOrgId, navigate]);
  return children;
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

export default function App() {
  return (
    <>
      <ScrollToTop />
      <ErrorBoundary>
      <Suspense fallback={<LoadingScreen />}>
      <Routes>
        {/* ── Public ── */}
        <Route path="/"          element={<RestoreMode><HomePage /></RestoreMode>} />
        <Route path="/events/:id" element={<EventDetailPage />} />
        <Route path="/search"    element={<SearchPage />} />
        <Route path="/login"     element={<LoginPage />} />
        <Route path="/onboarding" element={<OnboardingPage />} />

        {/* ── Attendee (auth required) ── */}
        <Route path="/me"                element={<RequireAuth><ProfilePage /></RequireAuth>} />
        <Route path="/me/tickets"        element={<RequireAuth><TicketWalletPage /></RequireAuth>} />
        <Route path="/me/tickets/:id"    element={<RequireAuth><TicketDetailPage /></RequireAuth>} />
        {/* Both were linked from the profile with no route behind
            them, so two of the six account tiles hit the 404 page. */}
        <Route path="/me/following"      element={<RequireAuth><FollowingPage /></RequireAuth>} />
        <Route path="/me/reviews"        element={<RequireAuth><MyReviewsPage /></RequireAuth>} />
        <Route path="/me/groups"         element={<RequireAuth><JoinGroupPage /></RequireAuth>} />
        <Route path="/me/wishlist"       element={<RequireAuth><WishlistPage /></RequireAuth>} />
        <Route path="/me/prime-pass"     element={<RequireAuth><PrimePassPage /></RequireAuth>} />
        <Route path="/me/notifications"  element={<RequireAuth><NotificationsPage /></RequireAuth>} />
        <Route path="/organizer-application" element={<RequireAuth><OrganizerApplicationPage /></RequireAuth>} />

        {/* ── Organizer workspace ── */}
        <Route path="/org"                                      element={<RequireAuth><OrgHomeRedirect /></RequireAuth>} />
        <Route path="/org/:orgId"                               element={<RequireAuth><OrgOverviewPage /></RequireAuth>} />
        <Route path="/org/:orgId/events"                        element={<RequireAuth><OrgEventsListPage /></RequireAuth>} />
        <Route path="/org/:orgId/events/new"                    element={<RequireAuth><EventBuilderPage /></RequireAuth>} />
        <Route path="/org/:orgId/events/:eventId/bulk-requests" element={<RequireAuth><BulkRequestsPage /></RequireAuth>} />
        <Route path="/org/:orgId/events/:eventId/manage"        element={<RequireAuth><EventManagePage /></RequireAuth>} />
        <Route path="/org/:orgId/events/:eventId/media"         element={<RequireAuth><EventMediaPage /></RequireAuth>} />
        <Route path="/org/:orgId/attendees"                     element={<RequireAuth><OrgAttendeesPage /></RequireAuth>} />
        <Route path="/org/:orgId/sales"                         element={<RequireAuth><OrgSalesPage /></RequireAuth>} />
        <Route path="/org/:orgId/team"                          element={<RequireAuth><OrgTeamPage /></RequireAuth>} />
        <Route path="/org/:orgId/gate"                          element={<RequireAuth><OrgGatePage /></RequireAuth>} />
        <Route path="/org/:orgId/payouts"                       element={<RequireAuth><OrgPayoutsPage /></RequireAuth>} />
        <Route path="/org/:orgId/chat"                          element={<RequireAuth><OrgChatPage /></RequireAuth>} />
        {/* Old addresses, kept working for bookmarks and sent links. */}
        <Route path="/org/:orgId/dashboard"             element={<RedirectTo to="/org/:orgId" />} />
        <Route path="/org/:orgId/members"               element={<RedirectTo to="/org/:orgId/team" />} />
        <Route path="/org/:orgId/analytics"             element={<RedirectTo to="/org/:orgId/sales" />} />
        <Route path="/org/:orgId/events/:eventId/scan"  element={<RedirectTo to="/gate/:eventId" />} />

        {/* ── Gate scanner ── */}
        <Route path="/gate"          element={<GateIndexPage />} />
        <Route path="/gate/:eventId" element={<GatePage />} />

        {/* ── College Admin ── */}
        {/* College admin. Access is a role on the normal account, so
            these only need a signed-in session -- the API enforces the
            college_admins check per request. */}
        <Route path="/admin"              element={<RequireAuth><CollegeAdminApplicationsPage /></RequireAuth>} />
        <Route path="/admin/applications" element={<RequireAuth><CollegeAdminApplicationsPage /></RequireAuth>} />
        <Route path="/admin/events"       element={<RequireAuth><CollegeAdminEventsPage /></RequireAuth>} />
        <Route path="/admin/analytics"    element={<RequireAuth><CollegeAdminAnalyticsPage /></RequireAuth>} />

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
