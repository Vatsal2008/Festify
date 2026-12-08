-- 0015: buyer ticket cancellations and their Razorpay refunds.
--
-- One row per cancelled ticket, written before Razorpay is asked, so the
-- UNIQUE ticket_id is what stops a double-click or a retry from refunding
-- the same ticket twice. amount is what goes back (tickets.price_paid x
-- percent, the event's refund policy at the moment of cancelling); the
-- Razorpay fee is never refunded (docs/fullsystem.md §7).
--
-- status: not_due    nothing to refund (free ticket, or a 0% window)
--         pending    asked Razorpay; waiting for refund.processed
--         processed  Razorpay says the money is on its way back
--         failed     Razorpay refused or failed it; needs a person
--
-- ticket_id is SET NULL when the retention purge deletes the event's
-- tickets; order_id, event_id and the amount stay as the money record
-- (orders and events are kept by the purge).
--
-- Service role only: RLS on, no policies.
--
-- Idempotent. ROLLBACK (refund history is lost; Razorpay keeps its own):
--   DROP TABLE IF EXISTS public.refunds;

CREATE TABLE IF NOT EXISTS public.refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid UNIQUE REFERENCES public.tickets(id) ON DELETE SET NULL,
  order_id uuid REFERENCES public.orders(id),
  event_id uuid REFERENCES public.events(id),
  user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  percent int NOT NULL CHECK (percent BETWEEN 0 AND 100),
  amount numeric NOT NULL CHECK (amount >= 0),
  status text NOT NULL CHECK (status IN ('not_due', 'pending', 'processed', 'failed')),
  razorpay_payment_id text,
  razorpay_refund_id text UNIQUE,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_refunds_event ON public.refunds (event_id);
CREATE INDEX IF NOT EXISTS idx_refunds_order ON public.refunds (order_id);

ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.refunds IS
  'Buyer ticket cancellations: what the refund policy gave back and the Razorpay refund for it.';
