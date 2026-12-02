-- Security gate scanner: sign-in-free, offline-capable check-in.
--
-- A gate device holds no account. It holds a per-event scanner token (or a
-- PIN that mints one). Tokens are stored only as hashes, are scoped to a
-- single event, expire when the event ends, and can be revoked from the
-- organizer dashboard.
--
-- Scans are verified on the device against an Ed25519 signature, queued
-- while offline, and pushed to an idempotent endpoint later. When the same
-- ticket was scanned at two gates, the earliest timestamp wins and the
-- loser is recorded in scan_conflicts for the organizer to see.

-- ----------------------------------------------------------------------------
-- gate_tokens
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gate_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id      uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  -- A PIN sign-in mints a child session; revoking the parent kills it.
  parent_id     uuid REFERENCES gate_tokens(id) ON DELETE CASCADE,
  label         text,                         -- "North gate", "VIP entrance"
  -- SHA-256 of the token. The token itself is shown once, at creation,
  -- and never stored: a database leak does not yield a usable credential.
  token_hash    text NOT NULL UNIQUE,
  -- HMAC-SHA256 keyed with a server secret, so an 8-digit PIN cannot be
  -- brute-forced offline from a leaked row.
  pin_hash      text,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  last_used_at  timestamptz,
  use_count     integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_gate_tokens_event  ON gate_tokens (event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gate_tokens_parent ON gate_tokens (parent_id) WHERE parent_id IS NOT NULL;

ALTER TABLE gate_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON gate_tokens FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- ticket_scans: which gate, how it arrived, and an idempotency key
-- ----------------------------------------------------------------------------
ALTER TABLE ticket_scans
  ADD COLUMN IF NOT EXISTS event_id        uuid REFERENCES events(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS gate_token_id   uuid REFERENCES gate_tokens(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS gate_label      text,
  ADD COLUMN IF NOT EXISTS source          text NOT NULL DEFAULT 'online',
  -- Generated on the device for every scan. Replaying a sync batch (a
  -- flaky connection retries) must not double-count, so the server
  -- dedupes on this.
  ADD COLUMN IF NOT EXISTS client_scan_id  text;

ALTER TABLE ticket_scans DROP CONSTRAINT IF EXISTS ticket_scans_source_check;
ALTER TABLE ticket_scans ADD CONSTRAINT ticket_scans_source_check
  CHECK (source IN ('online', 'offline_sync', 'manual', 'staff_app'));

UPDATE ticket_scans s
   SET event_id = t.event_id
  FROM tickets t
 WHERE s.ticket_id = t.id AND s.event_id IS NULL;

-- Between this migration and the API deploy the OLD API is still inserting
-- scans without an event_id. Without this trigger those rows would keep a
-- NULL event_id forever and silently vanish from every per-event count.
CREATE OR REPLACE FUNCTION fill_scan_event_id() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.event_id IS NULL AND NEW.ticket_id IS NOT NULL THEN
    SELECT t.event_id INTO NEW.event_id FROM tickets t WHERE t.id = NEW.ticket_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ticket_scans_event_id ON ticket_scans;
CREATE TRIGGER trg_ticket_scans_event_id
  BEFORE INSERT ON ticket_scans
  FOR EACH ROW EXECUTE FUNCTION fill_scan_event_id();

-- Check-ins per gate as an aggregate. The dashboard used to download every
-- scan row to count them, and PostgREST silently caps a response at its
-- "Max rows" setting (1,000 by default on Supabase), so past 1,000 scans the
-- live counters stopped moving.
CREATE OR REPLACE FUNCTION event_checkin_by_gate(p_event_id uuid)
RETURNS TABLE (gate_label text, scans bigint, last_scan_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT s.gate_label, count(*), max(s.scanned_at)
    FROM ticket_scans s
   WHERE s.event_id = p_event_id
   GROUP BY s.gate_label;
$$;

REVOKE ALL ON FUNCTION event_checkin_by_gate(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION event_checkin_by_gate(uuid) TO service_role;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ticket_scans_client
  ON ticket_scans (client_scan_id) WHERE client_scan_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ticket_scans_event ON ticket_scans (event_id, scanned_at);

-- ----------------------------------------------------------------------------
-- scan_conflicts: the duplicate / fraud alert list
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scan_conflicts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  ticket_id       uuid REFERENCES tickets(id) ON DELETE CASCADE,
  day_number      integer NOT NULL DEFAULT 1,
  kind            text NOT NULL
                  CHECK (kind IN ('duplicate', 'forged', 'blocked', 'wrong_event', 'invalid')),
  detail          text,
  -- The scan that was kept (the earliest). NULL for kinds with no winner.
  kept_scan_id    uuid REFERENCES ticket_scans(id) ON DELETE SET NULL,
  client_scan_id  text,
  scanned_at      timestamptz NOT NULL,
  gate_token_id   uuid REFERENCES gate_tokens(id) ON DELETE SET NULL,
  gate_label      text,
  device_id       text,
  acknowledged_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_scan_conflicts_client
  ON scan_conflicts (client_scan_id) WHERE client_scan_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_scan_conflicts_event ON scan_conflicts (event_id, created_at DESC);

ALTER TABLE scan_conflicts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON scan_conflicts FROM anon, authenticated;

NOTIFY pgrst, 'reload schema';
