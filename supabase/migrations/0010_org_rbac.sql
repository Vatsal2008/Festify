-- Organizer roles: owner / manager / staff / security.
--
-- Before: org_member_roles.role was one of leader | manager | ticket_checker,
-- and the code treated "manager" and "leader" identically, so there was no
-- role that could scan but not edit events, and none that could see
-- attendees but not money.
--
-- Mapping applied here:
--   leader         -> owner      (everything, including payouts and roles)
--   manager        -> manager    (events, sales, attendees)
--   ticket_checker -> security   (scanner only)
--   (new)             staff      (attendees + check-in support)
--
-- Order of operations matters: the old CHECK is dropped first, rows are
-- rewritten, and only then is the new CHECK installed.
--
-- Deploy order: deploy the NEW API first, then run this. The new API reads
-- both the legacy and the new role names, so it works before this runs; the
-- only thing it cannot do until then is WRITE the new name 'owner' (creating
-- an organizer, adding a team member), which the old CHECK rejects. The OLD
-- API, by contrast, cannot read 'owner' at all, so running this while the old
-- API is still serving would lock every organizer out until the deploy lands.

-- Drop every CHECK that mentions `role`, whatever production named it (see
-- the note in 0009 about constraint names).
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.org_member_roles'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) ~ '\mrole\M'
  LOOP
    EXECUTE format('ALTER TABLE public.org_member_roles DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

UPDATE org_member_roles SET role = 'owner'    WHERE role = 'leader';
UPDATE org_member_roles SET role = 'security' WHERE role = 'ticket_checker';

-- A person now holds exactly one role per organization. Keep the most
-- privileged row where duplicates exist (owner > manager > staff > security).
DELETE FROM org_member_roles a
 USING org_member_roles b
 WHERE a.org_group_id = b.org_group_id
   AND a.user_id      = b.user_id
   AND a.id <> b.id
   AND (
     CASE a.role WHEN 'owner' THEN 1 WHEN 'manager' THEN 2 WHEN 'staff' THEN 3 ELSE 4 END
     >
     CASE b.role WHEN 'owner' THEN 1 WHEN 'manager' THEN 2 WHEN 'staff' THEN 3 ELSE 4 END
     OR (
       CASE a.role WHEN 'owner' THEN 1 WHEN 'manager' THEN 2 WHEN 'staff' THEN 3 ELSE 4 END
       =
       CASE b.role WHEN 'owner' THEN 1 WHEN 'manager' THEN 2 WHEN 'staff' THEN 3 ELSE 4 END
       AND a.id > b.id
     )
   );

ALTER TABLE org_member_roles
  ADD CONSTRAINT org_member_roles_role_check
  CHECK (role IN ('owner', 'manager', 'staff', 'security'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_org_member_roles_member
  ON org_member_roles (org_group_id, user_id);

-- Row-level security. Every table here already has RLS enabled (0003) with
-- no policies, which denies the anon and authenticated roles outright.
-- That is deliberate and stays: Festify signs users in with its own JWT
-- (not Supabase Auth), so auth.uid() is never set and a per-user policy
-- could never match. Authorization is enforced in the API (app/rbac.py);
-- RLS is the backstop that keeps the public anon key from reading anything.
ALTER TABLE org_member_roles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON org_member_roles FROM anon, authenticated;

NOTIFY pgrst, 'reload schema';
