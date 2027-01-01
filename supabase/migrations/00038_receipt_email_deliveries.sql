-- Customer receipt email delivery tracking (opt-in send & resend via server-side SMTP).
-- Rollout: purely additive, no backfill. Does not alter orders, payments, or refunds.
-- Privacy: intentionally stores NO recipient email, NO receipt contents, and NO raw
-- provider error messages. Only safe status/failure codes and idempotency keys are stored.

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_restaurant_id_id
  ON public.orders (restaurant_id, id);

CREATE TABLE IF NOT EXISTS public.receipt_email_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL,
  order_id UUID NOT NULL,
  receipt_id UUID NOT NULL REFERENCES public.receipts(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
  failure_code TEXT CHECK (
    failure_code IS NULL OR failure_code IN (
      'SMTP_NOT_CONFIGURED',
      'SMTP_AUTH_FAILED',
      'SMTP_CONNECTION_FAILED',
      'SMTP_TIMEOUT',
      'SMTP_REJECTED',
      'SMTP_SEND_FAILED',
      'PDF_GENERATION_FAILED'
    )
  ),
  idempotency_key TEXT NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  provider_message_id TEXT CHECK (provider_message_id IS NULL OR char_length(provider_message_id) <= 120),
  is_resend BOOLEAN NOT NULL DEFAULT FALSE,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (restaurant_id, order_id, idempotency_key),
  FOREIGN KEY (restaurant_id, order_id) REFERENCES public.orders (restaurant_id, id) ON DELETE CASCADE
);

-- Prevent concurrent duplicate sends for the same order inside a restaurant.
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipt_email_deliveries_pending
  ON public.receipt_email_deliveries (restaurant_id, order_id)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_receipt_email_deliveries_lookup
  ON public.receipt_email_deliveries (restaurant_id, order_id, created_at DESC);

ALTER TABLE public.receipt_email_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.receipt_email_deliveries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.receipt_email_deliveries TO service_role;
