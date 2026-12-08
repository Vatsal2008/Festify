-- 0009: indexes for the filters the API actually runs.
--
-- Until now only primary keys and a few UNIQUE constraints existed, so
-- every event list, ticket count and scan lookup was a sequential scan.
--
-- Plain CREATE INDEX takes a short write lock per table. At Festify's
-- current size that is milliseconds; on a large table run each statement
-- by hand as CREATE INDEX CONCURRENTLY (outside a transaction) instead.
--
-- Idempotent (IF NOT EXISTS). Tables created outside the migrations are
-- guarded with to_regclass so this runs on a database where they are
-- missing.
--
-- ROLLBACK: DROP INDEX IF EXISTS <each name below>;  -- no data is touched.
-- pg_trgm can stay installed; drop it only if nothing else uses it.

-- In the extensions schema, as Supabase expects: installed in public, its
-- functions would be callable through the REST API with the anon key.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- events: discovery filters on status + visibility, orders by starts_at,
-- and excludes finished events by ends_at.
CREATE INDEX IF NOT EXISTS idx_events_public_listing
  ON public.events (status, visibility, starts_at);
CREATE INDEX IF NOT EXISTS idx_events_ends_at ON public.events (ends_at);
CREATE INDEX IF NOT EXISTS idx_events_college ON public.events (college_id);
CREATE INDEX IF NOT EXISTS idx_events_org ON public.events (org_group_id, starts_at DESC);
-- Search is ILIKE '%term%' on title and venue; only trigram indexes help.
CREATE INDEX IF NOT EXISTS idx_events_title_trgm ON public.events USING gin (title extensions.gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_events_venue_trgm ON public.events USING gin (venue extensions.gin_trgm_ops);

-- tickets: sold counts per tier and per event, the wallet, and the
-- scanner's exact and prefix lookups by verify_code.
CREATE INDEX IF NOT EXISTS idx_tickets_event_status ON public.tickets (event_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_tier_status ON public.tickets (ticket_tier_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_owner ON public.tickets (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_verify_code ON public.tickets (verify_code);
CREATE INDEX IF NOT EXISTS idx_tickets_verify_code_trgm ON public.tickets USING gin (verify_code extensions.gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_tickets_event_created ON public.tickets (event_id, created_at, id);

-- ticket_scans(ticket_id) is already covered by UNIQUE (ticket_id, day_number).

CREATE INDEX IF NOT EXISTS idx_ticket_tiers_event ON public.ticket_tiers (event_id);
CREATE INDEX IF NOT EXISTS idx_event_hypes_event ON public.event_hypes (event_id);
CREATE INDEX IF NOT EXISTS idx_event_reviews_event ON public.event_reviews (event_id);
CREATE INDEX IF NOT EXISTS idx_orders_event_status ON public.orders (event_id, status);
CREATE INDEX IF NOT EXISTS idx_org_payouts_org ON public.org_payouts (org_group_id, created_at DESC);

DO $$
BEGIN
  IF to_regclass('public.event_media') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_event_media_event ON public.event_media (event_id, status, placement)';
  END IF;
  IF to_regclass('public.notifications') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_notifications_user ON public.notifications (user_id)';
  END IF;
END $$;
