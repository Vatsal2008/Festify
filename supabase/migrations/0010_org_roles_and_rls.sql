-- 0010: organizer roles (Owner / Manager / Staff / Security) and RLS
-- defence in depth.
--
-- Roles. The API maps stored values onto the new names
-- (leader -> owner, ticket_checker -> security) and still WRITES the
-- legacy names for those two, so existing rows need no data change and
-- the API works whether or not this has run. The only thing that needs
-- this migration is granting the new Staff role.
--
-- RLS. The API connects with the service-role key, which bypasses RLS,
-- so none of this changes what the API can do; FastAPI is the primary
-- gate. These policies govern direct anon/authenticated access only.
-- Festify does not use Supabase Auth, so auth.uid() is NULL for every
-- such client today and the capability policies below deny by default.
-- They are written against auth.uid() so they stay correct if the
-- frontend is ever given Supabase-issued tokens whose sub is users.id.
--
-- Idempotent: safe to run more than once.
--
-- ROLLBACK
--   ALTER TABLE public.org_member_roles DROP CONSTRAINT IF EXISTS org_member_roles_role_check;
--   ALTER TABLE public.org_member_roles ADD CONSTRAINT org_member_roles_role_check
--     CHECK (role IN ('leader','manager','ticket_checker'));   -- fails if any 'staff' rows exist
--   DROP POLICY IF EXISTS ... (each policy created below);
--   DROP FUNCTION IF EXISTS public.festify_org_capability(uuid, text);
--   Re-create the original events policy:
--     CREATE POLICY "public read" ON public.events FOR SELECT USING (visibility = 'public');
--   RLS enabled by the loop at the end can be turned back off per table with
--     ALTER TABLE public.<table> DISABLE ROW LEVEL SECURITY;

-- ── role values ───────────────────────────────────────────────────
-- The live constraint name is not knowable from the repo (the schema has
-- drifted from 0001), so drop whichever CHECK mentions `role`.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.org_member_roles'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.org_member_roles DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.org_member_roles
  ADD CONSTRAINT org_member_roles_role_check
  CHECK (role IN ('leader', 'manager', 'ticket_checker', 'owner', 'staff', 'security'));

CREATE INDEX IF NOT EXISTS idx_org_member_roles_user ON public.org_member_roles (user_id);
CREATE INDEX IF NOT EXISTS idx_org_member_roles_org_user ON public.org_member_roles (org_group_id, user_id);

-- ── capability lookup, mirroring app/authz.py ROLE_CAPABILITIES ───
CREATE OR REPLACE FUNCTION public.festify_org_capability(org uuid, cap text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.org_member_roles m
    WHERE m.org_group_id = org
      AND m.user_id = auth.uid()
      AND (
        CASE
          WHEN m.role IN ('leader', 'owner') THEN true
          WHEN m.role = 'manager' THEN cap IN ('events.edit', 'sales.view', 'attendees.view', 'checkin.assist', 'scanner.use')
          WHEN m.role = 'staff' THEN cap IN ('attendees.view', 'checkin.assist', 'scanner.use')
          WHEN m.role IN ('ticket_checker', 'security') THEN cap = 'scanner.use'
          ELSE false
        END
      )
  );
$$;

REVOKE ALL ON FUNCTION public.festify_org_capability(uuid, text) FROM public;
GRANT EXECUTE ON FUNCTION public.festify_org_capability(uuid, text) TO authenticated;

-- ── policies ──────────────────────────────────────────────────────
-- Read-only, capability-scoped. No INSERT/UPDATE/DELETE policies are
-- created for anon or authenticated anywhere: every write goes through
-- the API.

DROP POLICY IF EXISTS "members read own org roles" ON public.org_member_roles;
CREATE POLICY "members read own org roles" ON public.org_member_roles
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.festify_org_capability(org_group_id, 'roles.manage'));

DROP POLICY IF EXISTS "holders and staff read tickets" ON public.tickets;
CREATE POLICY "holders and staff read tickets" ON public.tickets
  FOR SELECT TO authenticated
  USING (
    owner_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = tickets.event_id
        AND public.festify_org_capability(e.org_group_id, 'attendees.view')
    )
  );

DROP POLICY IF EXISTS "scanners read scans" ON public.ticket_scans;
CREATE POLICY "scanners read scans" ON public.ticket_scans
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.tickets t JOIN public.events e ON e.id = t.event_id
      WHERE t.id = ticket_scans.ticket_id
        AND public.festify_org_capability(e.org_group_id, 'scanner.use')
    )
  );

-- org_payouts was created in 0005 without RLS, so anyone holding the
-- anon key could read every organizer's ledger through PostgREST.
ALTER TABLE public.org_payouts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "owners read payouts" ON public.org_payouts;
CREATE POLICY "owners read payouts" ON public.org_payouts
  FOR SELECT TO authenticated
  USING (public.festify_org_capability(org_group_id, 'payouts.view'));

-- Public event reads: published only. The 0003 policy exposed drafts.
DROP POLICY IF EXISTS "public read" ON public.events;
CREATE POLICY "public read" ON public.events
  FOR SELECT
  USING (visibility = 'public' AND status NOT IN ('draft', 'pending', 'cancelled'));

-- ── RLS on every remaining public table ───────────────────────────
-- Tables created outside the migrations (event_media, notifications,
-- ticket groups, ...) may have RLS off. With no policies, enabling it
-- closes direct anon/authenticated access and leaves the service role
-- (the API) untouched.
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND NOT rowsecurity
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
