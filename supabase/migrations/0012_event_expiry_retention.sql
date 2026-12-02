-- Event expiry and retention.
--
-- Lifecycle: an event past its end time becomes `expired` (its tickets too)
-- and vanishes from every public surface at once. Thirty days later (the
-- window is configurable in the API) the event and everything hanging off
-- it is deleted for good, after an aggregate row is written to
-- event_history so the organizer's history and refund reconciliation
-- survive the deletion.
--
-- This file provides the three DB pieces; the schedule and the storage /
-- cache cleanup live in the API (app/services/expiry.py).

-- ----------------------------------------------------------------------------
-- 1. tickets: allow the states the code already writes, plus 'expired'
-- ----------------------------------------------------------------------------
-- 0001 allowed only issued | scanned | expired, yet the theft flow writes
-- revoked and theft_reported and the wallet reads used and cancelled. The
-- widened list matches what the application actually does.
-- Drop every CHECK that mentions `status`, whatever production named it.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.tickets'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) ~ '\mstatus\M'
  LOOP
    EXECUTE format('ALTER TABLE public.tickets DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE tickets ADD CONSTRAINT tickets_status_check CHECK (status IN (
  'issued', 'scanned', 'used', 'expired', 'cancelled', 'revoked', 'theft_reported'
));

-- ----------------------------------------------------------------------------
-- 2. event_history: what outlives the event
-- ----------------------------------------------------------------------------
-- Deliberately has NO foreign key to events: it must survive the delete.
CREATE TABLE IF NOT EXISTS event_history (
  event_id           uuid PRIMARY KEY,
  org_group_id       uuid REFERENCES org_groups(id) ON DELETE SET NULL,
  college_id         uuid REFERENCES colleges(id)   ON DELETE SET NULL,
  title              text NOT NULL,
  category           text,
  venue              text,
  starts_at          timestamptz,
  ends_at            timestamptz,
  tickets_sold       integer NOT NULL DEFAULT 0,
  tickets_checked_in integer NOT NULL DEFAULT 0,
  orders_paid        integer NOT NULL DEFAULT 0,
  gross_revenue      numeric NOT NULL DEFAULT 0,   -- paid orders
  refunded_amount    numeric NOT NULL DEFAULT 0,   -- refunded orders
  platform_fees      numeric NOT NULL DEFAULT 0,   -- from org_payouts
  net_payout         numeric NOT NULL DEFAULT 0,   -- from org_payouts
  hype_count         integer NOT NULL DEFAULT 0,
  review_count       integer NOT NULL DEFAULT 0,
  avg_rating         numeric,
  expired_at         timestamptz,
  archived_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_event_history_org ON event_history (org_group_id, starts_at DESC);

ALTER TABLE event_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON event_history FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. archive_event_history(): one transactional aggregate, upserted
-- ----------------------------------------------------------------------------
-- Idempotent: run at expiry and again just before deletion, so a refund
-- processed in between is captured.
CREATE OR REPLACE FUNCTION archive_event_history(p_event_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO event_history (
    event_id, org_group_id, college_id, title, category, venue, starts_at, ends_at,
    tickets_sold, tickets_checked_in, orders_paid, gross_revenue, refunded_amount,
    platform_fees, net_payout, hype_count, review_count, avg_rating, expired_at
  )
  SELECT
    e.id, e.org_group_id, e.college_id, e.title, e.category, e.venue, e.starts_at, e.ends_at,
    (SELECT count(*) FROM tickets t
       WHERE t.event_id = e.id
         AND t.status IN ('issued','scanned','used','expired','theft_reported')),
    (SELECT count(DISTINCT s.ticket_id) FROM ticket_scans s WHERE s.event_id = e.id),
    (SELECT count(*) FROM orders o WHERE o.event_id = e.id AND o.status = 'paid'),
    COALESCE((SELECT sum(o.total_amount) FROM orders o WHERE o.event_id = e.id AND o.status = 'paid'), 0),
    COALESCE((SELECT sum(o.total_amount) FROM orders o WHERE o.event_id = e.id AND o.status = 'refunded'), 0),
    COALESCE((SELECT sum(p.platform_fee) FROM org_payouts p JOIN orders o ON o.id = p.order_id WHERE o.event_id = e.id), 0),
    COALESCE((SELECT sum(p.net_amount)   FROM org_payouts p JOIN orders o ON o.id = p.order_id WHERE o.event_id = e.id), 0),
    e.hype_count,
    (SELECT count(*) FROM event_reviews r WHERE r.event_id = e.id),
    (SELECT round(avg(r.rating)::numeric, 1) FROM event_reviews r WHERE r.event_id = e.id),
    e.expired_at
  FROM events e
  WHERE e.id = p_event_id
  ON CONFLICT (event_id) DO UPDATE SET
    org_group_id       = EXCLUDED.org_group_id,
    college_id         = EXCLUDED.college_id,
    title              = EXCLUDED.title,
    category           = EXCLUDED.category,
    venue              = EXCLUDED.venue,
    starts_at          = EXCLUDED.starts_at,
    ends_at            = EXCLUDED.ends_at,
    tickets_sold       = EXCLUDED.tickets_sold,
    tickets_checked_in = EXCLUDED.tickets_checked_in,
    orders_paid        = EXCLUDED.orders_paid,
    gross_revenue      = EXCLUDED.gross_revenue,
    refunded_amount    = EXCLUDED.refunded_amount,
    platform_fees      = EXCLUDED.platform_fees,
    net_payout         = EXCLUDED.net_payout,
    hype_count         = EXCLUDED.hype_count,
    review_count       = EXCLUDED.review_count,
    avg_rating         = EXCLUDED.avg_rating,
    expired_at         = EXCLUDED.expired_at,
    archived_at        = now();
$$;

-- ----------------------------------------------------------------------------
-- 4. expire_finished_events(): the hourly flip, in one statement
-- ----------------------------------------------------------------------------
-- Marks every event that RAN and is now over as expired, and expires its
-- unscanned tickets. Returns the ids so the API can invalidate caches.
-- Scanned/used tickets keep their status: they are history, not "expired".
--
-- Only events that actually ran are eligible. A cancelled or postponed event
-- whose date has passed is NOT "finished": its buyers still need their order
-- rows (there is no refund tooling in the app, and Razorpay holds the money),
-- and the purge would otherwise delete them 30 days later. Drafts and events
-- still pending approval never ran either, and 'expired' would overwrite the
-- only record of what they were. All of those are left exactly as they are:
-- they already stay off every public surface because the feed filters on
-- status, not only on time.
CREATE OR REPLACE FUNCTION expire_finished_events(p_now timestamptz DEFAULT now())
RETURNS TABLE (event_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN QUERY
  WITH done AS (
    UPDATE events e
       SET status = 'expired', expired_at = p_now
     WHERE e.status IN ('live', 'early_access', 'on_sale', 'sold_out', 'ongoing', 'completed')
       AND e.effective_end IS NOT NULL
       AND e.effective_end < p_now
    RETURNING e.id
  ), tix AS (
    UPDATE tickets t
       SET status = 'expired'
      FROM done
     WHERE t.event_id = done.id
       AND t.status IN ('issued', 'theft_reported')
    RETURNING t.id
  )
  SELECT done.id FROM done;
END;
$$;

REVOKE ALL ON FUNCTION archive_event_history(uuid)      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION expire_finished_events(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION archive_event_history(uuid)      TO service_role;
GRANT EXECUTE ON FUNCTION expire_finished_events(timestamptz) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Make deleting an event actually delete its dependents
-- ----------------------------------------------------------------------------
-- Every foreign key into events / tickets / orders / ticket_tiers was
-- created with the default NO ACTION, so DELETE FROM events would fail the
-- moment a single ticket, hype or poll existed. Rewrite each one to
-- ON DELETE CASCADE so the purge is one atomic statement.
--
-- Only constraints still on NO ACTION (confdeltype = 'a') are touched, so
-- ones that already say SET NULL or CASCADE keep their behaviour, and the
-- block is safe to re-run.
--
-- Three references are SET NULL instead, because deleting the referenced row
-- must not delete the referrer:
--   org_payouts.order_id             the financial ledger: rows survive the
--                                    order's deletion (totals are also kept
--                                    in event_history);
--   orders.captain_ticket_id         a pointer from an order to one of its
--                                    own tickets; CASCADE here would let
--                                    deleting a single ticket delete the
--                                    whole order and every ticket in it;
--   ticket_theft_reports.replacement_ticket_id
--                                    same shape: a report points at its
--                                    replacement ticket.
-- (On a purge all of these rows go anyway, via their own event link.)
-- A SET NULL rule on a NOT NULL column would fail, so that case falls back
-- to CASCADE rather than aborting the migration.
DO $$
DECLARE
  r record;
  action text;
BEGIN
  FOR r IN
    -- "tree" is every table that hangs off events/tickets/orders/ticket_tiers
    -- at ANY depth: a purge deletes the event, which cascades to its polls,
    -- which must cascade to their votes, and so on. Rewriting only the
    -- direct children leaves second-level foreign keys (poll votes, group
    -- members) on NO ACTION, and one such row makes the whole delete fail.
    WITH RECURSIVE tree(relid) AS (
      SELECT 'public.events'::regclass::oid
      UNION SELECT 'public.tickets'::regclass::oid
      UNION SELECT 'public.orders'::regclass::oid
      UNION SELECT 'public.ticket_tiers'::regclass::oid
      UNION
      SELECT c.conrelid FROM pg_constraint c JOIN tree t ON c.confrelid = t.relid WHERE c.contype = 'f'
    )
    SELECT c.conname,
           c.conrelid::regclass  AS child,
           (c.conrelid::regclass)::text AS child_name,
           a.attname             AS col,
           a.attnotnull          AS not_null,
           pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f'
       AND c.confdeltype = 'a'
       AND c.confrelid IN (SELECT relid FROM tree)
  LOOP
    IF (regexp_replace(r.child_name, '^public\.', ''), r.col) IN (
         ('org_payouts', 'order_id'),
         ('orders', 'captain_ticket_id'),
         ('ticket_theft_reports', 'replacement_ticket_id')
       ) AND NOT r.not_null THEN
      action := 'SET NULL';
    ELSE
      action := 'CASCADE';
    END IF;

    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.child, r.conname);
    EXECUTE format(
      'ALTER TABLE %s ADD CONSTRAINT %I %s',
      r.child, r.conname,
      regexp_replace(r.def, '(REFERENCES [^()]+\([^)]*\))', '\1 ON DELETE ' || action)
    );
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
