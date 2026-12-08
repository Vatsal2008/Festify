-- 0013: offline gate scanner -- gate tokens and the scan sync log.
--
-- gate_tokens: per-event scanner credentials. Only a SHA-256 of the token
--   is stored; the token itself is shown once, in a URL fragment.
-- gate_scan_log: every scan a device reports, keyed by the device's own
--   client_scan_id so a re-sent batch is a no-op (UNIQUE). Its outcome
--   (admitted / duplicate / invalid / blocked) feeds the alert list.
-- ticket_scans keeps one admission per ticket per day (its existing
--   UNIQUE (ticket_id, day_number)); it gains client_scan_id and gate_id
--   so the admitted row names the device scan that won.
--
-- Service role only: RLS on, no policies.
--
-- Idempotent. ROLLBACK (scan history in gate_scan_log is lost):
--   DROP TABLE IF EXISTS public.gate_scan_log;
--   DROP TABLE IF EXISTS public.gate_tokens;
--   ALTER TABLE public.ticket_scans DROP COLUMN IF EXISTS client_scan_id,
--     DROP COLUMN IF EXISTS gate_id;

CREATE TABLE IF NOT EXISTS public.gate_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  label text,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_gate_tokens_event ON public.gate_tokens (event_id);

CREATE TABLE IF NOT EXISTS public.gate_scan_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  client_scan_id uuid NOT NULL UNIQUE,
  ticket_id uuid REFERENCES public.tickets(id) ON DELETE SET NULL,
  day_number int,
  scanned_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  device_id text,
  gate_id text,
  gate_token_id uuid REFERENCES public.gate_tokens(id) ON DELETE SET NULL,
  user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  outcome text NOT NULL CHECK (outcome IN ('admitted', 'duplicate', 'invalid', 'blocked')),
  reason text,
  duplicate_of uuid
);
CREATE INDEX IF NOT EXISTS idx_gate_scan_log_event ON public.gate_scan_log (event_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_gate_scan_log_ticket ON public.gate_scan_log (ticket_id, day_number);

ALTER TABLE public.ticket_scans
  ADD COLUMN IF NOT EXISTS client_scan_id uuid,
  ADD COLUMN IF NOT EXISTS gate_id text;

-- Earliest-wins depends on one admission per ticket per day being a
-- database rule. 0001 declared it; make sure the live table has it.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_attribute a1 ON a1.attrelid = i.indrelid AND a1.attnum = i.indkey[0]
    JOIN pg_attribute a2 ON a2.attrelid = i.indrelid AND a2.attnum = i.indkey[1]
    WHERE i.indrelid = 'public.ticket_scans'::regclass
      AND i.indisunique
      AND i.indnatts = 2
      AND a1.attname = 'ticket_id'
      AND a2.attname = 'day_number'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM public.ticket_scans GROUP BY ticket_id, day_number HAVING count(*) > 1
    ) THEN
      -- Not created over existing duplicates: that would fail the whole
      -- migration. The API still resolves duplicates; dedupe, then re-run.
      RAISE NOTICE 'ticket_scans has duplicate (ticket_id, day_number) rows; unique index NOT created';
    ELSE
      CREATE UNIQUE INDEX IF NOT EXISTS ticket_scans_ticket_day_key ON public.ticket_scans (ticket_id, day_number);
    END IF;
  END IF;
END $$;

ALTER TABLE public.gate_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gate_scan_log ENABLE ROW LEVEL SECURITY;
