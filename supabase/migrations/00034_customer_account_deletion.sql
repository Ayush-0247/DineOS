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
