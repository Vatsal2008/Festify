# Festify audit — 2026-12-04

Baseline: `main` at `f8813c3`. Everything below was read from the code at
that commit; nothing here was measured against production. Where a number
could not be measured it says so.

Status column: **Fixed** = changed on `feat/festify-update`;
**Noted** = recorded, deliberately not changed (reason given).

---

## 0. Schema drift (read this first)

The migrations in `supabase/migrations/` no longer describe the live
database. Code on `main` reads and writes columns and tables that no
migration creates:

| Used by code | Missing from migrations |
|---|---|
| `super_auth.py` | `super_admins.email`, `.is_active`, `.last_login_at`; `user_id` is `NOT NULL` in 0007 but inserted as `NULL` |
| `media.py`, `events.py` | table `event_media` |
| `ticket_groups.py` | ticket-group tables |
| `services/notifications.py` | `notifications`, `notification_preferences` |
| `theft.py`, `tickets.py` | ticket statuses `revoked`, `cancelled`, `theft_reported`, `used` (0001's CHECK allows only `issued/scanned/expired`) |
| `org_groups` reads | `score`, `successful_event_count`, `trust_tier` |
| `college_verification.py` | `colleges.domain`, `users.college_verified_at` |

Consequence for this branch: every new migration is written defensively
(`IF NOT EXISTS`, CHECK constraints replaced by name lookup inside `DO`
blocks), because the live constraint names and shapes cannot be inferred
from the repo. **Before applying anything, dump the live schema
(`supabase db dump --schema-only`) and commit it as the new baseline.**

---

## 1. Performance

No production metrics were available (no APM, no access to Render logs
from here). Findings are from reading the code; numbers are from a local
production build.

### Baselines

| Metric | Value | How |
|---|---|---|
| Main JS chunk | **685.9 kB** (200.9 kB gzip) | `npm run build` |
| CSS | 87.7 kB (15.1 kB gzip) | same |
| jsQR chunk | 130.0 kB (47.5 kB gzip), already lazy | same |
| Route-level code splitting | none — every page in one chunk | `App.jsx` imports all pages eagerly |
| Hero video | 983 kB MP4, `autoPlay` on every device incl. mobile/data-saver | `HomePage.jsx` |
| Lint | 0 errors, 26 warnings | `npm run lint` |
| Lighthouse mobile LCP | **not measured** — Lighthouse is not installed and installing it was out of scope; see §7 of the PR for the local LCP reading | — |
| API p95 | **not measured** — no access to production timings; local backend has no database | — |

### Causes, by surface

**Home / search (`GET /events`)**
- `_enrich_events` fetches *every ticket row* for the listed tiers to count
  sold seats, *every hype row* and *every review row* for the listed
  events. Cost grows with total tickets sold, not with page size. A 60-event
  page on a busy platform pulls tens of thousands of rows. — **Fixed**
  (counts via `count="exact"` per tier is still N; replaced with a single
  aggregate RPC with a fallback, see migration 0011).
- `select("*")` on `events`, `org_groups`, `ticket_tiers`. — **Fixed** for list views.
- Sorting by trending/price happens in Python *after* `limit 60` ordered by
  `starts_at`, so "trending" is only the most-hyped of the 60 soonest
  events — wrong as well as slow. — **Noted** (kept; ordering is now
  over upcoming events only, which is the set that matters).
- No pagination; one fixed `limit`. — **Fixed** (cursor pagination).
- No caching. Every guest page view hits Postgres ~7 times. — **Fixed**
  (Redis, versioned keys, 60 s TTL, invalidated on writes).
- No date filter: past events are listed (see §4).

**Profile (`GET /auth/me`)**
- 3 queries per call plus the user lookup in `get_current_user`. Fine.

**Organizer dashboard**
- `org_event_manage.get_manageable_event` calls `_sold_for_tier` twice per
  tier (N+1). — **Fixed**.
- `gate._counts` loads every ticket id for the event, then sends them all
  in one `IN (...)` filter on the URL. Past roughly 400–500 tickets the
  PostgREST URL exceeds proxy limits and the gate page errors. — **Fixed**
  (filter by event through the `tickets` relationship, counts only).
- Gate page polls every 10 s; ticket pages poll every 5 s and 15 s;
  notification badge every 60 s. — **Fixed** for the gate (SSE); others **Noted**.

**Indexes**
Only primary keys and the few `UNIQUE` constraints exist. Missing on the hot
filters: `events(starts_at)`, `events(ends_at)`, `events(status, visibility)`,
`events(college_id)`, `events(org_group_id)`, `tickets(event_id, status)`,
`tickets(ticket_tier_id, status)`, `tickets(owner_id)`, `tickets(verify_code)`,
`event_hypes(event_id)`, `event_reviews(event_id)`, `org_member_roles(user_id)`.
`ticket_scans(ticket_id)` is already covered by `UNIQUE(ticket_id, day_number)`.
— **Fixed** (migration 0009).

**Frontend**
- One 686 kB chunk, no `React.lazy`. — **Fixed**.
- Images are full-size Supabase public URLs, no `srcset`, no lazy loading. — **Fixed** for event cards.
- Hero video autoplays on mobile and on Save-Data. — **Fixed**.

---

## 2. Authorization

Ordered by severity. "Route" is backend unless marked FE.

| # | Route / page | Problem | Status |
|---|---|---|---|
| A1 | **All super-admin APIs** (`require_super_admin`) | Checks only the email allowlist / `super_admins` table. Never checks the `sa_session` step-up marker, so a normal Google-login JWT for a super-admin email can call every super-admin API and skip the emailed code. | **Fixed** — `Depends(super_admin)` requires a JWT whose `sa` claim matches the live `sa_session:{user}` value. |
| A2 | Every `is_super_admin()` widening (college-admin views, theft decisions, support resolve, org event edit, media) | Same bypass: these grant super-admin scope off the email alone. | **Fixed** — `is_super_admin` now means "approved **and** stepped-up"; approval-only checks use `is_approved_super_admin`. |
| A3 | `POST /auth/super-admin/verify-code` | Compared with `!=` (timing), no attempt counter → 6-digit code brute-forceable within its 10-minute life. Marker was keyed by user, not bound to a token. | **Fixed** — constant-time, 5 attempts, returns a token bound to the marker. |
| A4 | `POST /auth/verify-college-email/confirm` | Same: `!=`, unlimited attempts → a user can claim any college email by brute force. | **Fixed**. |
| A5 | `/super-admins` (platform.py) vs `/auth/super/admins` (super_auth.py) | Two APIs for one table. The user_id one had no "last admin" safeguard, deleted by `user_id` so email-only grants were unremovable from it, and never revoked the removed admin's live session. | **Fixed** — merged into the email-keyed API; old paths are deprecated aliases that call the same code. |
| A6 | `POST /org-groups` | Any signed-in user can create an org group, becomes its `leader`, and can then publish live events — bypassing the organizer application and college approval entirely. The frontend never calls it. | **Fixed** — super admin only. |
| A7 | `GET /events/{id}` | Returns drafts, `pending` and `private` events to anyone with the id. | **Fixed** — non-public events visible only to org members, the college's admins and super admins. |
| A8 | `POST /orders` | No check on event status or date: tickets can be bought for drafts, cancelled and finished events. | **Fixed**. |
| A9 | Gate controls (`/events/{id}/gate/*`) | `ticket_checker` can open/close the gate and reveal QR codes; per the new role table Security is scanner-only. | **Fixed** — open/close/reveal need `checkin.assist`+`events.edit` (Owner/Manager); scanning needs `scanner.use`. |
| A10 | `GET /org-groups/{id}/payouts` | Any `manager` sees payouts; new table restricts to Owner. | **Fixed** (`payouts.view`). |
| A11 | `GET /health/config` | Returns the personal ngrok relay URL (default hardcoded in `config.py`). | **Fixed** — reports configured/not configured only; default is `""`. |
| A12 | Global exception handler (`main.py`) | Returns `"{ExceptionType}: {message}"` to the client, which can include database error text. | **Noted** — useful to the owner for debugging on Render; recommend replacing with a request id once logs are centralised. |
| A13 | `GET /health/egress` | Unauthenticated; each call opens six sockets with 20 s timeouts — cheap way to tie up workers. | **Noted** — README documents it as intentionally public; now rate-limited per IP. |
| A14 | Super-admin JWTs | 8 h token, but the marker was per user and not tied to the token, so a second device's login silently "verified" any other token for that user. | **Fixed** (A1). One active super-admin session per account; a new login ends the previous one. |
| FE1 | `/admin/*` | Guarded only by "signed in"; the API enforces scope. Acceptable (backend is the gate). | Noted |
| FE2 | `/super/*` | `SuperAdminGate` trusted `/auth/super-admin/status`, which reported `verified` off the per-user marker. | **Fixed** with A1. |
| FE3 | `/org/:orgId/*` | Rendered every nav item to every member; buttons for actions the role cannot do. | **Fixed** — capability-driven nav (backend still enforces). |

### Unauthenticated routes reviewed

| Route | Intended public? |
|---|---|
| `GET /health`, `/health/config`, `/health/egress` | Yes (diagnostics, now value-free) |
| `POST /auth/google`, `/auth/super/request-code`, `/auth/super/verify-code` | Yes (login) |
| `GET /events`, `/events/{id}` (public ones), `/events/{id}/tiers`, `/events/{id}/media`, `/events/{id}/hype`, `/events/{id}/reviews`, `/events/{id}/co-hosts` | Yes (discovery) |
| `GET /colleges`, `/org-groups`, `/org-groups/{id}`, `/org-groups/{id}/score` | Yes (directory) |
| `GET /scoring-config/{key}`, `/polls/{id}/results`, `/prime-pass/plans` | Yes (read-only, non-personal) |
| `POST /webhooks/razorpay` | Yes — HMAC-verified |
| New: `/scanner/*` | Scanner-token only (see §8 of the brief) |

---

## 3. Mobile (< 768 px)

Checked by reading CSS breakpoints and then in the in-app browser at 375 px
and 1440 px against a local build (no backend data, so lists show their
empty/error states).

- Super-admin and college-admin tables (`.admin-table`) overflow
  horizontally with no scroll container. — **Fixed** (wrapped, scrollable).
- `DashboardShell` sidebar: hidden below 768 px with no way to open it
  (the `sidebarOpen` toggle has no button). Organizer pages were
  unreachable except by URL on phones. — **Fixed** by the Organizer-mode
  layout (bottom nav on mobile).
- Search sort buttons were ~24 px tall (below the 44 px touch target). — **Fixed**.
- Gate scanner: controls stacked below the camera, off-screen on 375×667. — **Fixed** in the new scanner.

---

## 4. Expired data

| Where | What happens | Status |
|---|---|---|
| `GET /events` (home, search) | `completed`/`ongoing` included, no date filter. The home "Upcoming" section sorts ascending, so the *oldest finished* events come first. | **Fixed** — query-level `ends_at >= now()` (or `starts_at` when no end) and `status != expired`. |
| `GET /events/{id}` | Past events still show "Buy". | **Fixed** (FE shows "Event ended"; BE refuses orders). |
| `POST /orders` | Accepts orders for finished events. | **Fixed** (A8). |
| `/users/me/tickets` | Past tickets mixed with upcoming ones. | **Fixed** — split into Upcoming / Past. |
| `/users/me/wishlist` | Past events stay in the wishlist. | **Noted** — shown with an "Ended" badge rather than dropped. |
| Organizer dashboards | Past events listed with live controls. | Noted — kept for history; gate controls disabled after `ends_at`. |
| Nothing ever moves an event to a terminal state | `completed` is never set automatically. | **Fixed** — hourly expiry job. |

---

## 5. Email

Transport: `active_transport()` picks exactly one (relay → Resend → Brevo →
SMTP) and never fails over. Production runs `local` (ngrok relay); Resend and
Brevo have no keys. When the relay machine or tunnel is down every send
fails.

| Path | Trigger | Failure surfaced as | Status |
|---|---|---|---|
| `POST /auth/super/request-code` | Super-admin login | 502 with the raw exception text, which can include the relay's response body | **Fixed** — failover; 503 with a fixed, user-safe message |
| `POST /auth/super-admin/request-code` | Step-up | Same | **Fixed** |
| `POST /auth/verify-college-email/request` | Student college verification | Same | **Fixed** |
| `services/notifications.notify(email_*)` — organizer decision, ticket confirmations, theft decisions | Background-ish, inside the request | Logged and swallowed (in-app notification still created) | **Fixed** — goes through the failover; still non-fatal by design |
| Super-admin invite (`POST /auth/super/admins`) | No email was sent at all | — | **Fixed** — invite email sent; failure reported inline, grant kept |
| College-admin grant (`POST /college-admins`) | No email | — | **Fixed** — notification email |

Frontend: `SuperLoginPage` showed whatever `detail` came back (raw relay
errors), had a fixed 45 s cooldown unrelated to the server's limit, and
treated "expired" and "wrong code" the same. `AdminManagementPage` used
toasts only. — **Fixed** (distinct messages for send failure, 429 with
`Retry-After`, expired, wrong code with attempts left).
