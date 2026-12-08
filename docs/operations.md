# Operations

Runbook for the scheduled jobs and other things that need a person.
Nothing here runs against production on its own until the secrets it names
are set.

## Before deploying `feat/festify-update`

Merging to `main` deploys (Render and Vercel). Do these first, in order.

1. **Email: keep a working transport.** `LOCAL_MAIL_URL` used to default
   to a hard-coded ngrok URL; the default is now empty. If Render does not
   set `LOCAL_MAIL_URL` explicitly, the relay drops out on deploy and, with
   no other transport, every login code fails. Either:
   - *recommended:* set `RESEND_API_KEY` and `EMAIL_FROM` (an address on a
     domain verified in Resend) — works on Render's free tier and does not
     depend on a machine being online; or
   - set `LOCAL_MAIL_URL` (and `LOCAL_API_KEY`) on Render to keep the relay.
   - or use the Vercel relay (`frontend/api/mail/send.py`), which sends
     through Gmail SMTP from Vercel: on Vercel (Production) set
     `SMTP_MAIL`, `SMTP_PASSWORD` (Gmail App Password) and `LOCAL_API_KEY`;
     on Render set `LOCAL_MAIL_URL=https://festify-lac.vercel.app/api/mail`
     and the same `LOCAL_API_KEY`. `GET /api/mail/send` answers
     `{"configured": true}` once Vercel has all three; it sends nothing.
   Transports are now tried in order (relay → Resend → Brevo → SMTP) until
   one accepts, so setting both is fine.
2. **Schema.** Dump the live schema (`supabase db dump --schema-only`) and
   keep it — the repo's migrations have drifted (`docs/audit.md` §0).
   Then apply the migrations below, in order.
3. **QR signing key** (optional, but needed for offline scanning of new
   tickets): see *Ticket QR signing* below.
4. **Scheduled jobs:** see *Event expiry and retention purge* below.
5. **Super admins sign in again** after the deploy: tokens issued before
   it carry no step-up claim and are refused by the super-admin APIs.
6. **Razorpay webhook secret.** `POST /webhooks/razorpay` now answers 503
   while `RAZORPAY_WEBHOOK_SECRET` is empty (an empty key let anyone sign a
   fake `payment.captured`). If the webhook is registered in the Razorpay
   dashboard, set the same secret on Render. Checkout does not depend on
   it: the browser confirms payment through `verify-payment` first.

## Migrations to run

All are additive and idempotent (safe to re-run). Each file starts with
its rollback; the summary here says what the rollback costs.

| File | Adds | Needed by | Rollback loses |
|---|---|---|---|
| `0009_hot_path_indexes.sql` | indexes on the event, ticket, hype, review and role filters; `pg_trgm` | speed only; the API works without it | nothing (indexes only). On a large table run each `CREATE INDEX CONCURRENTLY` by hand instead. |
| `0010_org_roles_and_rls.sql` | `staff` role allowed; `festify_org_capability()`; RLS policies for direct (non-API) access | granting the Staff role; existing `leader`/`ticket_checker` rows need no change | Staff grants (the CHECK cannot be restored while `staff` rows exist) |
| `0011_aggregate_functions.sql` | `festify_event_stats`, `festify_tier_sold`, `festify_gate_counts` | speed; the API falls back without them | nothing |
| `0012_event_expiry_retention.sql` | `expired` event status; `expired_at`, `purged_at`, `retention_hold(_reason)`; `event_archives` | the hourly expiry job and the purge — apply **before** the first job run | `event_archives` rows |
| `0013_offline_gate.sql` | `gate_tokens`, `gate_scan_log`; `ticket_scans.client_scan_id`, `.gate_id` | gate links and scanner sync | gate links and scan history |

These were checked with a SQL parser (`pglast`) and against the API's test
doubles, **not** applied to a real Postgres. Try them on a Supabase branch
or a copy of the database first.

## Ticket QR signing

Tickets for an event with a signing key show a signed QR
(`F1.<payload>.<signature>`, Ed25519) that the gate scanner can verify
with no network. Without a key, tickets keep the old plain code, which
the scanner checks against its downloaded ticket list, or with the
server when online.

**Set up:**

1. `cd backend && python scripts/gen_qr_key.py k1` (run where you can see
   the output; nothing is written to disk).
2. Render → backend → Environment: the printed `QR_SIGNING_KEY_ID` and
   `QR_SIGNING_PRIVATE_KEY`. Keep the printed public-key line somewhere
   safe (a password manager), for rotation.
3. Check `GET /gate-scanner/keys` lists `k1`.

**Rotate** (key exposed, or routinely):

1. Note the current public key: `GET /gate-scanner/keys` → `kid:public_key`.
2. Add it to `QR_VERIFY_PUBLIC_KEYS` (comma-separated `kid:base64url`), so
   QRs already on screens and in scanner caches keep verifying.
3. Generate `k2` and replace `QR_SIGNING_KEY_ID` / `QR_SIGNING_PRIVATE_KEY`.
4. After the last event signed with `k1` has ended, remove `k1` from
   `QR_VERIFY_PUBLIC_KEYS`. If the key leaked, remove it at once instead:
   QRs signed with it then need the online check.

**Legacy tickets** (issued before a key was set) keep working: the scanner
matches them against a hashed list in its download, and online they are
checked by the server as before.

## Gate scanner links

Organizer → Gate → *Scanner links* creates a link for one event. The
token is in the URL fragment (`#t=…`), so it never reaches server logs;
only its SHA-256 is stored. It is shown once. A link works until it is
revoked or until `GATE_TOKEN_GRACE_HOURS` (default 6) after the event
ends. Requests are rate-limited per link and per network, and repeated
bad tokens from one network are refused for up to 10 minutes.

If a phone with a link is lost: revoke the link (Gate → Scanner links →
Revoke). Scans already synced stay; anything it scanned offline and
never synced is lost.

## Event expiry and retention purge

**What runs.** `.github/workflows/lifecycle-cron.yml` calls the API:

| When | Call | Effect |
|---|---|---|
| Hourly, :07 | `POST /internal/jobs/expire` | Events whose end has passed (or, with no end time, that started over 24 h ago) in `live`, `early_access`, `on_sale`, `sold_out`, `ongoing` or `completed` move to `expired`; their `issued` tickets move to `expired`. Scanned tickets keep their status. Public list cache is invalidated. One `audit_log` row (`events.expired`). |
| Daily, 03:37 UTC | `POST /internal/jobs/purge` | **Report only.** Lists events expired more than `RETENTION_DAYS` ago that would be purged, which are held and why, and row counts per table. Deletes nothing. |

Public lists do not wait for this job: finished events are excluded at
query level the moment they end.

**Why GitHub Actions** rather than Render Cron or pg_cron: Render cron jobs
are a paid service type; pg_cron would put the logic in SQL, away from the
holds, the Storage/Redis cleanup and the audit trail, and it cannot reach
Storage at all. A scheduled workflow is free, keeps one implementation (the
API), and authenticates with a shared secret compared in constant time.

**Setup (manual):**

1. Generate a secret: `python -c "import secrets; print(secrets.token_urlsafe(32))"`.
2. Render → backend service → Environment: `CRON_SECRET=<secret>`;
   optionally `RETENTION_DAYS` (default 30).
3. GitHub → repository → Settings → Secrets → Actions:
   `CRON_SECRET=<same secret>`, `FESTIFY_API_URL=https://<your API host>`.
4. Apply migration `0012_event_expiry_retention.sql` **before** the first
   run (the job writes `status = 'expired'`, `expired_at`).
5. Actions → Event lifecycle → Run workflow → `expire`, and check the output.

**Running a real purge** (deletes personal data; cannot be undone):

1. Read the latest daily report (Actions log), or run it yourself:
   `curl -X POST -H "X-Cron-Secret: $CRON_SECRET" "$API/internal/jobs/purge"`.
2. Resolve or hold anything that must be kept: set
   `events.retention_hold = true` and `retention_hold_reason` for an event
   with an open refund or chargeback (refunds happen in the Razorpay
   dashboard, so the app cannot see them).
3. Run with the flag:
   `curl -X POST -H "X-Cron-Secret: $CRON_SECRET" "$API/internal/jobs/purge?execute=true"`.
   A stepped-up super admin can call the same URL with their token.

What the purge does per event, in order: writes `event_archives` (counts,
revenue, per-tier sales, ratings; no personal data) → deletes scans,
assignments, resolved theft reports, reviews, notifications, ticket groups,
tickets, hypes, wishlist and waitlist entries, poll votes, media rows, bulk
requests, feedback requests → sets `events.purged_at` → removes the event's
Storage objects → deletes Redis keys `ev:{event_id}:*` → writes
`audit_log` (`retention.purged`). Orders, payouts, tiers, polls, change
requests and the event row itself are kept.

Holds (the event is skipped and reported): `retention_hold`, a ticket in
`theft_reported`, a pending theft report, an open support ticket whose
`related_id` is the event or one of its tickets or orders, an order in a
refund or dispute state.

If one event fails (for example a foreign key from a table this list does
not know about), it is reported with the database error, logged to
`audit_log` (`retention.purge_failed`) and the others continue. The archive
row written before the failure is never overwritten, so re-running is safe.
