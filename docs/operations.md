# Operations

Runbook for the scheduled jobs and other things that need a person.
Nothing here runs against production on its own until the secrets it names
are set.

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
