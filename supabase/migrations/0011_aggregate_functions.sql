-- 0011: aggregate functions for the hot read paths.
--
-- The event list counted sold seats, hypes and reviews by fetching every
-- matching row and counting in Python, so its cost grew with the number
-- of tickets ever sold. The gate loaded every ticket id for an event and
-- sent them back in one IN (...) filter, which breaks the URL length limit
-- on large events. These return counts computed in Postgres.
--
-- The API calls them through supabase.rpc() and falls back to its old
-- (slower) path if they do not exist, so deploy order does not matter.
--
-- Callable by the service role only.
--
-- ROLLBACK:
--   DROP FUNCTION IF EXISTS public.festify_event_stats(uuid[]);
--   DROP FUNCTION IF EXISTS public.festify_tier_sold(uuid[]);
--   DROP FUNCTION IF EXISTS public.festify_gate_counts(uuid);

CREATE OR REPLACE FUNCTION public.festify_event_stats(event_ids uuid[])
RETURNS TABLE (event_id uuid, hype_count bigint, review_count bigint, rating_sum bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.id,
         (SELECT count(*) FROM public.event_hypes h WHERE h.event_id = e.id),
         (SELECT count(*) FROM public.event_reviews r WHERE r.event_id = e.id),
         (SELECT coalesce(sum(r.rating), 0) FROM public.event_reviews r WHERE r.event_id = e.id)
  FROM unnest(event_ids) AS e(id);
$$;

CREATE OR REPLACE FUNCTION public.festify_tier_sold(tier_ids uuid[])
RETURNS TABLE (tier_id uuid, sold bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT t.ticket_tier_id, count(*)
  FROM public.tickets t
  WHERE t.ticket_tier_id = ANY (tier_ids)
    AND t.status IN ('issued', 'scanned')
  GROUP BY t.ticket_tier_id;
$$;

CREATE OR REPLACE FUNCTION public.festify_gate_counts(p_event uuid)
RETURNS TABLE (tickets_issued bigint, checked_in bigint)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT
    (SELECT count(*) FROM public.tickets t
      WHERE t.event_id = p_event AND t.status IN ('issued', 'scanned')),
    (SELECT count(*) FROM public.ticket_scans s
      JOIN public.tickets t ON t.id = s.ticket_id
      WHERE t.event_id = p_event);
$$;

REVOKE ALL ON FUNCTION public.festify_event_stats(uuid[]) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.festify_tier_sold(uuid[]) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.festify_gate_counts(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.festify_event_stats(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.festify_tier_sold(uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.festify_gate_counts(uuid) TO service_role;
