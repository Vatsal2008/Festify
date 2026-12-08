-- 0014_event_refund_policy.sql
-- Each event carries the refund policy its buyers bought under:
--   {"preset": "standard", "tiers": [{"hours_before": 168, "percent": 100}, ...]}
-- Cancelling at least hours_before hours ahead refunds percent; after the
-- last tier, nothing. An organizer-cancelled event always refunds in full.
-- The default is the "standard" preset (backend/app/services/refund_policy.py),
-- so existing events and any insert that names no policy get it.
-- Safe to run twice.

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS refund_policy jsonb NOT NULL DEFAULT
    '{"preset": "standard", "tiers": [{"hours_before": 168, "percent": 100}, {"hours_before": 72, "percent": 75}, {"hours_before": 24, "percent": 50}]}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'events_refund_policy_shape'
  ) THEN
    ALTER TABLE public.events
      ADD CONSTRAINT events_refund_policy_shape CHECK (
        jsonb_typeof(refund_policy) = 'object'
        AND refund_policy ? 'preset'
        AND jsonb_typeof(refund_policy -> 'tiers') = 'array'
      );
  END IF;
END
$$;

COMMENT ON COLUMN public.events.refund_policy IS
  'Refund windows buyers bought under: {preset, tiers:[{hours_before, percent}]}. Organizer cancellation always refunds 100%.';
