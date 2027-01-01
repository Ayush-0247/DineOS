-- Promo code redemption layer built on top of configurable pricing rules (#45).
-- Rollout: additive. Apply after 00016_configurable_pricing_rules.sql.
-- Reuses rpc_place_customer_order_with_pricing_snapshot and never mutates historical
-- order pricing snapshots or receipts.

CREATE TABLE IF NOT EXISTS public.promo_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (
    char_length(code) BETWEEN 3 AND 40
    AND code = upper(trim(code))
    AND code ~ '^[A-Z0-9_-]+$'
  ),
  discount_rule_id TEXT NOT NULL CHECK (char_length(trim(discount_rule_id)) > 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'EXPIRED')),
  global_usage_limit INT CHECK (global_usage_limit IS NULL OR global_usage_limit > 0),
  per_customer_usage_limit INT CHECK (per_customer_usage_limit IS NULL OR per_customer_usage_limit > 0),
  usage_count INT NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  minimum_subtotal_paise INT CHECK (minimum_subtotal_paise IS NULL OR minimum_subtotal_paise >= 0),
  requires_customer BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_promo_codes_restaurant_code UNIQUE (restaurant_id, code),
  CONSTRAINT chk_promo_codes_usage_within_limit CHECK (
    global_usage_limit IS NULL OR usage_count <= global_usage_limit
  ),
  CONSTRAINT chk_promo_codes_valid_window CHECK (
    ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at
  )
);

CREATE INDEX IF NOT EXISTS idx_promo_codes_restaurant_status
  ON public.promo_codes (restaurant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.promo_code_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  promo_code_id UUID NOT NULL REFERENCES public.promo_codes(id) ON DELETE RESTRICT,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  code_snapshot TEXT NOT NULL,
  discount_rule_id_snapshot TEXT NOT NULL,
  customer_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  guest_session_id TEXT,
  actor_key TEXT NOT NULL CHECK (char_length(trim(actor_key)) > 0),
  status TEXT NOT NULL DEFAULT 'CONSUMED' CHECK (status IN ('CONSUMED', 'RELEASED')),
  discount_amount_paise INT NOT NULL CHECK (discount_amount_paise >= 0),
  redemption_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at TIMESTAMPTZ,
  release_reason TEXT,
  CONSTRAINT uq_promo_code_redemptions_order UNIQUE (order_id)
);

CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code_actor
  ON public.promo_code_redemptions (restaurant_id, promo_code_id, actor_key, status);

CREATE INDEX IF NOT EXISTS idx_promo_redemptions_code_created
  ON public.promo_code_redemptions (restaurant_id, promo_code_id, created_at DESC);

-- Server-only access: internal usage counts and redemption records are never exposed
-- directly to anon/authenticated clients or across restaurants.
ALTER TABLE public.promo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promo_code_redemptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS promo_codes_service_only ON public.promo_codes;
CREATE POLICY promo_codes_service_only ON public.promo_codes
  FOR ALL USING (FALSE) WITH CHECK (FALSE);

DROP POLICY IF EXISTS promo_code_redemptions_service_only ON public.promo_code_redemptions;
CREATE POLICY promo_code_redemptions_service_only ON public.promo_code_redemptions
  FOR ALL USING (FALSE) WITH CHECK (FALSE);

REVOKE ALL ON public.promo_codes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.promo_code_redemptions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.promo_codes TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.promo_code_redemptions TO service_role;

-- Enforce immutability of historical redemption snapshots while permitting one-way
-- transition from CONSUMED -> RELEASED on unpaid order cancellation.
CREATE OR REPLACE FUNCTION public.prevent_promo_redemption_snapshot_rewrite()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.restaurant_id IS DISTINCT FROM OLD.restaurant_id
     OR NEW.promo_code_id IS DISTINCT FROM OLD.promo_code_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.code_snapshot IS DISTINCT FROM OLD.code_snapshot
     OR NEW.discount_rule_id_snapshot IS DISTINCT FROM OLD.discount_rule_id_snapshot
     OR NEW.actor_key IS DISTINCT FROM OLD.actor_key
     OR NEW.discount_amount_paise IS DISTINCT FROM OLD.discount_amount_paise
     OR NEW.redemption_snapshot IS DISTINCT FROM OLD.redemption_snapshot THEN
    RAISE EXCEPTION 'Promo redemption snapshots are immutable.' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'RELEASED' AND NEW.status <> 'RELEASED' THEN
    RAISE EXCEPTION 'Released promo redemptions cannot be re-consumed.' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_promo_redemption_snapshot_rewrite ON public.promo_code_redemptions;
CREATE TRIGGER trg_prevent_promo_redemption_snapshot_rewrite
BEFORE UPDATE ON public.promo_code_redemptions
FOR EACH ROW EXECUTE FUNCTION public.prevent_promo_redemption_snapshot_rewrite();

-- Atomically validates promo eligibility, locks the promo row so concurrent checkouts
-- cannot exceed global or per-customer limits, delegates order creation + pricing snapshot
-- persistence to rpc_place_customer_order_with_pricing_snapshot, and inserts the immutable
-- redemption record in the same transaction.
CREATE OR REPLACE FUNCTION public.rpc_place_customer_order_with_promo(
  p_restaurant_id UUID,
  p_table_id UUID,
  p_table_session_id UUID,
  p_customer_id UUID,
  p_guest_session_id TEXT,
  p_initial_status order_status,
  p_subtotal_paise INT,
  p_tax_amount_paise INT,
  p_service_charge_paise INT,
  p_discount_amount_paise INT,
  p_total_amount_paise INT,
  p_payment_method payment_method,
  p_special_instructions TEXT,
  p_items JSONB,
  p_pricing_snapshot JSONB,
  p_promo_code TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_payload_hash TEXT DEFAULT NULL,
  p_ttl_seconds INT DEFAULT 86400
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_normalized_code TEXT := NULLIF(upper(trim(COALESCE(p_promo_code, ''))), '');
  v_actor_key TEXT;
  v_idem public.order_idempotency_keys%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_promo public.promo_codes%ROWTYPE;
  v_actor_count INT := 0;
  v_result JSONB;
  v_order_id UUID;
  v_snapshot JSONB := COALESCE(p_pricing_snapshot, '{}'::jsonb);
  v_promo_snapshot JSONB;
BEGIN
  IF v_normalized_code IS NULL THEN
    RETURN public.rpc_place_customer_order_with_pricing_snapshot(
      p_restaurant_id,
      p_table_id,
      p_table_session_id,
      p_customer_id,
      p_guest_session_id,
      p_initial_status,
      p_subtotal_paise,
      p_tax_amount_paise,
      p_service_charge_paise,
      p_discount_amount_paise,
      p_total_amount_paise,
      p_payment_method,
      p_special_instructions,
      p_items,
      v_snapshot,
      p_idempotency_key,
      p_payload_hash,
      p_ttl_seconds
    );
  END IF;

  IF v_normalized_code !~ '^[A-Z0-9_-]{3,40}$' THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Invalid promo code.' USING ERRCODE = 'P0001';
  END IF;

  v_actor_key := CASE
    WHEN p_customer_id IS NOT NULL THEN 'customer:' || p_customer_id::text
    WHEN p_guest_session_id IS NOT NULL AND LENGTH(TRIM(p_guest_session_id)) > 0 THEN 'guest:' || TRIM(p_guest_session_id)
    ELSE 'session:' || p_table_session_id::text
  END;

  -- Check for a valid idempotent replay BEFORE checking live promo availability/limits,
  -- so retrying the exact submission that consumed the last slot returns the original order.
  IF p_idempotency_key IS NOT NULL AND p_payload_hash IS NOT NULL AND LENGTH(TRIM(p_payload_hash)) > 0 THEN
    SELECT * INTO v_idem
    FROM public.order_idempotency_keys
    WHERE restaurant_id = p_restaurant_id
      AND table_session_id = p_table_session_id
      AND actor_key = v_actor_key
      AND idempotency_key = p_idempotency_key
      AND expires_at > NOW();

    IF FOUND THEN
      IF v_idem.payload_hash <> p_payload_hash THEN
        RAISE EXCEPTION 'RESTRO_ERR:409:Idempotency key cannot be reused with different order details.' USING ERRCODE = 'P0001';
      END IF;
      IF v_idem.status = 'COMPLETED' AND v_idem.order_id IS NOT NULL THEN
        SELECT * INTO v_order
        FROM public.orders
        WHERE id = v_idem.order_id AND restaurant_id = p_restaurant_id;
        IF FOUND THEN
          RETURN jsonb_build_object(
            'order', to_jsonb(v_order),
            'lowStockTriggered', '[]'::jsonb,
            'idempotentReplay', TRUE
          );
        END IF;
      END IF;
      RAISE EXCEPTION 'RESTRO_ERR:409:This order submission is already in progress. Please retry shortly.' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Serialize all concurrent checkouts attempting to redeem this restaurant's promo code.
  SELECT * INTO v_promo
  FROM public.promo_codes
  WHERE restaurant_id = p_restaurant_id
    AND code = v_normalized_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Invalid promo code.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.status = 'EXPIRED' OR (v_promo.ends_at IS NOT NULL AND NOW() > v_promo.ends_at) THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This promo code has expired.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This promo code is currently unavailable.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.starts_at IS NOT NULL AND NOW() < v_promo.starts_at THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This promo code is not active yet.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.requires_customer AND p_customer_id IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Please sign in to use this promo code.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.minimum_subtotal_paise IS NOT NULL AND p_subtotal_paise < v_promo.minimum_subtotal_paise THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Your order does not meet the minimum spend for this promo code.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.global_usage_limit IS NOT NULL AND v_promo.usage_count >= v_promo.global_usage_limit THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This promo code has been fully redeemed.' USING ERRCODE = 'P0001';
  END IF;

  IF v_promo.per_customer_usage_limit IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_actor_count
    FROM public.promo_code_redemptions
    WHERE restaurant_id = p_restaurant_id
      AND promo_code_id = v_promo.id
      AND actor_key = v_actor_key
      AND status = 'CONSUMED';

    IF v_actor_count >= v_promo.per_customer_usage_limit THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:You have reached the usage limit for this promo code.' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Anchor promo metadata in the immutable order pricing snapshot to the locked DB row.
  v_promo_snapshot := COALESCE(v_snapshot->'promo', '{}'::jsonb) || jsonb_build_object(
    'promoCodeId', v_promo.id,
    'code', v_promo.code,
    'discountRuleId', v_promo.discount_rule_id,
    'discountAmountPaise', GREATEST(0, COALESCE(p_discount_amount_paise, 0)),
    'minimumSubtotalPaise', v_promo.minimum_subtotal_paise,
    'requiresCustomer', v_promo.requires_customer
  );
  v_snapshot := jsonb_set(v_snapshot, '{promo}', v_promo_snapshot, true);

  v_result := public.rpc_place_customer_order_with_pricing_snapshot(
    p_restaurant_id,
    p_table_id,
    p_table_session_id,
    p_customer_id,
    p_guest_session_id,
    p_initial_status,
    p_subtotal_paise,
    p_tax_amount_paise,
    p_service_charge_paise,
    p_discount_amount_paise,
    p_total_amount_paise,
    p_payment_method,
    p_special_instructions,
    p_items,
    v_snapshot,
    p_idempotency_key,
    p_payload_hash,
    p_ttl_seconds
  );

  IF COALESCE((v_result->>'idempotentReplay')::boolean, false) THEN
    RETURN v_result;
  END IF;

  v_order_id := (v_result->'order'->>'id')::uuid;

  UPDATE public.promo_codes
  SET usage_count = usage_count + 1,
      updated_at = NOW()
  WHERE id = v_promo.id
    AND restaurant_id = p_restaurant_id
    AND (global_usage_limit IS NULL OR usage_count < global_usage_limit);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This promo code has been fully redeemed.' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.promo_code_redemptions (
    restaurant_id,
    promo_code_id,
    order_id,
    code_snapshot,
    discount_rule_id_snapshot,
    customer_id,
    guest_session_id,
    actor_key,
    status,
    discount_amount_paise,
    redemption_snapshot
  ) VALUES (
    p_restaurant_id,
    v_promo.id,
    v_order_id,
    v_promo.code,
    v_promo.discount_rule_id,
    p_customer_id,
    p_guest_session_id,
    v_actor_key,
    'CONSUMED',
    GREATEST(0, COALESCE(p_discount_amount_paise, 0)),
    v_promo_snapshot
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_place_customer_order_with_promo(
  UUID, UUID, UUID, UUID, TEXT, order_status, INT, INT, INT, INT, INT,
  payment_method, TEXT, JSONB, JSONB, TEXT, TEXT, TEXT, INT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_place_customer_order_with_promo(
  UUID, UUID, UUID, UUID, TEXT, order_status, INT, INT, INT, INT, INT,
  payment_method, TEXT, JSONB, JSONB, TEXT, TEXT, TEXT, INT
) TO service_role;

-- Release a promo redemption automatically when an UNPAID order is cancelled
-- (covers customer self-cancel, manager cancel, and unpaid all-items-voided cancellation).
-- Paid/refunded orders keep their redemption CONSUMED and never rewrite historical snapshots.
CREATE OR REPLACE FUNCTION public.release_promo_redemption_on_unpaid_cancel()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_released public.promo_code_redemptions%ROWTYPE;
BEGIN
  IF OLD.status IS DISTINCT FROM 'CANCELLED'
     AND NEW.status = 'CANCELLED'
     AND OLD.payment_status NOT IN ('SUCCESS', 'PARTIALLY_REFUNDED', 'REFUNDED') THEN
    UPDATE public.promo_code_redemptions
    SET status = 'RELEASED',
        released_at = NOW(),
        release_reason = 'ORDER_CANCELLED'
    WHERE order_id = NEW.id
      AND restaurant_id = NEW.restaurant_id
      AND status = 'CONSUMED'
    RETURNING * INTO v_released;

    IF FOUND THEN
      UPDATE public.promo_codes
      SET usage_count = GREATEST(0, usage_count - 1),
          updated_at = NOW()
      WHERE id = v_released.promo_code_id
        AND restaurant_id = NEW.restaurant_id;

      INSERT INTO public.staff_audit_logs (
        restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata
      ) VALUES (
        NEW.restaurant_id,
        NULL,
        NULL,
        'PROMO_REDEMPTION_RELEASED',
        'promo_code',
        v_released.promo_code_id::text,
        jsonb_build_object(
          'promoCode', v_released.code_snapshot,
          'orderId', NEW.id::text,
          'orderNumber', NEW.order_number,
          'releaseReason', 'ORDER_CANCELLED'
        )
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_release_promo_on_unpaid_cancel ON public.orders;
CREATE TRIGGER trg_release_promo_on_unpaid_cancel
AFTER UPDATE OF status ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.release_promo_redemption_on_unpaid_cancel();
