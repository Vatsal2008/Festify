-- 0012: expire finished events; retention purge with an aggregate kept.
--
-- 1. events.status gains 'expired'. tickets.status keeps 'expired' (it
--    was in the original CHECK; re-asserted here in case the live
--    constraint drifted). Each CHECK is rebuilt as the UNION of what the
--    live constraint already allows, what the rows already hold, and the
--    new value -- so no status the app writes today can start failing.
--    Added NOT VALID: existing rows are not re-scanned, no long lock.
-- 2. events gets expired_at, purged_at, retention_hold(+reason).
--    retention_hold is the manual hold: set it while a refund, dispute
--    or legal request about the event is open (refunds are handled in the
--    Razorpay dashboard, so the app cannot see them).
-- 3. event_archives: one aggregate row per purged event, written BEFORE
--    anything is deleted. No personal data in it.
--
-- The hourly job itself runs in the API (POST /internal/jobs/expire),
-- triggered by .github/workflows/lifecycle-cron.yml. See the pg_cron
-- note at the end for the in-database alternative.
--
-- Idempotent. ROLLBACK (data in event_archives is lost by step 3):
--   UPDATE public.events SET status = 'completed' WHERE status = 'expired';
--   UPDATE public.tickets t SET status = 'issued' FROM public.events e
--     WHERE t.event_id = e.id AND e.purged_at IS NULL AND t.status = 'expired';
--   ALTER TABLE public.events DROP CONSTRAINT IF EXISTS events_status_check;
--     -- then re-add the previous list without 'expired' if wanted
--   DROP TABLE IF EXISTS public.event_archives;
--   ALTER TABLE public.events DROP COLUMN IF EXISTS expired_at,
--     DROP COLUMN IF EXISTS purged_at, DROP COLUMN IF EXISTS retention_hold,
--     DROP COLUMN IF EXISTS retention_hold_reason;

DO $$
DECLARE
  target record;
  con record;
  allowed text[];
  existing text[];
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('events', 'events_status_check', 'expired'),
      ('tickets', 'tickets_status_check', 'expired')
    ) AS t(tbl, con_name, extra)
  LOOP
    allowed := ARRAY[target.extra];

    -- Every CHECK on the table that constrains status: keep its values,
    -- then drop it.
    FOR con IN
      SELECT c.conname, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      WHERE c.conrelid = format('public.%I', target.tbl)::regclass
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ~ '\mstatus\M'
    LOOP
      allowed := allowed || ARRAY(
        SELECT m[1] FROM regexp_matches(con.def, '''([^'']+)''', 'g') AS m
      );
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', target.tbl, con.conname);
    END LOOP;

    EXECUTE format('SELECT array_agg(DISTINCT status) FROM public.%I WHERE status IS NOT NULL', target.tbl)
      INTO existing;
    allowed := allowed || coalesce(existing, ARRAY[]::text[]);
    SELECT array_agg(DISTINCT v ORDER BY v) INTO allowed FROM unnest(allowed) AS v;

    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (status = ANY (%L::text[])) NOT VALID',
      target.tbl, target.con_name, allowed
    );
  END LOOP;
END $$;

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS expired_at timestamptz,
  ADD COLUMN IF NOT EXISTS purged_at timestamptz,
  ADD COLUMN IF NOT EXISTS retention_hold boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS retention_hold_reason text;

-- The purge scans expired events by when they expired.
CREATE INDEX IF NOT EXISTS idx_events_expired
  ON public.events (expired_at) WHERE status = 'expired' AND purged_at IS NULL;

CREATE TABLE IF NOT EXISTS public.event_archives (
  event_id uuid PRIMARY KEY,           -- no FK: the archive outlives any later event delete
  org_group_id uuid,
  college_id uuid,
  title text,
  category text,
  starts_at timestamptz,
  ends_at timestamptz,
  tickets_sold int NOT NULL DEFAULT 0,
  tickets_checked_in int NOT NULL DEFAULT 0,
  orders_paid int NOT NULL DEFAULT 0,
  gross_revenue numeric(12, 2) NOT NULL DEFAULT 0,
  tiers jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{name, price, sold}]
  hype_count int NOT NULL DEFAULT 0,
  wishlist_count int NOT NULL DEFAULT 0,
  waitlist_count int NOT NULL DEFAULT 0,
  review_count int NOT NULL DEFAULT 0,
  avg_rating numeric(3, 2),
  archived_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_event_archives_org ON public.event_archives (org_group_id, starts_at DESC);

-- Service role only (the API). No policies = no anon/authenticated access.
ALTER TABLE public.event_archives ENABLE ROW LEVEL SECURITY;

-- pg_cron alternative (not used; the GitHub Actions trigger keeps the
-- logic, its holds and its audit trail in one place, the API):
--   SELECT cron.schedule('festify-expire', '0 * * * *', $cron$
--     UPDATE public.events SET status = 'expired', expired_at = now()
--     WHERE status IN ('live','early_access','on_sale','sold_out','ongoing','completed')
--       AND (ends_at < now() OR (ends_at IS NULL AND starts_at < now() - interval '1 day'));
--   $cron$);
-- It would not expire tickets, bump the API cache or write audit_log.
