-- Close two gaps in row-level security.
--
-- 0003 enabled RLS on the tables that existed then. Anything created after it
-- (org_payouts in 0005, and tables production gained outside this folder) was
-- left with RLS OFF, which on Supabase means the public anon key can read and
-- write it through PostgREST. org_payouts is the payout ledger.
--
-- FastAPI always connects with the service_role key, which bypasses RLS, so
-- turning RLS on changes nothing the API does. It only closes the anon and
-- authenticated paths. (Festify signs users in with its own JWT, so no
-- per-user policy could ever match; deny-by-default is the right posture.)
--
-- Independent of 0009-0012: safe to run at any point, and safe to re-run.

DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    RAISE NOTICE 'enabled row level security on public.%', t.relname;
  END LOOP;
END $$;

-- 0003 deliberately exposes a few tables for public reading. Two of those
-- policies were looser than the API's own rule for what is public: events
-- allowed `visibility = 'public'` alone, so a DRAFT or unapproved event
-- (visibility defaults to public) was readable by anyone with the anon key,
-- and ticket_tiers allowed everything, exposing the tiers and prices of
-- unpublished events. They now match what GET /events serves: public AND in
-- a live-ish state.
DROP POLICY IF EXISTS "public read" ON public.events;
CREATE POLICY "public read" ON public.events FOR SELECT
  USING (
    visibility = 'public'
    AND status IN ('live', 'early_access', 'on_sale', 'sold_out', 'ongoing', 'completed', 'postponed', 'cancelled')
  );

DROP POLICY IF EXISTS "public read" ON public.ticket_tiers;
CREATE POLICY "public read" ON public.ticket_tiers FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
       WHERE e.id = ticket_tiers.event_id
         AND e.visibility = 'public'
         AND e.status IN ('live', 'early_access', 'on_sale', 'sold_out', 'ongoing', 'completed', 'postponed', 'cancelled')
    )
  );

NOTIFY pgrst, 'reload schema';
