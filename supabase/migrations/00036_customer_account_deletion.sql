-- Customer account deletion requests & anonymisation lifecycle

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- FAILED is the terminal state once worker attempts are exhausted; it is
  -- not active, so it does not block a fresh request (see the partial
  -- unique index below) and an operator can requeue it after fixing the
  -- underlying cause.
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CANCELLED', 'PROCESSING', 'COMPLETED', 'FAILED')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  grace_period_ends_at TIMESTAMPTZ NOT NULL,
  reauthenticated_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  -- Processing lease: set atomically by the worker that claims the
  -- request, cleared when the attempt finishes. While it is in the
  -- future no other worker may claim the PROCESSING request; once it
  -- expires the request is eligible for retry (e.g. the claiming worker
  -- died mid-attempt). NULL means no active claim.
  processing_lease_expires_at TIMESTAMPTZ,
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

-- Cancellation is only possible while the grace period is still running:
-- at or after grace_period_ends_at the request is due for processing and
-- must not be cancellable. The service enforces the same deadline
-- atomically in its update; this policy covers direct authenticated access.
DROP POLICY IF EXISTS "Users can cancel their own pending deletion request" ON public.account_deletion_requests;
CREATE POLICY "Users can cancel their own pending deletion request"
  ON public.account_deletion_requests
  FOR UPDATE
  TO authenticated
  USING (user_id = auth.uid() AND status = 'PENDING' AND grace_period_ends_at > NOW())
  WITH CHECK (user_id = auth.uid() AND status = 'CANCELLED' AND grace_period_ends_at > NOW());

-- Revoke every Auth session for a user being deleted. The worker cannot use
-- auth.admin.signOut(): that requires the user's own JWT, which a cron
-- worker does not have, and banning a user does not revoke existing
-- sessions. Deleting the auth.sessions rows revokes the sessions and their
-- refresh tokens (which cascade from sessions), so no existing session can
-- be refreshed into a new access token. An already-issued access JWT cannot
-- be revoked and remains valid until it expires. Service-role only: this
-- must never be callable by anon/authenticated clients for arbitrary users.
CREATE OR REPLACE FUNCTION public.rpc_revoke_user_auth_sessions(p_user_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_revoked INTEGER;
BEGIN
  DELETE FROM auth.sessions WHERE user_id = p_user_id;
  GET DIAGNOSTICS v_revoked = ROW_COUNT;
  RETURN v_revoked;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_revoke_user_auth_sessions(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_revoke_user_auth_sessions(UUID) TO service_role;
