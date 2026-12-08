// pages/attendee/ProfilePage.jsx — The attendee's own account, on ink
import { PageShell, TealBand } from '@/components/layout';
import { LevelBadge, PrimePassBadge } from '@/components/domain';
import { Avatar, ProgressBar } from '@/components/primitives/Primitives';
import Button from '@/components/primitives/Button';
import Badge from '@/components/primitives/Badge';
import { useAuth } from '@/lib/auth/AuthContext';
import { useNavigate } from 'react-router-dom';
import {
  TicketIcon, HeartIcon, UsersIcon, StarIcon, SparklesIcon, BellIcon,
  GraduationCapIcon, CheckIcon, ArrowRightIcon
} from '@/components/icons/Icons';
import { format } from 'date-fns';
import '@/pages/pages.css';

// "Sat 12 Dec", with the year only when it isn't this year.
function dayLabel(v) {
  try {
    const d = new Date(v);
    return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEE d MMM' : 'EEE d MMM yyyy');
  } catch { return null; }
}

export default function ProfilePage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  if (!user) { navigate('/login'); return null; }

  // Members reach their organization through the "Organizer view"
  // switch in the top bar; this page is the attendee's own account.
  const isOrganizer = (user.org_memberships ?? []).length > 0;

  const quickLinks = [
    { icon: <TicketIcon size={22} />, label: 'My Tickets', path: '/me/tickets' },
    { icon: <HeartIcon size={22} />, label: 'Wishlist',   path: '/me/wishlist' },
    { icon: <UsersIcon size={22} />, label: 'Following',  path: '/me/following' },
    { icon: <StarIcon size={22} />, label: 'Reviews',    path: '/me/reviews' },
    { icon: <SparklesIcon size={22} />, label: 'Prime Pass', path: '/me/prime-pass' },
    { icon: <UsersIcon size={22} />, label: 'Groups', path: '/me/groups' },
    { icon: <BellIcon size={22} />, label: 'Notifications', path: '/me/notifications' },
  ];

  // Level and Prime are two unrelated things and the server now returns
  // them separately: the level is earned from events attended, Prime is
  // an active paid pass. They used to share the customer_level column --
  // buying a pass overwrote the tier with "prime" -- which is why this
  // page rendered a level badge saying PRIME, a Prime badge, and a Prime
  // Pass badge all at once.
  //
  // The old progress was ((tierIndex + 0.65) / 4), a bar that moved when
  // the tier changed and never when the user actually attended anything;
  // it showed two thirds full to someone who had attended none.
  const level = user.level ?? { key: 'bronze', label: 'Bronze', events_attended: 0, percent: 0 };
  const isPrime = !!user.is_prime;
  const primeRenews = user.prime_pass_expires_at
    ? dayLabel(user.prime_pass_expires_at)
    : null;

  return (
    <PageShell>
      {/* ── Profile hero ── */}
      <TealBand variant="hero" className="att-band profile-band">
        <div className="profile-hero">
          <Avatar name={user.name} size="xl" level={level.key} src={user.avatar_url} />
          <div className="profile-hero__info">
            <h1 className="profile-hero__name">{user.name}</h1>
            <p className="profile-hero__email">{user.email}</p>
            {user.college_name && (
              <p className="profile-hero__college">
                <GraduationCapIcon size={16} aria-hidden="true" /> {user.college_name}
              </p>
            )}
            <div className="profile-hero__badges">
              <LevelBadge level={level.key} />
              {isPrime && <PrimePassBadge />}
              {user.college_verified && (
                <Badge variant="canvas">
                  <CheckIcon size={12} aria-hidden="true" /> Verified Student
                </Badge>
              )}
            </div>
          </div>
        </div>

        {/* Level progress */}
        <div className="profile-level">
          <div className="profile-level__row">
            <span className="label-tracked profile-level__label">
              Level: {level.label}
            </span>
            {!level.is_max && level.next_label && (
              <span className="label-tracked profile-level__next">
                {level.events_to_next} more for {level.next_label}
              </span>
            )}
          </div>
          <ProgressBar
            value={level.percent}
            max={100}
            variant="prime"
            size="md"
            ariaLabel={`${level.label} level, ${level.events_attended} events attended`}
          />
          <p className="profile-level__note">
            {level.is_max
              ? `${level.events_attended} events attended — top tier reached.`
              : `${level.events_attended}/${level.next_at} events attended for ${level.next_label}.`}
            {isPrime
              ? `  ·  Prime active${primeRenews ? `, renews ${primeRenews}` : ''}.`
              : ''}
          </p>
        </div>

        {/* ── Stats, on a paper stub ── */}
        <div className="stub on-paper profile-stats">
          {[
            { value: level.events_attended, label: 'Events Attended' },
            { value: level.label, label: 'Level' },
            {
              value: isPrime
                ? <span role="img" aria-label="Active"><SparklesIcon size={28} aria-hidden="true" /></span>
                : '—',
              label: 'Prime Member',
            },
          ].map(stat => (
            <div key={stat.label} className="profile-stat">
              <p className="profile-stat__value tnum">{stat.value}</p>
              <p className="profile-stat__label">{stat.label}</p>
            </div>
          ))}
        </div>
      </TealBand>

      {/* ── Account links ── */}
      <TealBand className="att-band att-band--body">
        <h2 className="label-tracked att-section-label">My Account</h2>
        <div className="profile-quick-links">
          {quickLinks.map(link => (
            <button
              key={link.path}
              type="button"
              className="profile-link"
              onClick={() => navigate(link.path)}
              aria-label={link.label}
            >
              <span aria-hidden="true" className="profile-link__icon">{link.icon}</span>
              <span className="profile-link__label">{link.label}</span>
              <ArrowRightIcon size={20} aria-hidden="true" className="profile-link__arrow" />
            </button>
          ))}
        </div>

        <div className="profile-actions">
          {/* Someone who already runs an organization has nothing to
              apply for. Offering it again reads as the approval not
              having worked. */}
          {!isOrganizer && (
            <Button variant="secondary" onClick={() => navigate('/organizer-application')}>
              Apply as Organizer
            </Button>
          )}
          <Button variant="danger" onClick={() => { logout(); navigate('/'); }}>Sign Out</Button>
        </div>
      </TealBand>
    </PageShell>
  );
}
