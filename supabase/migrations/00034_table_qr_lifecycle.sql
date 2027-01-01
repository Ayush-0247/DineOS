-- Table QR token lifecycle: rotation, revocation, and hardened server-side lookup (#173).
-- Rollout: additive. Apply after 00002_restroos_production_schema_and_rls.sql and
-- 00003_supabase_rpc_functions.sql (and 00015_staff_audit_logs_owner_read.sql).
-- Preserves existing plaintext qr_token for active tables (admin reprintability)
-- while clearing qr_token to NULL on revocation under a strict CHECK constraint
-- and partial unique index. Never logs raw QR tokens in audit payloads.

ALTER TABLE public.restaurant_tables
  ADD COLUMN IF NOT EXISTS qr_rotated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qr_rotated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS qr_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS qr_revoked_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL;

-- Allow qr_token to be cleared strictly when qr_revoked_at is set.
ALTER TABLE public.restaurant_tables
  ALTER COLUMN qr_token DROP NOT NULL;

-- Replace the full unique index with a partial unique index for non-null tokens (idempotent).
ALTER TABLE public.restaurant_tables
  DROP CONSTRAINT IF EXISTS uq_restaurant_tables_qr_token;
DROP INDEX IF EXISTS public.uq_restaurant_tables_qr_token;
CREATE UNIQUE INDEX IF NOT EXISTS uq_restaurant_tables_qr_token
  ON public.restaurant_tables(qr_token)
  WHERE qr_token IS NOT NULL;

-- Enforce valid QR token states and reject blank/whitespace-only active tokens.
ALTER TABLE public.restaurant_tables
  DROP CONSTRAINT IF EXISTS chk_restaurant_tables_qr_lifecycle;
ALTER TABLE public.restaurant_tables
  ADD CONSTRAINT chk_restaurant_tables_qr_lifecycle CHECK (
    (qr_revoked_at IS NULL AND qr_token IS NOT NULL AND btrim(qr_token) <> '')
    OR (qr_revoked_at IS NOT NULL AND qr_token IS NULL)
  );

-- Replace rpc_resolve_table_qr_session so lookups strictly verify slug, active
-- restaurant, active table, non-revoked QR state, and matching qr_token under
-- FOR SHARE (serializing against concurrent rotate/revoke FOR UPDATE locks).
DROP FUNCTION IF EXISTS public.rpc_resolve_table_qr_session(UUID, UUID, UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.rpc_resolve_table_qr_session(
  p_restaurant_slug TEXT,
  p_qr_token TEXT,
  p_customer_id UUID,
  p_guest_session_id TEXT,
  p_display_name TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_restaurant_id UUID;
  v_table_id UUID;
  v_session public.table_sessions%ROWTYPE;
  v_participant public.table_session_participants%ROWTYPE;
BEGIN
  IF p_restaurant_slug IS NULL OR btrim(p_restaurant_slug) = ''
     OR p_qr_token IS NULL OR btrim(p_qr_token) = '' THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Invalid or inactive table QR code.' USING ERRCODE = 'P0001';
  END IF;

  SELECT r.id, t.id
    INTO v_restaurant_id, v_table_id
  FROM public.restaurants r
  JOIN public.restaurant_tables t
    ON t.restaurant_id = r.id
  WHERE r.slug = p_restaurant_slug
    AND r.is_active = TRUE
    AND t.is_active = TRUE
    AND t.qr_revoked_at IS NULL
    AND t.qr_token = p_qr_token
  FOR SHARE OF t;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Invalid or inactive table QR code.' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.table_sessions (restaurant_id, table_id, status)
  VALUES (v_restaurant_id, v_table_id, 'ACTIVE')
  ON CONFLICT DO NOTHING;

  SELECT * INTO v_session
  FROM public.table_sessions
  WHERE table_id = v_table_id
    AND restaurant_id = v_restaurant_id
    AND status = 'ACTIVE'
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:500:Unable to initialize dining session for this table.' USING ERRCODE = 'P0001';
  END IF;

  IF p_customer_id IS NOT NULL THEN
    SELECT * INTO v_participant
    FROM public.table_session_participants
    WHERE table_session_id = v_session.id AND customer_id = p_customer_id
    LIMIT 1;
  ELSIF p_guest_session_id IS NOT NULL THEN
    SELECT * INTO v_participant
    FROM public.table_session_participants
    WHERE table_session_id = v_session.id AND guest_session_id = p_guest_session_id
    LIMIT 1;
  END IF;

  IF NOT FOUND THEN
    INSERT INTO public.table_session_participants (
      restaurant_id, table_session_id, customer_id, guest_session_id, display_name
    ) VALUES (
      v_restaurant_id,
      v_session.id,
      p_customer_id,
      p_guest_session_id,
      COALESCE(NULLIF(p_display_name, ''), 'Diner')
    )
    RETURNING * INTO v_participant;
  END IF;

  RETURN jsonb_build_object(
    'session', to_jsonb(v_session),
    'participant', to_jsonb(v_participant)
  );
END;
$$;

-- Atomically rotate (or re-issue after revoke) a table's QR token and record audit history.
CREATE OR REPLACE FUNCTION public.rpc_rotate_table_qr_token(
  p_restaurant_id UUID,
  p_actor_user_id UUID,
  p_actor_member_id UUID,
  p_table_id UUID,
  p_new_qr_token TEXT,
  p_ip_address TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_table public.restaurant_tables%ROWTYPE;
  v_updated public.restaurant_tables%ROWTYPE;
  v_previous_state TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.restaurant_members m
    WHERE m.id = p_actor_member_id
      AND m.restaurant_id = p_restaurant_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'ACTIVE'
      AND m.role IN ('OWNER', 'MANAGER')
  ) THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Not authorized to manage table QR codes.' USING ERRCODE = 'P0001';
  END IF;

  IF p_new_qr_token IS NULL OR btrim(p_new_qr_token) = '' THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:New QR token cannot be empty.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_table
  FROM public.restaurant_tables
  WHERE id = p_table_id
    AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Table not found.' USING ERRCODE = 'P0001';
  END IF;

  v_previous_state := CASE
    WHEN v_table.qr_revoked_at IS NOT NULL THEN 'revoked'
    ELSE 'active'
  END;

  IF v_table.qr_token IS NOT NULL AND v_table.qr_token = p_new_qr_token THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:New QR token must differ from the current token.' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.restaurant_tables
  SET qr_token = p_new_qr_token,
      qr_rotated_at = NOW(),
      qr_rotated_by = p_actor_user_id,
      qr_revoked_at = NULL,
      qr_revoked_by = NULL,
      updated_at = NOW()
  WHERE id = v_table.id
    AND restaurant_id = p_restaurant_id
  RETURNING * INTO v_updated;

  INSERT INTO public.staff_audit_logs (
    restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, ip_address
  ) VALUES (
    p_restaurant_id,
    p_actor_user_id,
    p_actor_member_id,
    'TABLE_QR_REGENERATED',
    'restaurant_table',
    v_updated.id::text,
    jsonb_build_object(
      'tableNumber', v_updated.table_number,
      'previousState', v_previous_state
    ),
    p_ip_address
  );

  RETURN to_jsonb(v_updated);
END;
$$;

-- Atomically revoke a table's QR token (clearing qr_token = NULL) and record audit history.
-- Idempotent: revoking an already-revoked table preserves original metadata and avoids duplicate audit rows.
CREATE OR REPLACE FUNCTION public.rpc_revoke_table_qr_token(
  p_restaurant_id UUID,
  p_actor_user_id UUID,
  p_actor_member_id UUID,
  p_table_id UUID,
  p_ip_address TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_table public.restaurant_tables%ROWTYPE;
  v_updated public.restaurant_tables%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.restaurant_members m
    WHERE m.id = p_actor_member_id
      AND m.restaurant_id = p_restaurant_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'ACTIVE'
      AND m.role IN ('OWNER', 'MANAGER')
  ) THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Not authorized to manage table QR codes.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_table
  FROM public.restaurant_tables
  WHERE id = p_table_id
    AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Table not found.' USING ERRCODE = 'P0001';
  END IF;

  IF v_table.qr_revoked_at IS NOT NULL THEN
    RETURN to_jsonb(v_table);
  END IF;

  UPDATE public.restaurant_tables
  SET qr_token = NULL,
      qr_revoked_at = NOW(),
      qr_revoked_by = p_actor_user_id,
      updated_at = NOW()
  WHERE id = v_table.id
    AND restaurant_id = p_restaurant_id
  RETURNING * INTO v_updated;

  INSERT INTO public.staff_audit_logs (
    restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, ip_address
  ) VALUES (
    p_restaurant_id,
    p_actor_user_id,
    p_actor_member_id,
    'TABLE_QR_REVOKED',
    'restaurant_table',
    v_updated.id::text,
    jsonb_build_object(
      'tableNumber', v_updated.table_number
    ),
    p_ip_address
  );

  RETURN to_jsonb(v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resolve_table_qr_session(TEXT, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_resolve_table_qr_session(TEXT, TEXT, UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_rotate_table_qr_token(UUID, UUID, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rotate_table_qr_token(UUID, UUID, UUID, UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_revoke_table_qr_token(UUID, UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_revoke_table_qr_token(UUID, UUID, UUID, UUID, TEXT) TO service_role;

