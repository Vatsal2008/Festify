# Audit — what was found before anything was changed

Taken against commit `f8813c3` (the repository as cloned). Where a number
is a measurement it says how it was measured; where something could not be
measured it says so.

## 1. Performance

### Why the main page, search, profile and dashboard were slow

| # | Finding | Evidence |
|---|---|---|
| 1 | **Zero indexes** beyond primary keys and two unique indexes. Every discovery filter (`status`, `visibility`, `starts_at`, `college_id`, `category`, title/venue `ILIKE`) was a sequential scan. | `grep CREATE INDEX supabase/migrations` → 3 hits |
| 2 | **The list endpoint downloaded every ticket, hype and review row** for the events on the page, only to count them in Python. | `events._enrich_events`: 14,017 rows read for one 24-event page (`backend/scripts/bench_feed.py`) |
| 3 | **No caching anywhere.** Every landing-page visit ran the full query set; all five home sections shared one uncached 60-row request, sliced client-side. | no cache module; `HomePage.jsx` |
| 4 | **No pagination.** `/events` returned up to 200 rows, then sorted by hype *after* the limit, so "trending" was wrong once there were more than 60 events. | `events.list_events` |
| 5 | **Gate counts built a URL from every ticket id** (`.in_("ticket_id", [...])`). Breaks (opaque 4xx from the proxy) once an event has a few hundred tickets. | `gate._counts` |
| 6 | **Single 686 kB script for the whole app** (201 kB gzipped), including super-admin tools, the organizer suite and the scanner, for every visitor. | `vite build`: one `index-*.js` chunk |
| 7 | **~1 MB autoplaying hero video** downloaded by every visitor including phones; it was the LCP element. | Lighthouse: LCP element `<video class="home-hero-video">` |
| 8 | **Fonts loaded through a CSS `@import`**, discovered only after the stylesheet parsed. | `tokens/typography.css` |
| 9 | **Polling**: unread count every 60 s, ticket status every 15 s and 5 s, gate status every 10 s. | `grep refetchInterval` |
| 10 | `RevealGrid` hid every card behind a framer-motion `whileInView` animation, delaying LCP and pulling framer-motion into the landing page's critical path. | `RevealGrid.jsx` |

**Not a finding but worth knowing:** every authenticated request makes one
database round trip in `get_current_user`. It is the hottest path in the API
and was left alone (see SUMMARY → left undone).

### Baselines

| Metric | Baseline | How measured |
|---|---|---|
| Landing-page JS | 686 kB raw / 201 kB gzip, one chunk | `vite build` |
| Rows read per `/events` page | 14,017 (24 events × 400 tickets, 150 hypes, 30 reviews) | `scripts/bench_feed.py` on the in-memory fake |
| Queries per page | 7 | same |
| **LCP** (Lighthouse mobile, simulated slow 4G, 4× CPU) | **3,859 ms** median of 3 (range 2,519–3,874) | `npx lighthouse` on `vite preview` of the baseline build, API on localhost |
| FCP | 3,709 ms | same |
| Lighthouse performance score | 74 | same |
| Page weight | 1,338 kB | same |
| **API p95** | **not measured on a deployment** | no access to a running instance or credentials; `scripts/bench_api.py` is provided for it |

## 2. Routes reachable without the right role check

All 144 routes were enumerated statically (AST scan of the routers, listing
each route's auth dependency and the authorization calls in its body). Most
were correctly gated — every `/super/*`, `/super-admins`, `/audit-log`,
`/platform-stats`, `/college-admin/*` route enforces its role in the handler.
The real gaps:

| # | Route | Problem | Severity |
|---|---|---|---|
| 1 | `POST /org-groups` | Any signed-in user could create an organizer group and become its leader, then publish events — **bypassing the organizer application and approval flow entirely**. The frontend never called it. | High |
| 2 | `GET /events/{id}`, `GET /events/{id}/tiers` | Returned **any** event to anyone holding its UUID: drafts, pending-approval, private, college-only. UUIDs are in every shared link. | High |
| 3 | `POST /events/{id}/gate/reveal-qr`, `/hide-qr`, `/close`, `/open` | Callable by the lowest role (`ticket_checker`) — the person holding the scanner could release every QR code early, defeating the screenshot-window protection the switch exists for. | High |
| 4 | `GET /tickets/{id}` | Any scanner-role user received the ticket's `verify_code` — the credential that admits its holder — and `policy_snapshot`. | Medium |
| 5 | `GET /org-groups/{id}/payouts` | Readable by managers, not only owners. | Medium |
| 6 | `GET /org-groups` (unauthenticated) | Returned every organizer's **ban stage** and active-ban state to anyone on the internet. | Medium |
| 7 | `GET /org-groups/{id}/events` | Unbounded; manager-only, which meant the scanner role could not even find its event. | Low |
| 8 | Frontend `/org/*`, `/admin/*` | Rendered for any signed-in user (API refused, but the page showed errors). | Low (UX) |

Noted, not changed: `/health/config` and `/health/egress` are unauthenticated
by design (README explains why) but `/health/egress` opens outbound
connections on demand; `/auth/super-admin/*` duplicates `/auth/super/*`;
`GET /events/{id}/co-hosts` and `GET /polls/{id}/results` are public.

## 3. Mobile (below 768 px)

Method: loaded each route at a 375 px viewport against real API data and
compared `document.scrollWidth` with the viewport width.

- Checked: `/`, `/search`, `/events/:id`, `/me`, `/me/tickets`, `/me/notifications`, `/me/prime-pass`, `/login`, `/org/:id/dashboard`, `/org/:id/events`, `/org/:id/events/new`, `/org/:id/members`, event operations. **No horizontal overflow on any.**
- Not checked: college-admin and super-admin pages (need the role / emailed-code gate); visual quality beyond overflow on pages that were not redesigned.
- Real mobile problems that overflow checking cannot see and that *were* fixed in the redesigned screens: touch targets under 44 px, 13 px form text that triggers iOS zoom, a sticky bar that would sit under the floating nav.

## 4. Expired data

| Where | Before |
|---|---|
| Public list | `PUBLIC_STATUSES` included `completed`, and no query looked at the end time. An event stayed on the homepage until something set its status. |
| Event detail | An ended event stayed reachable and buyable-looking indefinitely. |
| Tickets | Never expired. `tickets.status` allowed only `issued/scanned/expired` and nothing ever wrote `expired`; the code wrote `revoked`, `theft_reported`, `cancelled`, `used` which the CHECK constraint did not permit. |
| Storage / cache | Nothing removed an event's uploaded media or any key when an event was over. |
| Retention | Nothing was ever deleted. |

## 5. Added after the first implementation

A later adversarial review of the migrations and API turned up further
problems, some in code this upgrade had just written. They are listed with
their fixes in `SUMMARY.md` → *Second pass: what review found*. Two belong in
this audit because they were **already present in the repository as cloned**:

- **Row-level security was off on tables created after migration 0003**, including `org_payouts` (the payout ledger), so the public anon key could read and write them through PostgREST. Closed by migration 0013.
- **Address lookups used `ilike` with the typed value** (`is_super_admin`, the super-admin login gate, and others). In `LIKE`, `%` and `_` are wildcards, so a crafted address could match somebody else's. Fixed with an escape plus an exact comparison in the three places that make an authorization decision; the lookups in `super_auth.py` that find an existing *user row* after the code has been verified are the same pattern and were not changed.
