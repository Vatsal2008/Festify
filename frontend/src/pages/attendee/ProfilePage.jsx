// pages/attendee/ProfilePage.jsx — the account home.
//
// Mobile first: a single column at 375px (identity, progress, what's next,
// shortcuts, organizer area), widening to a two-column layout from 900px.
// Everything that needs data shows a skeleton, an empty state or an error
// with a retry; the identity block renders immediately from the session.
import { useNavigate, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { PageShell } from '@/components/layout';
import { LevelBadge, PrimePassBadge } from '@/components/domain';
import { Avatar } from '@/components/primitives/Primitives';
import { useAuth } from '@/lib/auth/AuthContext';
import { meApi } from '@/lib/api/endpoints';
import {
  TicketIcon, HeartIcon, UsersIcon, StarIcon, SparklesIcon, BellIcon,
  GraduationCapIcon, CheckIcon, CalendarIcon, MapPinIcon, ArrowRightIcon, BarChartIcon, ShieldIcon,
} from '@/components/icons/Icons';
import { Badge, Btn, Container, DataState, EmptyState, ListSkeleton, Skel, StatTile } from '@/ui';
import '@/features/discovery/discovery.css';
import './profile.css';

const SHORTCUTS = [
  { icon: TicketIcon, label: 'My tickets', to: '/me/tickets' },
  { icon: HeartIcon, label: 'Wishlist', to: '/me/wishlist' },
  { icon: UsersIcon, label: 'Following', to: '/me/following' },
  { icon: StarIcon, label: 'Reviews', to: '/me/reviews' },
  { icon: SparklesIcon, label: 'Prime Pass', to: '/me/prime-pass' },
  { icon: UsersIcon, label: 'Groups', to: '/me/groups' },
  { icon: BellIcon, label: 'Notifications', to: '/me/notifications' },
];

const ROLE_TONE = { owner: 'info', manager: 'ok', staff: 'warn', security: undefined };

function day(dt) {
  try { return format(new Date(dt), 'EEE d MMM, h:mm a'); } catch { return ''; }
}

function NextUp() {
  const query = useQuery({
    queryKey: ['tickets', 'wallet', 'next-up'],
    queryFn: () => meApi.tickets({ upcoming: true, limit: 20 }),
    staleTime: 60_000,
  });
  return (
    <DataState
      query={query}
      skeleton={<ListSkeleton rows={2} height={84} />}
      empty={
        <EmptyState icon={<TicketIcon size={24} />} title="No upcoming tickets" action={<Btn to="/search" variant="primary">Find an event</Btn>}>
          When you buy a ticket it will show up here.
        </EmptyState>
      }
    >
      {(tickets) => (
        <ul className="fx-list-reset fx-stack" style={{ '--fx-gap': '10px' }}>
          {tickets.slice(0, 3).map((t) => (
            <li key={t.id}>
              <Link to={`/me/tickets/${t.id}`} className="fx-card fx-card--link profile-ticket">
                <div className="fx-grow">
                  <p className="fx-h3">{t.event.title}</p>
                  <p className="profile-ticket__meta"><CalendarIcon size={14} /> {day(t.event.start_date)}</p>
                  {t.event.venue && <p className="profile-ticket__meta"><MapPinIcon size={14} /> {t.event.venue}</p>}
                </div>
                <Badge tone={t.qr_revealed ? 'live' : undefined}>{t.qr_revealed ? 'QR ready' : t.tier?.name || 'Ticket'}</Badge>
              </Link>
            </li>
          ))}
          {tickets.length > 3 && <li><Btn variant="quiet" size="sm" to="/me/tickets">See all {tickets.length} <ArrowRightIcon size={14} /></Btn></li>}
        </ul>
      )}
    </DataState>
  );
}

export default function ProfilePage() {
  const { user, isLoading, logout } = useAuth();
  const navigate = useNavigate();

  if (isLoading || !user) {
    return (
      <PageShell>
        <Container className="fx-section">
          <div className="fx-stack" aria-busy="true">
            <Skel h={150} style={{ borderRadius: 20 }} />
            <Skel h={80} /><Skel h={200} />
          </div>
        </Container>
      </PageShell>
    );
  }

  // Level (earned from attendance) and Prime (a paid pass) are separate
  // facts and the server returns them separately; see app/membership.py.
  const level = user.level ?? { key: 'bronze', label: 'Bronze', events_attended: 0, percent: 0 };
  const isPrime = !!user.is_prime;
  const renews = user.prime_pass_expires_at ? format(new Date(user.prime_pass_expires_at), 'd MMM yyyy') : null;
  const memberships = user.org_memberships ?? [];

  return (
    <PageShell>
      <div className="fx-page">
        {/* ── Identity ── */}
        <section className="fx-dark profile-hero2">
          <Container>
            <div className="profile-hero2__row">
              <Avatar name={user.name} size="xl" level={level.key} src={user.avatar_url} />
              <div className="fx-grow">
                <h1 className="fx-h1">{user.name || 'Your profile'}</h1>
                <p className="fx-muted" style={{ margin: '4px 0 0', overflowWrap: 'anywhere' }}>{user.email}</p>
                {user.college_name && (
                  <p className="fx-muted" style={{ margin: '4px 0 0', display: 'flex', gap: 6, alignItems: 'center' }}>
                    <GraduationCapIcon size={16} /> {user.college_name}
                  </p>
                )}
                <div className="fx-row" style={{ marginTop: 12, '--fx-gap': '8px' }}>
                  <LevelBadge level={level.key} />
                  {isPrime && <PrimePassBadge />}
                  {user.is_college_verified && <Badge tone="ok"><CheckIcon size={12} /> Verified student</Badge>}
                </div>
              </div>
            </div>

            <div className="profile-progress">
              <div className="fx-spread">
                <span className="fx-eyebrow" style={{ color: 'rgba(251,247,240,.75)' }}>{level.label}</span>
                {!level.is_max && level.next_label && (
                  <span className="fx-eyebrow" style={{ color: 'rgba(251,247,240,.75)' }}>{level.events_to_next} more for {level.next_label}</span>
                )}
              </div>
              <div className="fx-progress" role="progressbar" aria-valuenow={level.percent} aria-valuemin={0} aria-valuemax={100}
                aria-label={`${level.label} level, ${level.events_attended} events attended`}>
                <i style={{ width: `${level.percent}%` }} />
              </div>
              <p className="fx-muted" style={{ margin: 0, fontSize: 'var(--fx-text-small)' }}>
                {level.is_max ? `${level.events_attended} events attended — top tier reached.` : `${level.events_attended} of ${level.next_at} events for ${level.next_label}.`}
                {isPrime && renews ? ` Prime renews ${renews}.` : ''}
              </p>
            </div>
          </Container>
        </section>

        <Container>
          <div className="profile-layout">
            <div className="fx-stack" style={{ '--fx-gap': '24px' }}>
              <section aria-labelledby="next-up">
                <div className="fx-sec-head"><h2 className="fx-h2" id="next-up">Next up</h2></div>
                <NextUp />
              </section>

              {memberships.length > 0 ? (
                <section aria-labelledby="organizer-area">
                  <div className="fx-sec-head"><h2 className="fx-h2" id="organizer-area">Your organizers</h2></div>
                  <ul className="fx-list-reset fx-stack" style={{ '--fx-gap': '10px' }}>
                    {memberships.map((m) => (
                      <li key={m.org_id}>
                        <Link to={`/org/${m.org_id}/dashboard`} className="fx-card fx-card--link profile-ticket">
                          <div className="fx-grow">
                            <p className="fx-h3">{m.org_name || 'Organizer'}</p>
                            <p className="profile-ticket__meta">{m.role === 'security' ? 'Gate scanner access' : 'Open dashboard'}</p>
                          </div>
                          <Badge tone={ROLE_TONE[m.role]}>{m.role}</Badge>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : (
                <section className="fx-card fx-card--flat fx-stack" style={{ '--fx-gap': '8px' }}>
                  <h2 className="fx-h3" style={{ display: 'flex', gap: 8, alignItems: 'center' }}><BarChartIcon size={18} /> Run events on Festify</h2>
                  <p className="fx-muted" style={{ margin: 0 }}>Apply to become an organizer — ticketing, a QR gate that works offline, and live check-in counts.</p>
                  <div><Btn variant="ghost" size="sm" to="/organizer-application">Apply as organizer</Btn></div>
                </section>
              )}
            </div>

            <aside className="fx-stack" style={{ '--fx-gap': '24px' }}>
              <div className="fx-grid fx-grid--stats" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                <StatTile label="Attended" value={level.events_attended} />
                <StatTile label="Level" value={level.label} />
                <StatTile label="Prime" value={isPrime ? 'Active' : '—'} />
              </div>

              <section aria-labelledby="shortcuts">
                <h2 className="fx-eyebrow" id="shortcuts" style={{ marginBottom: 10 }}>My account</h2>
                <ul className="fx-list-reset profile-shortcuts">
                  {SHORTCUTS.map(({ icon: Icon, label, to }) => (
                    <li key={to}>
                      <Link to={to} className="fx-card fx-card--link profile-shortcut">
                        <Icon size={20} /><span>{label}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>

              <div className="fx-row" style={{ justifyContent: 'space-between' }}>
                <span className="fx-muted" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 'var(--fx-text-small)' }}>
                  <ShieldIcon size={14} /> Signed in with Google
                </span>
                <Btn variant="ghost" size="sm" onClick={() => { logout(); navigate('/'); }}>Sign out</Btn>
              </div>
            </aside>
          </div>
        </Container>
      </div>
    </PageShell>
  );
}
