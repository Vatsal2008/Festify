// pages/discovery/HomePage.jsx
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { PageShell, TealBand } from '@/components/layout';
import { EventCard, EventGridSkeleton } from '@/components/domain';
import { Tag, RevealGrid, QueryBoundary } from '@/components/primitives';
import Button from '@/components/primitives/Button';
import { eventsApi } from '@/lib/api/endpoints';
import { queryKeys } from '@/constants/queryKeys';
import { useAuth } from '@/lib/auth/AuthContext';
import { ZapIcon, GraduationCapIcon, ArrowRightIcon, SearchIcon } from '@/components/icons/Icons';
import '@/pages/pages.css';

const CATEGORIES = [
  'All', 'Hackathon', 'Cultural', 'Music', 'Sports',
  'Talk', 'Workshop', 'Party', 'Comedy', 'Theatre',
];

/**
 * Whether the hero may play its looping video. Never on data saver, on a
 * slow connection, with reduced motion, or on a phone-sized screen: there
 * the poster alone carries the hero, and it is the page's largest paint,
 * so skipping a ~1 MB video makes the page usable sooner.
 */
function heroVideoAllowed() {
  if (typeof window === 'undefined') return false;
  const conn = navigator.connection;
  if (conn?.saveData) return false;
  if (['slow-2g', '2g', '3g'].includes(conn?.effectiveType)) return false;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
  return window.matchMedia('(min-width: 768px)').matches;
}

function HeroBackdrop() {
  const [video] = useState(heroVideoAllowed);
  if (!video) {
    return (
      <img
        className="home-hero-video"
        src="/media/hero-poster.jpg"
        alt=""
        aria-hidden="true"
        fetchPriority="high"
        decoding="async"
      />
    );
  }
  return (
    <video
      className="home-hero-video"
      autoPlay
      loop
      muted
      playsInline
      preload="metadata"
      poster="/media/hero-poster.jpg"
      aria-hidden="true"
    >
      <source src="/media/hero-stage-loop.mp4" type="video/mp4" />
    </video>
  );
}

/** A home section backed by a slice of the shared events query. With
 *  `feature`, the first event is the big poster at the head of the wall. */
function EventSection({ query, pick, emptySub, variant, feature = false }) {
  return (
    <QueryBoundary
      query={query}
      isEmpty={(data) => !pick(data ?? []).length}
      emptyTitle="No events yet"
      emptySub={emptySub}
      loadingLabel="Loading events"
      loadingFallback={<EventGridSkeleton count={3} />}
    >
      {(data) => (
        <RevealGrid className="events-grid">
          {pick(data).map((evt, i) => (
            <EventCard key={evt.id} event={evt} variant={feature && i === 0 ? 'featured' : variant} />
          ))}
        </RevealGrid>
      )}
    </QueryBoundary>
  );
}

export default function HomePage() {
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');
  const navigate = useNavigate();
  const { isAuthenticated, isCollegeVerified, user } = useAuth();

  // One request feeds every section on this page; each section is a
  // different slice of the same result rather than its own round trip.
  const eventsQuery = useQuery({
    queryKey: queryKeys.events.list({ sort: 'trending' }),
    queryFn: () => eventsApi.list({ sort: 'trending' }),
  });

  const events = eventsQuery.data ?? [];
  const liveCount = events.filter(
    e => ['on_sale', 'live', 'ongoing', 'early_access'].includes(e.state)
  ).length;
  // Happening right now: the one place the page goes lime.
  const liveNow = events.find(e => e.state === 'ongoing');

  const handleSearch = (e) => {
    e.preventDefault();
    navigate(`/search?q=${encodeURIComponent(query)}`);
  };

  return (
    <PageShell>
      <div className="discovery-page">
        {/* ── Hero: stage light over the looping video (poster on phones) ── */}
        <TealBand variant="hero" className="home-hero-band">
          <HeroBackdrop />
          <div className="home-hero-scrim" aria-hidden="true" />

          <div className="home-hero">
            <p className="home-hero__eyebrow label-tracked">
              {liveCount > 0 ? `${liveCount} fests on sale right now` : 'Fresh fests every week'}
            </p>

            <h1 className="home-hero__title">
              Your next fest <em>starts here.</em>
            </h1>
            <p className="home-hero__sub">
              Every cultural night, tech fest, DJ set, and hackathon worth showing up for — across every college in India, in one place.
            </p>

            <form className="home-hero__search" onSubmit={handleSearch} role="search">
              <label htmlFor="hero-search" className="visually-hidden">Search events</label>
              <input
                id="hero-search"
                type="search"
                placeholder="Search by fest, college, or artist..."
                value={query}
                onChange={e => setQuery(e.target.value)}
                autoComplete="off"
              />
              <Button type="submit" variant="primary" size="lg" leftIcon={<SearchIcon size={18} />}>
                Search
              </Button>
            </form>

            <div className="home-hero__cats" role="list" aria-label="Event categories">
              {CATEGORIES.slice(0, 8).map(cat => (
                <Tag
                  key={cat}
                  isActive={activeCategory === cat}
                  onClick={() => {
                    setActiveCategory(cat);
                    if (cat !== 'All') navigate(`/search?category=${cat}`);
                  }}
                >
                  {cat}
                </Tag>
              ))}
            </div>
          </div>
        </TealBand>

        {/* ── Live now (only while something is happening) ── */}
        {liveNow && (
          <TealBand className="home-section home-section--live">
            <div className="home-section-header">
              <h2>Live now</h2>
            </div>
            <div className="events-grid home-live">
              <EventCard event={liveNow} variant="featured" />
            </div>
          </TealBand>
        )}

        {/* ── Trending: the feature poster, then the wall ── */}
        <TealBand className="home-section">
          <div className="home-section-header">
            <h2>Trending now</h2>
            <a href="/search?sort=trending" className="home-section-header__link">
              See all <ArrowRightIcon size={14} />
            </a>
          </div>
          <EventSection
            query={eventsQuery}
            feature
            pick={(d) => d.slice(0, 6)}
            emptySub="Nothing is live yet — the first fests are on their way."
          />
        </TealBand>

        {/* ── Hyped ── */}
        <TealBand className="home-section">
          <div className="home-section-header">
            <h2>
              <ZapIcon size={24} filled className="home-section__icon--hype" aria-hidden="true" /> Hyped this week
            </h2>
            <a href="/search?sort=trending" className="home-section-header__link">
              See all <ArrowRightIcon size={14} />
            </a>
          </div>
          <EventSection
            query={eventsQuery}
            pick={(d) => [...d].sort((a, b) => b.hype_count - a.hype_count).slice(0, 3)}
            emptySub="No one has hyped an event yet. Be first."
          />
        </TealBand>

        {/* ── At your college (only once the user has verified one) ── */}
        {isAuthenticated && isCollegeVerified && (
          <TealBand className="home-section">
            <div className="home-section-header">
              <h2>
                <GraduationCapIcon size={24} className="home-section__icon--violet" aria-hidden="true" /> At your college
              </h2>
            </div>
            <EventSection
              query={eventsQuery}
              variant="featured"
              pick={(d) => d.filter(e => e.college_id && e.college_id === user?.college_id).slice(0, 3)}
              emptySub="No events at your college right now."
            />
          </TealBand>
        )}

        {/* ── Upcoming (soonest first) ── */}
        <TealBand className="home-section">
          <div className="home-section-header">
            <h2>Upcoming events</h2>
            <a href="/search" className="home-section-header__link">
              See all <ArrowRightIcon size={14} />
            </a>
          </div>
          <EventSection
            query={eventsQuery}
            pick={(d) => [...d].sort((a, b) => new Date(a.start_date) - new Date(b.start_date)).slice(0, 6)}
            emptySub="No upcoming events scheduled yet."
          />
        </TealBand>
      </div>
    </PageShell>
  );
}
