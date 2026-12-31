-- Customer account deletion requests & anonymisation lifecycle

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CANCELLED', 'PROCESSING', 'COMPLETED')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  grace_period_ends_at TIMESTAMPTZ NOT NULL,
  reauthenticated_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  retention_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_user_status
  ON public.account_deletion_requests(user_id, status);

CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_due
  ON public.account_deletion_requests(status, grace_period_ends_at)
  WHERE status IN ('PENDING', 'PROCESSING');

-- Only one active (PENDING or PROCESSING) deletion request per user at a time
CREATE UNIQUE INDEX IF NOT EXISTS uq_account_deletion_active_user
  ON public.account_deletion_requests(user_id)
  WHERE status IN ('PENDING', 'PROCESSING');

-- Exactly one completion audit event per deletion request. The worker
-- inserts the event before marking the request COMPLETED, so a failure
-- after the insert retries the request; this partial unique index makes
-- that retry hit a unique violation (23505), which the worker treats as
-- "already recorded" instead of writing a duplicate event.
CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_audit_logs_account_deletion_completed
  ON public.staff_audit_logs(entity_id)
  WHERE action = 'customer.account_deletion_completed'
    AND entity_type = 'account_deletion_request';

ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own deletion requests" ON public.account_deletion_requests;
CREATE POLICY "Users can view their own deletion requests"
  ON public.account_deletion_requests
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Users can insert their own pending deletion request" ON public.account_deletion_requests;
CREATE POLICY "Users can insert their own pending deletion request"
  ON public.account_deletion_requests
  FOR INSERT
  TO authenticated
  WITH CHECK (user_id = auth.uid() AND status = 'PENDING');

DROP POLICY IF EXISTS "Users can cancel their own pending deletion request" ON public.account_deletion_requests;
CREATE POLICY "Users can cancel their own pending deletion request"
  ON public.account_deletion_requests
  FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid() AND status = 'PENDING')
  WITH CHECK (user_id = auth.uid() AND status = 'CANCELLED');
