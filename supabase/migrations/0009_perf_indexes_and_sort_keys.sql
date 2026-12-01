-- Performance: indexes on the hot filters, denormalised sort keys, and the
-- aggregate functions that replace "download every row and count in Python".
--
-- Why this exists. Before this migration the only indexes in the schema
-- were primary keys and two unique indexes. Every discovery query -- the
-- homepage, search, a college's events -- was a sequential scan, and the
-- list endpoint then fetched EVERY hype row, review row and ticket row for
-- the events on the page just to count them.
--
-- Safe to re-run: every statement is IF NOT EXISTS / OR REPLACE.

-- ----------------------------------------------------------------------------
-- 0. Extensions
-- ----------------------------------------------------------------------------
-- Trigram indexes make `ILIKE '%term%'` (search) index-assisted instead of a
-- full scan. Supabase installs extensions into the `extensions` schema.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- ----------------------------------------------------------------------------
-- 1. events: 'expired' state and derived columns
-- ----------------------------------------------------------------------------
-- Drop every CHECK on events that mentions `status`, whatever it is called.
-- 0001 names it events_status_check, but production's DDL predates the
-- migration folder and its constraint names are not guaranteed to match;
-- DROP ... IF EXISTS on a guessed name would silently leave the old
-- constraint in place and 'expired' would then be rejected at runtime.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.events'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) ~ '\mstatus\M'
  LOOP
    EXECUTE format('ALTER TABLE public.events DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE events ADD CONSTRAINT events_status_check CHECK (status IN (
  'draft','pending','live','early_access','on_sale',
  'sold_out','ongoing','completed','postponed','cancelled','expired'
));

ALTER TABLE events
  ADD COLUMN IF NOT EXISTS effective_end timestamptz,
  ADD COLUMN IF NOT EXISTS hype_count    integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS min_price     numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_price     numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expired_at    timestamptz;

COMMENT ON COLUMN events.effective_end IS
  'ends_at, or starts_at + 12h when the organizer gave no end time. The single definition of "this event is over", used by public queries and the expiry job.';
COMMENT ON COLUMN events.hype_count IS
  'Denormalised count of event_hypes rows, kept current by trigger. Lets "trending" be an indexed ORDER BY instead of a Python sort.';

-- effective_end cannot be a GENERATED column: timestamptz + interval is only
-- STABLE, not IMMUTABLE. A trigger is the supported alternative.
CREATE OR REPLACE FUNCTION set_events_effective_end() RETURNS trigger AS $$
BEGIN
  NEW.effective_end := COALESCE(NEW.ends_at, NEW.starts_at + interval '12 hours');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_events_effective_end ON events;
CREATE TRIGGER trg_events_effective_end
  BEFORE INSERT OR UPDATE OF starts_at, ends_at ON events
  FOR EACH ROW EXECUTE FUNCTION set_events_effective_end();

UPDATE events
   SET effective_end = COALESCE(ends_at, starts_at + interval '12 hours')
 WHERE effective_end IS NULL;

-- hype_count: maintained incrementally so a hype toggle is O(1).
CREATE OR REPLACE FUNCTION bump_event_hype_count() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE events SET hype_count = hype_count + 1 WHERE id = NEW.event_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE events SET hype_count = GREATEST(hype_count - 1, 0) WHERE id = OLD.event_id;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_event_hypes_count ON event_hypes;
CREATE TRIGGER trg_event_hypes_count
  AFTER INSERT OR DELETE ON event_hypes
  FOR EACH ROW EXECUTE FUNCTION bump_event_hype_count();

UPDATE events e
   SET hype_count = (SELECT count(*) FROM event_hypes h WHERE h.event_id = e.id);

-- min_price / max_price: price sort keys, kept current when tiers change.
CREATE OR REPLACE FUNCTION refresh_event_price_range(p_event uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE events
     SET min_price = COALESCE((SELECT min(price) FROM ticket_tiers WHERE event_id = p_event), 0),
         max_price = COALESCE((SELECT max(price) FROM ticket_tiers WHERE event_id = p_event), 0)
   WHERE id = p_event;
$$;

CREATE OR REPLACE FUNCTION trg_tier_price_range() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.event_id IS NOT NULL THEN
    PERFORM refresh_event_price_range(NEW.event_id);
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.event_id IS DISTINCT FROM NEW.event_id) THEN
    IF OLD.event_id IS NOT NULL THEN
      PERFORM refresh_event_price_range(OLD.event_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_ticket_tiers_price_range ON ticket_tiers;
CREATE TRIGGER trg_ticket_tiers_price_range
  AFTER INSERT OR UPDATE OF price, event_id OR DELETE ON ticket_tiers
  FOR EACH ROW EXECUTE FUNCTION trg_tier_price_range();

UPDATE events e
   SET min_price = COALESCE((SELECT min(price) FROM ticket_tiers t WHERE t.event_id = e.id), 0),
       max_price = COALESCE((SELECT max(price) FROM ticket_tiers t WHERE t.event_id = e.id), 0);

-- ----------------------------------------------------------------------------
-- 2. events indexes
-- ----------------------------------------------------------------------------
-- The four public feed orderings. Partial on exactly the predicate the API
-- uses, so each index holds only discoverable events and stays small as
-- history accumulates. The (key, id) pair is what makes keyset pagination
-- a plain index range scan.
CREATE INDEX IF NOT EXISTS idx_events_feed_date
  ON events (starts_at, id)
  WHERE visibility = 'public' AND status IN ('live','early_access','on_sale','sold_out','ongoing');

CREATE INDEX IF NOT EXISTS idx_events_feed_hype
  ON events (hype_count DESC, id DESC)
  WHERE visibility = 'public' AND status IN ('live','early_access','on_sale','sold_out','ongoing');

CREATE INDEX IF NOT EXISTS idx_events_feed_price_asc
  ON events (min_price, id)
  WHERE visibility = 'public' AND status IN ('live','early_access','on_sale','sold_out','ongoing');

CREATE INDEX IF NOT EXISTS idx_events_feed_price_desc
  ON events (max_price DESC, id DESC)
  WHERE visibility = 'public' AND status IN ('live','early_access','on_sale','sold_out','ongoing');

CREATE INDEX IF NOT EXISTS idx_events_category_start ON events (category, starts_at);
CREATE INDEX IF NOT EXISTS idx_events_college_start  ON events (college_id, starts_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_org_start      ON events (org_group_id, starts_at DESC);

-- Expiry job: "everything that is over and not yet marked", and
-- "everything expired long enough ago to delete".
CREATE INDEX IF NOT EXISTS idx_events_to_expire ON events (effective_end) WHERE status <> 'expired';
CREATE INDEX IF NOT EXISTS idx_events_to_purge  ON events (expired_at)    WHERE status = 'expired';

-- Search: ILIKE '%term%' on title and venue. The operator class lives in
-- whichever schema pg_trgm was installed into (`extensions` on current
-- Supabase projects, `public` on older ones), so look it up.
DO $$
DECLARE trgm_schema text;
BEGIN
  SELECT n.nspname INTO trgm_schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pg_trgm';
  EXECUTE format('CREATE INDEX IF NOT EXISTS idx_events_title_trgm ON events USING gin (title %I.gin_trgm_ops)', trgm_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS idx_events_venue_trgm ON events USING gin (venue %I.gin_trgm_ops)', trgm_schema);
END $$;

-- ----------------------------------------------------------------------------
-- 3. Indexes on the tables every list joins against
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_ticket_tiers_event        ON ticket_tiers (event_id);
CREATE INDEX IF NOT EXISTS idx_tickets_event_status      ON tickets (event_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_owner_created     ON tickets (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_tier_status       ON tickets (ticket_tier_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_order             ON tickets (order_id);
-- verify_code is the scan lookup key: unique, and prefix-searchable (the
-- gate lets staff type the first 8 characters).
CREATE UNIQUE INDEX IF NOT EXISTS uq_tickets_verify_code ON tickets (verify_code) WHERE verify_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_verify_prefix     ON tickets (verify_code text_pattern_ops);

CREATE INDEX IF NOT EXISTS idx_orders_buyer_created ON orders (buyer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_event_status  ON orders (event_id, status);

-- event_hypes (PK event_id, user_id) and event_reviews (UNIQUE event_id,
-- user_id) already lead with event_id, so only the user-side lookups need
-- an index. org_member_roles gets its (org, user) index from 0010's unique
-- constraint.
CREATE INDEX IF NOT EXISTS idx_event_hypes_user     ON event_hypes (user_id);
CREATE INDEX IF NOT EXISTS idx_event_wishlist_user  ON event_wishlist (user_id);
CREATE INDEX IF NOT EXISTS idx_event_wishlist_event ON event_wishlist (event_id);
CREATE INDEX IF NOT EXISTS idx_org_follows_user     ON org_follows (user_id);
CREATE INDEX IF NOT EXISTS idx_org_follows_org      ON org_follows (org_group_id);
CREATE INDEX IF NOT EXISTS idx_org_member_roles_user ON org_member_roles (user_id);
CREATE INDEX IF NOT EXISTS idx_org_payouts_org       ON org_payouts (org_group_id, created_at DESC);

-- Tables that exist in production but are not in these migrations (their
-- DDL predates the migration folder). Guarded so a missing table cannot
-- abort the whole file.
DO $$
BEGIN
  IF to_regclass('public.event_media') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_event_media_event
      ON event_media (event_id, status, placement, sort_order);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Aggregate functions
-- ----------------------------------------------------------------------------
-- One round trip each, returning one row per group instead of every row.

CREATE OR REPLACE FUNCTION event_review_stats(p_event_ids uuid[])
RETURNS TABLE (event_id uuid, review_count bigint, avg_rating numeric)
LANGUAGE sql STABLE AS $$
  SELECT r.event_id, count(*), round(avg(r.rating)::numeric, 1)
    FROM event_reviews r
   WHERE r.event_id = ANY (p_event_ids)
   GROUP BY r.event_id;
$$;

CREATE OR REPLACE FUNCTION tier_sold_counts(p_event_ids uuid[])
RETURNS TABLE (ticket_tier_id uuid, sold bigint)
LANGUAGE sql STABLE AS $$
  SELECT t.ticket_tier_id, count(*)
    FROM tickets t
   WHERE t.event_id = ANY (p_event_ids)
     AND t.status IN ('issued','scanned','used','theft_reported')
   GROUP BY t.ticket_tier_id;
$$;

-- Tickets sold and money taken per event, for the organizer dashboard.
-- price_paid is what the buyer was actually charged, so it already reflects
-- coupons and bulk discounts that tier.price does not.
CREATE OR REPLACE FUNCTION event_sales_totals(p_event_ids uuid[])
RETURNS TABLE (event_id uuid, tickets_sold bigint, revenue numeric)
LANGUAGE sql STABLE AS $$
  SELECT t.event_id, count(*), COALESCE(sum(t.price_paid), 0)
    FROM tickets t
   WHERE t.event_id = ANY (p_event_ids)
     AND t.status IN ('issued','scanned','used','expired','theft_reported')
   GROUP BY t.event_id;
$$;

-- These run with the service role only. Without the REVOKE, PostgREST would
-- expose them to anyone holding the public anon key.
REVOKE ALL ON FUNCTION event_review_stats(uuid[])    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION tier_sold_counts(uuid[])      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION event_sales_totals(uuid[])    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION refresh_event_price_range(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION event_review_stats(uuid[])    TO service_role;
GRANT EXECUTE ON FUNCTION tier_sold_counts(uuid[])      TO service_role;
GRANT EXECUTE ON FUNCTION event_sales_totals(uuid[])    TO service_role;
GRANT EXECUTE ON FUNCTION refresh_event_price_range(uuid) TO service_role;

-- Make PostgREST see the new columns and functions at once instead of on its
-- next schema-cache refresh (until then the API would get PGRST202/204).
NOTIFY pgrst, 'reload schema';
