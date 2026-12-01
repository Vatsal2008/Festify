// pages/discovery/HomePage.jsx — the landing page.
//
// Built around the two numbers that decide whether it feels fast:
//   * LCP: the hero poster is a high-priority <img>, nothing on the way to
//     it waits on JavaScript animation, and the video is layered on only
//     after load on a fast desktop link.
//   * Time to content: each section is its own small cached request
//     (GET /events/feed), fired in parallel, each with a skeleton that has
//     the card's exact footprint, so nothing jumps when data arrives.
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { PageShell } from '@/components/layout';
import { EventCard } from '@/components/domain';
import { eventsApi } from '@/lib/api/endpoints';
import { useAuth } from '@/lib/auth/AuthContext';
import { ArrowRightIcon, GraduationCapIcon, ZapIcon } from '@/components/icons/Icons';
import { Btn, Chip, Container, DataState, EmptyState, EventGridSkeleton } from '@/ui';
import SearchBox from '@/features/discovery/SearchBox';
import '@/features/discovery/discovery.css';

const CATEGORIES = ['Hackathon', 'Cultural', 'Music', 'Sports', 'Talk', 'Workshop', 'Party', 'Comedy', 'Theatre'];
const ON_SALE = new Set(['on_sale', 'live', 'ongoing', 'early_access']);

/** Poster now, video later -- and never on a phone, a slow link, or reduced motion. */
function HeroMedia() {
  const [videoOn, setVideoOn] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const conn = navigator.connection;
    const fast = !conn || (!conn.saveData && (conn.effectiveType === '4g' || conn.effectiveType === undefined));
    const wide = window.matchMedia('(min-width: 900px)').matches;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!fast || !wide || still) return undefined;

    const start = () => {
      const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 800));
      idle(() => setVideoOn(true));
    };
    if (document.readyState === 'complete') start();
    else { window.addEventListener('load', start, { once: true }); }
    return () => window.removeEventListener('load', start);
  }, []);

  return (
    <div className="fx-hero__media" aria-hidden="true">
      <img src="/media/hero-poster.jpg" alt="" width="1280" height="720" fetchPriority="high" decoding="async" />
      {videoOn && (
        <video
          autoPlay loop muted playsInline preload="none" data-ready={ready}
          onCanPlay={() => setReady(true)}
        >
          <source src="/media/hero-stage-loop.mp4" type="video/mp4" />
        </video>
      )}
    </div>
  );
}

/** One home section = one small request. */
function FeedSection({ title, icon, params, seeAll, emptyText, dark, onLoaded }) {
  const query = useQuery({
    queryKey: ['events', 'feed', 'home', params],
    queryFn: () => eventsApi.feed({ ...params, limit: 6 }),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  });
  const items = query.data?.items;
  useEffect(() => { if (items) onLoaded?.(items); }, [items, onLoaded]);

  return (
    <section className={`fx-section ${dark ? 'fx-dark' : ''}`} aria-label={title}>
      <Container>
        <div className="fx-sec-head">
          <h2 className="fx-h2" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>{icon}{title}</h2>
          {seeAll && <Link to={seeAll}>See all <ArrowRightIcon size={14} /></Link>}
        </div>
        <DataState
          query={query}
          skeleton={<EventGridSkeleton count={3} />}
          isEmpty={(d) => !d.items.length}
          empty={<EmptyState title="Nothing here yet">{emptyText}</EmptyState>}
        >
          {(d) => (
            <div className="fx-grid fx-grid--cards">
              {d.items.map((evt) => <EventCard key={evt.id} event={evt} variant={dark ? 'featured' : 'grid'} />)}
            </div>
          )}
        </DataState>
      </Container>
    </section>
  );
}

export default function HomePage() {
  const navigate = useNavigate();
  const { isAuthenticated, isCollegeVerified, user } = useAuth();
  const [text, setText] = useState('');
  const [liveCount, setLiveCount] = useState(null);

  const runSearch = (q) => navigate(q ? `/search?q=${encodeURIComponent(q)}` : '/search');
  const isOrganizer = (user?.org_memberships?.length ?? 0) > 0;

  return (
    <PageShell>
      {/* ── Hero ── */}
      <header className="fx-hero">
        <HeroMedia />
        <Container>
          <div className="fx-hero__inner">
            <span className="fx-live-pill">
              <span className="fx-dot fx-dot--pulse" aria-hidden="true" />
              {liveCount > 0 ? `${liveCount} on sale right now` : 'Fresh fests every week'}
            </span>

            <h1 className="fx-hero__title">Your next fest <em>starts here.</em></h1>
            <p className="fx-hero__sub">
              Every cultural night, tech fest, DJ set and hackathon worth showing up for — across every college in India, in one place.
            </p>

            <SearchBox value={text} onChange={setText} onSubmit={runSearch} hotkey />

            <div className="fx-chips" role="group" aria-label="Browse by category">
              {CATEGORIES.map((c) => (
                <Chip key={c} onClick={() => navigate(`/search?category=${c}`)}>{c}</Chip>
              ))}
            </div>
          </div>
        </Container>
      </header>

      {/* ── Sections: independent requests, in parallel ── */}
      <FeedSection
        title="Trending now"
        icon={<ZapIcon size={22} filled style={{ color: 'var(--color-accent)' }} />}
        params={{ sort: 'trending' }}
        seeAll="/search?sort=trending"
        emptyText="Nothing is live yet — the first fests are on their way."
        onLoaded={(items) => setLiveCount(items.filter((e) => ON_SALE.has(e.state)).length)}
      />

      {isAuthenticated && isCollegeVerified && user?.college_id && (
        <FeedSection
          title="At your college"
          icon={<GraduationCapIcon size={22} />}
          params={{ sort: 'date', college_id: user.college_id }}
          seeAll="/search?college=mine&sort=date"
          emptyText="No events at your college right now."
          dark
        />
      )}

      <FeedSection
        title="Coming up"
        params={{ sort: 'date' }}
        seeAll="/search?sort=date"
        emptyText="No upcoming events scheduled yet."
      />

      {!isOrganizer && (
        <section className="fx-section" aria-label="Host an event">
          <Container>
            <div className="fx-cta">
              <div className="fx-stack" style={{ '--fx-gap': '8px' }}>
                <h2 className="fx-h2">Running a fest?</h2>
                <p style={{ margin: 0, opacity: 0.9, maxWidth: '52ch' }}>
                  List it on Festify: ticketing, a QR gate that works even when the venue wifi doesn&apos;t, and live check-in counts.
                </p>
              </div>
              <Btn variant="live" size="lg" to={isAuthenticated ? '/organizer-application' : '/login'}>Become an organizer</Btn>
            </div>
          </Container>
        </section>
      )}
    </PageShell>
  );
}
