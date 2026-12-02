# Upgrade summary

Branch `upgrade/perf-rbac-gate-expiry` (PR #1), small commits, one concern
each. **Nothing has been deployed, and none of migrations 0009–0013 has been
applied to any database.** Read **"Before you deploy"** first, then **"Second
pass: what review found"** — a review of the migrations and API found real
bugs in the first version (one of which would have deleted paid orders); they
are fixed here.

What was verified, and how:

| | |
|---|---|
| Backend | 221 pytest tests (RBAC, feed/cache/pagination, gate tokens, offline sync conflicts, expiry, dashboard, wallet, and the review fixes below) |
| Database | 28 checks running **every migration on a real PostgreSQL** (PGlite, no Docker), in both layouts of the `pg_trgm` extension — triggers, aggregates, partial-index usage, cascades to any depth, retention, RLS as the `anon` role, re-runnability |
| Live structure | The same migrations applied to a **replica of your Supabase test project's real structure** (43 tables, 87 foreign keys, read from the project; nothing was written to it) — no problems |
| Frontend | 24 Node tests, including **a QR signed by the Python backend verified by the JavaScript scanner** |
| End to end | Real API + real frontend in a browser at 375 px: live dashboard counters updating over SSE while a gate device synced signed, duplicate and forged scans |

---

## What changed

**1. Audit** — `docs/upgrade/AUDIT.md`.

**2. UI redesign** — landing, search, profile, organizer dashboard (+ event
operations), gate scanner. One UI kit (`frontend/src/ui`) on the existing
palette and fonts: mobile-first container, fluid type, 44 px targets, and
skeleton / empty / error states that every data view gets from one
component (`DataState`). Skeletons have the real card's footprint, so nothing
jumps when data arrives (CLS 0.000).
Search: results as you type, suggestions with arrow-key navigation, `/` to
focus, infinite scroll, sort in a bottom sheet on phones, all state in the URL.

**3. Performance**
- Migration 0009: partial indexes matching each feed ordering, trigram indexes for search, maintained `hype_count` / `min_price` / `max_price` / `effective_end` columns, three aggregate SQL functions.
- `GET /events/feed`: keyset (cursor) pagination, lean columns, Redis cache with **version-bump invalidation on every write**; viewer flags (`is_hyped`, …) are overlaid per request so they cannot leak between users.
- `GET /events/suggest` for instant search. Gate counts no longer download every ticket id.
- Frontend: route-level code splitting, hero video only on fast desktop links after load, fonts without a CSS `@import` chain and non-blocking, prefetch of an event's page on hover/focus/touch, lazy images with dimensions (+ optional Supabase `srcset` via `VITE_IMAGE_TRANSFORMS`), framer-motion off the landing page's critical path.
- Dashboard counters over **server-sent events** instead of polling (falls back to 10 s polling if a proxy buffers the stream).

**4. Organizer roles** — `owner / manager / staff / security`, enforced on the
server in one table (`backend/app/rbac.py`); endpoints ask for a *permission*,
never a role name. The dashboard response is shaped per role: a security
guard's payload contains no money at all, rather than money the UI hides.
Owner-only team management with a last-owner guard.

**5. Gate scanner** — `/gate/:eventId`, no account. Per-gate link (token in
the URL `#fragment`, stored only as a SHA-256 hash, shown once, scoped to one
event, expires after the event, revocable, rate-limited, accepted by nothing
but `/gate-api`) or an 8-digit PIN (keyed HMAC at rest). QR = `FQ1.<payload>.<Ed25519 signature>`;
the device holds only the public key. PWA: IndexedDB ticket list and scan
queue (a scan is written before anything else), service worker for the offline
shell, idempotent batch sync. Two gates scanning the same ticket: **earliest
timestamp wins regardless of sync order**, the other is a recorded duplicate.
Every scan, live or synced later, reaches the dashboard: live check-in count,
by-gate breakdown, and an acknowledgeable duplicate / forged / blocked alert list.
The scanner shows online/offline and the unsynced count.

**6. Expiry** — hourly job (in-process under a Redis lock, plus
`POST /internal/jobs/expiry`): events past their end → `expired` with their
unscanned tickets, in one SQL statement. Public feed, search and suggestions
filter on the end time directly, so removal does not wait for the job. After
`EVENT_RETENTION_DAYS` (30): an aggregate row (tickets sold, check-ins,
revenue, refunds, platform fees, net payout, hype, rating) is written to
`event_history`, then storage files, Redis keys, and finally the event row
(dependants cascade). A failure at any step leaves the event for the next run.

---

## Performance: before → after

| Metric | Before | After | Measured how |
|---|---|---|---|
| Rows read per `/events` page | 14,017 | **193** (73× fewer) | `bench_feed.py`, in-memory fake |
| Queries per request, warm cache | 7 | **0** | same |
| Landing-page JS | 686 kB (201 kB gz) | **401 kB (128.5 kB gz)** | `scripts/measure-bundle.mjs` |
| Page weight, mobile | 1,338 kB | **316 kB** (−76 %) | Lighthouse |
| **LCP** (Lighthouse mobile, simulated slow 4G + 4× CPU, median of 3) | 3,859 ms | **2,277 ms** (−41 %; range 2,244–2,303) | `npx lighthouse` on production builds |
| FCP | 3,709 ms | 2,127 ms | same |
| Lighthouse performance score | 74 | 88 | same |
| CLS | 0.000 | 0.000 | same |
| TBT | 347 ms | 360 ms (unchanged) | same |
| **API p95, cached reads** | not measured | **35–60 ms** (feed 58 ms, search 41 ms, event 35 ms, dashboard 51 ms) | `bench_api.py`, 400 req × 8 concurrent, 127.0.0.1, in-memory DB |

**Targets: LCP < 2 s on 4G — not met (2.28 s).** Lighthouse's profile is
stricter than plain 4G, but it is still 14 % over. What remains is render
delay (blocking CSS and main-thread work under 4× CPU), not the network: the
image arrives in ~190 ms. I tried painting a static hero from `index.html`;
it measured *worse and noisier* (median 3.3 s, 2.4–3.3 s range), so I reverted it.
The next steps that would move it are inlining critical CSS or server-rendering
the landing page.
**API p95 < 300 ms on cached reads — met** (35–60 ms), **but** that is the
API's own cost against an in-memory database; it does not include a network or
a real database. Run `scripts/bench_api.py` against the deployment from the
region your users are in for the real number.

---

## Routes that were exposed and are now fixed

| Route | Was | Now |
|---|---|---|
| `POST /org-groups` | any signed-in user became an organizer, skipping approval | super admin only |
| `GET /events/{id}`, `/tiers` | any event, incl. drafts/private/college-only, to anyone with the id | 404 unless public-and-live, or the viewer is on the team / super admin / a verified student of that college / a ticket holder |
| `gate/reveal-qr`, `hide-qr`, `open`, `close` | callable by the scanner role | `gate.manage` (owner, manager) |
| `GET /tickets/{id}` | handed staff the `verify_code` secret | secret stripped; requires `event.view_attendees` |
| `GET /org-groups/{id}/payouts` | any manager | owner only |
| `GET /org-groups` | ban stage of every organizer, publicly | admin-only fields |
| `GET /org-groups/{id}/events` | unbounded, manager-only | member-readable (scanner needs it), capped |
| Frontend `/org/*`, `/admin/*` | any signed-in user | membership / permission / college-admin guards (UI courtesy; the API is the control) |

---

## Before you deploy — new env vars and migrations

**New env vars** (all in `.env.example`):

| Var | Notes |
|---|---|
| `QR_SIGNING_PRIVATE_KEY` | **Set this.** 32 random bytes, base64 (`python -c "import os,base64;print(base64.urlsafe_b64encode(os.urandom(32)).decode())"`). If unset a key is derived from `JWT_SECRET`, so rotating the JWT secret would silently invalidate every issued ticket. |
| `CRON_SECRET` | Optional. Enables `POST /internal/jobs/expiry` (`X-Cron-Secret` header) for Render Cron / GitHub Actions. **You will want it:** a sleeping free-tier instance runs no in-process jobs. |
| `EVENT_RETENTION_DAYS` | default 30 |
| `EXPIRY_JOB_ENABLED`, `EXPIRY_JOB_INTERVAL_SECONDS` | default `true`, `3600` |
| `GATE_TOKEN_GRACE_HOURS` | default 6 |
| `VITE_IMAGE_TRANSFORMS` | frontend, default off — only if your Supabase plan has image transformations |

**Migrations — run in this order, around the deploy:**

1. `0009_perf_indexes_and_sort_keys.sql`, `0011_gate_scanner.sql`, `0012_event_expiry_retention.sql`, `0013_rls_everywhere_and_public_read.sql` — additive; safe for the *old* API.
2. **Deploy the API.**
3. `0010_org_rbac.sql` — immediately after. It rewrites `leader → owner`, `ticket_checker → security`. The new API reads both spellings, but writes `owner`, which the old CHECK constraint rejects until this runs.

(That is the order the files must be applied in — `0009, 0011, 0012, 0010,
0013` if you run them all in one go — not the numeric one.)

Run them on a staging copy first and take a backup. I verified them on a
reconstructed schema (the migrations folder does not define every table
production has — `event_media`, `notifications`, ticket groups — so I stubbed
`event_media`). Migration 0012 rewrites **every** foreign key into
`events/tickets/orders/ticket_tiers` to `ON DELETE CASCADE` (so a purge is one
atomic statement), `org_payouts` to `SET NULL` so the financial ledger survives.
Check `SELECT conrelid::regclass FROM pg_constraint WHERE confrelid IN ('events'::regclass,'tickets'::regclass,'orders'::regclass,'ticket_tiers'::regclass)` is a list you expect.

`cd scripts/db-check && npm install && npm run check` re-runs the database checks.

---

## Decisions I made on my own

1. **Cloudflare R2 → Supabase Storage.** The repo has no R2 anywhere; media lives in the `event-media` Supabase bucket. The purge cleans that bucket.
2. **Supabase RLS can't enforce the roles.** Festify signs users in with its own JWT, not Supabase Auth, so `auth.uid()` is never set and a per-user policy could never match. Authorization is enforced in FastAPI. RLS is the second line: on for every table (the first version of this document said it already was — it was not; `org_payouts` and others had it off, which is migration 0013), with the public-catalogue reads of 0003 narrowed so a draft event or an unpublished event's prices are not readable with the anon key.
3. **Supabase Realtime → SSE.** Realtime needs the anon key plus policies the above makes impossible; SSE reuses the app's own auth and needs no new service.
4. **Role details.** Manager can run the gate and create links (spec says "the organizer"); staff can scan (spec: "check-in support"); owner alone sees payouts and manages roles. Legacy names are accepted on read.
5. **Gate switch is enforced for online scans only.** An offline device cannot know the organizer opened the gate; blocking it would strand a guard in a basement. The signed QR's validity window (event start − 12 h → end + 12 h) is the offline guard. This is a deliberate trade-off.
6. **Earliest scan wins; ties break on the device-generated scan id** so two gates syncing in either order reach the same verdict. A device clock claiming a time in the future is clamped to now (a wrong clock must not win every race); the scanner warns when its clock is off.
7. **PIN sign-in mints a child session** of the gate link, so revoking the link ends every PIN session too. Gate-link tokens in the `#fragment` never reach a server or log and are stripped from the address bar after use.
8. **Discovery excludes `completed`.** An ended event is over; it leaves lists by time, not by status.
9. **Direct links to `expired` / private events still work for ticket holders**, so a buyer can still open their ticket and leave a review.
10. **Retention counts from expiry**, not from the event's end.
11. **`GET /events` stays a bare array** (with `X-Next-Cursor`), so nothing that already calls it breaks; the new frontend uses `GET /events/feed`.
12. **`tickets.status` CHECK widened** to what the code already wrote (`used`, `cancelled`, `revoked`, `theft_reported`) — the migration folder disallowed them.
13. **Sold counts** now include `used` and `theft_reported` (they were sold).
14. **Hero video only on fast desktop links.** Phones get the poster.
15. **Credentials.** Until you gave me `Festify.env` and said it was a test project, I used none and ran everything against an in-memory database. After that I loaded it into a process environment only (never printed, copied or committed) and made **read-only** calls: the Supabase project's structure and a few `SELECT`s to confirm the keyset/search filter syntax works on real PostgREST. Nothing was written to Supabase. `Festify passwords.txt` and other files on your Desktop were never read.
16. **Ended events stay visible to their own organizer** (dashboard, event list, attendees, sales) until the retention window closes and they are purged; only the public stops seeing them. "Events run" on an organizer's page counts the `event_history` aggregate too, so it does not shrink as old events are purged.

---

## Second pass: what review found

After the first version I had the migrations and API reviewed adversarially
and fixed what held up. The serious ones:

| Severity | Finding | Fix |
|---|---|---|
| **High** | The expiry job flipped *any* event past its end to `expired` — including `cancelled`, `postponed`, `draft` and `pending` ones that never ran — and the 30-day purge then deleted them **together with their paid orders**. | An allow-list of statuses that actually ran; the others are left alone (`0012`, tested on PGlite). |
| Medium | The purge failed on second-level foreign keys (poll votes → polls → event, group members → groups → event), so an event with a poll was never deleted. | The FK rewrite is now recursive through the whole tree: 39 foreign keys on your project's structure, all cascade or null. |
| Medium | After the job flipped an event to `expired`, gate devices holding offline scans could no longer sync them. | The link's own expiry (event end + grace) is the bound, not the event's status. |
| Medium | Rate-limit `INCR` then `EXPIRE` — a failure between them left a counter with no expiry and locked that caller out forever. | `SET … EX NX` creates the key with its TTL in one command. |
| Medium | Staff see masked attendee emails, but `?q=` also matched the email, so one could be recovered a character at a time. | Only roles that may see the address may search it; searches need 3+ characters. |
| Medium | `POST …/team` and the admin checks used `ilike` with the typed address, so `%@x.com` picked the first matching user and `_` matched any character. | `escape_like` plus an exact comparison, in team add, `is_super_admin` and the super-admin login gate. |
| Medium | `org_payouts` (the payout ledger) had RLS **off**, so the public anon key could read it through PostgREST. | `0013` enables RLS on every public table. |
| Low | A forged pagination cursor reached an `or()` filter. | Cursors must be exactly the shape issued (number or timestamp + UUID) or the request is a 400. |
| Low | SSE re-checked access only on connect, so a removed manager kept a live feed for up to 30 minutes. | Re-authorised every 60 s; the server ends the stream with `event: forbidden` and the client treats it as a 403. |
| Low | A malformed id in a URL (`/events/not-a-uuid`) was a 500 and a stack trace. | PostgreSQL's 22P02 is a 404. |

Found by me while fixing those, and fixed:

- **PostgREST caps every response at 1,000 rows** (`.limit(20000)` does not override it; it silently returns 1,000). That made the manifest's list of existing scans, the check-in counters, sales totals and the payout ledger quietly wrong on any large event. They now page (`fetch_all`) or aggregate in SQL (`event_checkin_by_gate`).
- **The live dashboard stream polled Redis every 2 s** — about 1,800 commands an hour per open dashboard, enough to exhaust a free Upstash plan. It now reads an in-process counter (free) every 2 s and Redis every 15 s, only to hear about changes made on other instances.
- A typed booking code always recorded **day 1**, so day 2 of a multi-day pass was refused as a duplicate. The device sends the calendar day and the server clamps it to the ticket. Typed codes must now be hex (they were passed to `LIKE`).
- A PIN sign-in did not count as use of its gate link, so a gate staffed entirely by PIN looked permanently offline on the dashboard.
- A PIN's rate limiter failing open meant an 8-digit PIN could be brute-forced during a Redis outage. PIN attempts now **fail closed** (503); signing in with a link token still works, since a 256-bit token cannot be guessed.
- Scans written by the old API (no `event_id`) are filled in by a trigger, so they appear in the new counters.

Looked at and refuted, so unchanged: refund reconciliation in `event_history`,
the legacy-role mapping in `0010`, and `X-Forwarded-For` handling for PIN limits.

---

## Left undone, or not verified

- **The migrations have not been applied to Supabase.** They ran on PGlite and on a replica of your project's *structure*, not on the project itself. Apply them to the test project first (order above), then re-run the API against it.
- **Redis has never run against a real Upstash.** The host in `Festify.env` no longer resolves (the database looks deleted or archived), so everything Redis-backed — the cache, rate limiting, PIN sign-in and live updates across instances — was tested through the in-process fallback and the REST command format only. Create a new Upstash database and put its URL and token in the environment before relying on any of it.
- **Last-owner guard is check-then-act.** Two owners demoting each other in the same instant could leave a team with no owner. A database constraint (or a transactional function) would close it; I did not add one.
- **Attendee name search returns at most 50 matching users** before filtering to the event, so on a very large platform a common name can miss. Fine at campus scale; a join in SQL fixes it.
- **0003's public-read policy on `org_groups` and `event_hypes` is `USING (true)`.** Through PostgREST with the anon key that includes `org_groups` columns the API deliberately hides (ban stage). The app never calls PostgREST from the browser, so I left it; dropping those policies is a one-line change if you agree.
- **GitGuardian** flags a throwaway test key in an *earlier commit* of this branch (`1da2d0b`). It is a made-up fixture, not a secret; the literal has since been removed from the file. Clearing the check means either marking it a false positive in GitGuardian or rewriting history and force-pushing — your call.
- **Not tested on a phone.** Camera scanning and the service worker could not run in the preview browser (it blocks both). Their logic is covered by simulation: the verifier against the Python signer, the decision rules, and the worker's offline behaviour in a simulated Cache Storage. Do one real device rehearsal before an event: install, go offline, scan, reconnect.
- **LCP target missed** (2.28 s vs 2 s) — see above.
- **Other screens not redesigned**: event detail, wallet, notifications, Prime Pass, event builder, college-admin, super-admin. They still use the old `QueryBoundary` (a spinner, not a skeleton). The mobile audit found no horizontal overflow on those I could load, but I did not review them visually.
- **`get_current_user` still queries the database on every authenticated request** — the hottest path in the API. A short per-process cache is the obvious fix; I held back because stale user rows would surprise the college-verification flow.
- **Hype toggles don't invalidate the feed cache** (counts lag by up to 60 s); sales and every edit do.
- **Role changes** take effect on the server at once; the dashboard's copy of a user's permissions refreshes on the next `/auth/me`.
- `docs/frontend.md` and `docs/theme.md` describe a teal "Elicit" design the code no longer uses; not updated.
- `/health/egress` (unauthenticated, makes outbound connections) and the duplicate `/auth/super-admin/*` routes are noted in the audit, not changed.
