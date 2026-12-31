-- PENDING MIGRATION: order_item_voids.sql
-- DO NOT assign a numeric prefix inside supabase/migrations/ until issue #85 resolves
-- the existing migration version collisions. Once #85 lands, move this file into
-- supabase/migrations/<next_version>_order_item_voids.sql.

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS voided_quantity integer NOT NULL DEFAULT 0
    CHECK (voided_quantity >= 0 AND voided_quantity <= quantity),
  ADD COLUMN IF NOT EXISTS void_status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (void_status IN ('ACTIVE', 'PARTIALLY_VOIDED', 'VOIDED'));

CREATE TABLE IF NOT EXISTS public.order_item_voids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  order_item_id uuid NOT NULL REFERENCES public.order_items(id) ON DELETE RESTRICT,
  quantity_voided integer NOT NULL CHECK (quantity_voided > 0),
  reason text NOT NULL CHECK (char_length(trim(reason)) >= 3 AND char_length(reason) <= 500),
  voided_by uuid NOT NULL REFERENCES public.profiles(id),
  voided_by_role text NOT NULL CHECK (voided_by_role IN ('OWNER', 'MANAGER')),
  manager_override boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  inventory_restored boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_order_item_voids_idempotency UNIQUE (order_item_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_order_item_voids_order
  ON public.order_item_voids (restaurant_id, order_id, created_at DESC);

ALTER TABLE public.order_item_voids ENABLE ROW LEVEL SECURITY;

-- Atomic, row-locked item-level order void RPC.
-- Restricted strictly to service_role, independently verifies caller identity and active
-- OWNER/MANAGER membership in restaurant_members, serializes concurrent void requests on
-- the same order (even across different items or distinct idempotency keys), recalculates
-- order totals transactionally from the latest locked order_items rows, restores inventory
-- idempotently into stock_movements + inventory, and reconciles parent order lifecycle when
-- every unit on the order has been voided.
CREATE OR REPLACE FUNCTION public.rpc_void_order_item(
  p_restaurant_id uuid,
  p_order_id uuid,
  p_order_item_id uuid,
  p_actor_user_id uuid,
  p_quantity_voided integer,
  p_reason text,
  p_idempotency_key text,
  p_manager_override boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_order public.orders%ROWTYPE;
  v_item public.order_items%ROWTYPE;
  v_existing public.order_item_voids%ROWTYPE;
  v_tax_config jsonb;
  v_tax_rate numeric := 0;
  v_service_rate numeric := 0;
  v_prices_include_tax boolean := false;
  v_applies_after_discount boolean := true;
  v_subtotal_paise integer := 0;
  v_eligible_subtotal_paise integer := 0;
  v_discount_amount_paise integer := 0;
  v_discounted_base integer := 0;
  v_service_base integer := 0;
  v_tax_amount_paise integer := 0;
  v_service_charge_paise integer := 0;
  v_total_amount_paise integer := 0;
  v_eval_time timestamptz;
  v_selected_rule jsonb;
  v_has_discount_rules boolean := false;
  v_rule_type text;
  v_rule_value numeric;
  v_rule_has_scope boolean := false;
  v_raw_discount integer := 0;
  v_prev_voided integer;
  v_next_voided integer;
  v_next_status text;
  v_all_voided boolean;
  v_parent_status text;
  v_parent_transitioned boolean := false;
  v_restored_count integer := 0;
  v_inserted_void_id uuid;
  v_inserted_mv_id uuid;
  v_ing record;
  v_inv public.inventory%ROWTYPE;
  v_restore_qty numeric(12,3);
  v_next_qty numeric(12,3);
  v_mv_key text;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Authenticated actor is required to void order items.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Defense-in-depth: even if execution privileges are ever widened beyond service_role,
  -- disallow caller-supplied actor impersonation.
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL OR auth.uid() <> p_actor_user_id THEN
      RAISE EXCEPTION 'RESTRO_ERR:403:Authenticated caller does not match actor identity.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Independently verify active restaurant membership and role from the database rather than
  -- trusting any caller-supplied role parameter.
  SELECT rm.role::text INTO v_actor_role
  FROM public.restaurant_members rm
  WHERE rm.restaurant_id = p_restaurant_id
    AND rm.user_id = p_actor_user_id
    AND rm.status = 'ACTIVE'
  LIMIT 1;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('OWNER', 'MANAGER') THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Active OWNER or MANAGER membership is required to void order items.'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_quantity_voided IS NULL OR p_quantity_voided <= 0 THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Void quantity must be at least 1.'
      USING ERRCODE = 'P0001';
  END IF;

  IF char_length(trim(COALESCE(p_reason, ''))) < 3 OR char_length(p_reason) > 500 THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:A clear void reason (3 to 500 characters) is required.'
      USING ERRCODE = 'P0001';
  END IF;

  IF char_length(trim(COALESCE(p_idempotency_key, ''))) < 8 OR char_length(p_idempotency_key) > 128 THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Idempotency key must be between 8 and 128 characters.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Lock parent order first to serialize ALL concurrent void requests on this order,
  -- regardless of item or idempotency key.
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Order not found.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_item
  FROM public.order_items
  WHERE id = p_order_item_id
    AND order_id = v_order.id
    AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Order item not found.'
      USING ERRCODE = 'P0001';
  END IF;

  -- Idempotent replay check MUST run before terminal-order rejection so retrying a void
  -- that transitioned the parent order to CANCELLED returns the completed result (200)
  -- instead of failing with 409.
  SELECT * INTO v_existing
  FROM public.order_item_voids
  WHERE order_item_id = v_item.id
    AND idempotency_key = p_idempotency_key
    AND restaurant_id = p_restaurant_id;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'duplicate', true,
      'voidId', v_existing.id,
      'orderItemId', v_item.id,
      'actorRole', v_existing.voided_by_role,
      'quantityVoided', 0,
      'nextVoidedQuantity', v_item.voided_quantity,
      'nextItemStatus', v_item.void_status,
      'inventoryRestored', v_existing.inventory_restored,
      'subtotalPaise', v_order.subtotal_paise,
      'discountAmountPaise', v_order.discount_amount_paise,
      'taxAmountPaise', v_order.tax_amount_paise,
      'serviceChargePaise', v_order.service_charge_paise,
      'totalAmountPaise', v_order.total_amount_paise,
      'parentOrderStatus', v_order.status,
      'parentOrderStatusTransitioned', false
    );
  END IF;

  IF v_order.status IN ('COMPLETED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Cannot void items on a % order.', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_order.status IN ('PREPARING', 'READY', 'SERVED') AND NOT COALESCE(p_manager_override, false) THEN
    RAISE EXCEPTION 'RESTRO_ERR:403:Order is already %. An elevated manager override is required to void an item after preparation has started.', v_order.status
      USING ERRCODE = 'P0001';
  END IF;

  v_prev_voided := COALESCE(v_item.voided_quantity, 0);
  IF v_prev_voided >= v_item.quantity THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This order item has already been completely voided.'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_quantity_voided > (v_item.quantity - v_prev_voided) THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Cannot void % units; only % active unit(s) remain.',
      p_quantity_voided, (v_item.quantity - v_prev_voided)
      USING ERRCODE = 'P0001';
  END IF;

  v_next_voided := v_prev_voided + p_quantity_voided;
  v_next_status := CASE
    WHEN v_next_voided <= 0 THEN 'ACTIVE'
    WHEN v_next_voided >= v_item.quantity THEN 'VOIDED'
    ELSE 'PARTIALLY_VOIDED'
  END;

  -- Atomic, idempotent inventory restoration attributable strictly to p_quantity_voided.
  IF v_order.inventory_deducted_at IS NOT NULL AND v_item.menu_item_id IS NOT NULL THEN
    FOR v_ing IN
      SELECT ri.ingredient_id, ri.quantity_required
      FROM public.recipes r
      INNER JOIN public.recipe_ingredients ri
        ON ri.recipe_id = r.id AND ri.restaurant_id = p_restaurant_id
      WHERE r.restaurant_id = p_restaurant_id
        AND r.menu_item_id = v_item.menu_item_id
        AND ri.quantity_required > 0
      ORDER BY ri.ingredient_id
    LOOP
      v_restore_qty := ROUND((v_ing.quantity_required::numeric * p_quantity_voided), 3);
      IF v_restore_qty <= 0 THEN
        CONTINUE;
      END IF;

      SELECT * INTO v_inv
      FROM public.inventory
      WHERE ingredient_id = v_ing.ingredient_id
        AND restaurant_id = p_restaurant_id
      FOR UPDATE;

      IF NOT FOUND THEN
        CONTINUE;
      END IF;

      v_mv_key := 'void_restore:' || v_item.id::text || ':' || p_idempotency_key || ':' || v_ing.ingredient_id::text;
      v_next_qty := ROUND(v_inv.current_quantity + v_restore_qty, 3);

      INSERT INTO public.stock_movements (
        restaurant_id, ingredient_id, movement_type, quantity_delta, balance_after,
        reference_order_id, idempotency_key, notes, performed_by
      ) VALUES (
        p_restaurant_id,
        v_ing.ingredient_id,
        'ORDER_CANCEL_RESTORE',
        v_restore_qty,
        v_next_qty,
        v_order.id,
        v_mv_key,
        'Restored for voided qty ' || p_quantity_voided::text || ' of Order #' || v_order.order_number::text || ' item ' || v_item.item_name_snapshot,
        p_actor_user_id
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id INTO v_inserted_mv_id;

      IF v_inserted_mv_id IS NOT NULL THEN
        IF to_regprocedure('public.internal_apply_inventory_batch_delta(uuid,uuid,uuid,numeric,text,jsonb)') IS NOT NULL THEN
          PERFORM public.internal_apply_inventory_batch_delta(
            p_restaurant_id,
            v_ing.ingredient_id,
            v_inserted_mv_id,
            v_restore_qty,
            'LEGACY_RESTORE',
            '{}'::jsonb
          );
        END IF;
        UPDATE public.inventory
        SET current_quantity = v_next_qty, updated_at = NOW()
        WHERE id = v_inv.id;
        v_restored_count := v_restored_count + 1;
      END IF;
    END LOOP;
  END IF;

  INSERT INTO public.order_item_voids (
    restaurant_id, order_id, order_item_id, quantity_voided, reason,
    voided_by, voided_by_role, manager_override, idempotency_key, inventory_restored
  ) VALUES (
    p_restaurant_id, v_order.id, v_item.id, p_quantity_voided, trim(p_reason),
    p_actor_user_id, v_actor_role, COALESCE(p_manager_override, false), p_idempotency_key,
    (v_restored_count > 0)
  )
  RETURNING id INTO v_inserted_void_id;

  UPDATE public.order_items
  SET voided_quantity = v_next_voided,
      void_status = v_next_status
  WHERE id = v_item.id
    AND restaurant_id = p_restaurant_id;

  -- Lock all items on this order and recalculate pricing transactionally from the latest
  -- committed/in-transaction item state so concurrent voids on different items never
  -- overwrite each other with stale totals.
  PERFORM 1
  FROM public.order_items oi
  WHERE oi.order_id = v_order.id
    AND oi.restaurant_id = p_restaurant_id
  FOR UPDATE;

  SELECT COALESCE(SUM(
    GREATEST(
      0,
      oi.unit_price_snapshot_paise + COALESCE((
        SELECT SUM((c->>'priceDeltaPaise')::bigint)
        FROM jsonb_array_elements(COALESCE(oi.customization_snapshot, '[]'::jsonb)) AS c
      ), 0)
    ) * GREATEST(0, oi.quantity - COALESCE(oi.voided_quantity, 0))
  ), 0)::integer
  INTO v_subtotal_paise
  FROM public.order_items oi
  WHERE oi.order_id = v_order.id
    AND oi.restaurant_id = p_restaurant_id;

  SELECT r.tax_config INTO v_tax_config
  FROM public.restaurants r
  WHERE r.id = p_restaurant_id;

  v_tax_rate := GREATEST(0, COALESCE((v_tax_config->>'taxRatePercent')::numeric, 0));
  v_service_rate := GREATEST(0, COALESCE((v_tax_config->>'serviceChargePercent')::numeric, 0));
  v_prices_include_tax := COALESCE((v_tax_config->>'pricesIncludeTax')::boolean, false);
  v_applies_after_discount := COALESCE((v_tax_config->>'serviceChargeApplyAfterDiscount')::boolean, true);
  v_eval_time := COALESCE(v_order.created_at, NOW());

  -- Reproduce calculateConfigurableOrderPricing() rule evaluation against remaining active
  -- lines without modifying the immutable orders.pricing_snapshot column (migration 00016).
  v_has_discount_rules := (
    jsonb_typeof(v_tax_config->'discountRules') = 'array'
    AND jsonb_array_length(v_tax_config->'discountRules') > 0
  );

  IF v_has_discount_rules THEN
    SELECT rule INTO v_selected_rule
    FROM jsonb_array_elements(v_tax_config->'discountRules') AS rule
    WHERE COALESCE((rule->>'enabled')::boolean, false) = true
      AND char_length(trim(COALESCE(rule->>'id', ''))) > 0
      AND char_length(trim(COALESCE(rule->>'label', ''))) > 0
      AND (rule->>'value') IS NOT NULL
      AND (rule->>'value')::numeric > 0
      AND (
        (rule->>'type' = 'PERCENTAGE' AND (rule->>'value')::numeric <= 100)
        OR (rule->>'type' = 'FIXED' AND trunc((rule->>'value')::numeric) = (rule->>'value')::numeric)
      )
      AND (
        (rule->>'minimumSubtotalPaise') IS NULL
        OR v_subtotal_paise >= (rule->>'minimumSubtotalPaise')::integer
      )
      AND (
        NULLIF(trim(COALESCE(rule->>'startsAt', '')), '') IS NULL
        OR v_eval_time >= (rule->>'startsAt')::timestamptz
      )
      AND (
        NULLIF(trim(COALESCE(rule->>'endsAt', '')), '') IS NULL
        OR v_eval_time <= (rule->>'endsAt')::timestamptz
      )
      AND (
        NOT COALESCE((rule->>'requiresCustomer')::boolean, false)
        OR v_order.customer_id IS NOT NULL
      )
      AND (
        (
          (jsonb_typeof(rule->'menuItemIds') IS DISTINCT FROM 'array' OR jsonb_array_length(rule->'menuItemIds') = 0)
          AND (jsonb_typeof(rule->'categoryIds') IS DISTINCT FROM 'array' OR jsonb_array_length(rule->'categoryIds') = 0)
        )
        OR EXISTS (
          SELECT 1
          FROM public.order_items oi
          LEFT JOIN public.menu_items mi
            ON mi.id = oi.menu_item_id AND mi.restaurant_id = p_restaurant_id
          WHERE oi.order_id = v_order.id
            AND oi.restaurant_id = p_restaurant_id
            AND (oi.quantity - COALESCE(oi.voided_quantity, 0)) > 0
            AND (
              (oi.menu_item_id IS NOT NULL AND jsonb_typeof(rule->'menuItemIds') = 'array' AND (rule->'menuItemIds') ? oi.menu_item_id::text)
              OR (mi.category_id IS NOT NULL AND jsonb_typeof(rule->'categoryIds') = 'array' AND (rule->'categoryIds') ? mi.category_id::text)
            )
        )
      )
    ORDER BY COALESCE((rule->>'priority')::numeric, 0) DESC, (rule->>'id') ASC
    LIMIT 1;

    IF v_selected_rule IS NOT NULL THEN
      v_rule_type := v_selected_rule->>'type';
      v_rule_value := (v_selected_rule->>'value')::numeric;
      v_rule_has_scope := (
        (jsonb_typeof(v_selected_rule->'menuItemIds') = 'array' AND jsonb_array_length(v_selected_rule->'menuItemIds') > 0)
        OR (jsonb_typeof(v_selected_rule->'categoryIds') = 'array' AND jsonb_array_length(v_selected_rule->'categoryIds') > 0)
      );

      IF v_rule_has_scope THEN
        SELECT COALESCE(SUM(
          GREATEST(
            0,
            oi.unit_price_snapshot_paise + COALESCE((
              SELECT SUM((c->>'priceDeltaPaise')::bigint)
              FROM jsonb_array_elements(COALESCE(oi.customization_snapshot, '[]'::jsonb)) AS c
            ), 0)
          ) * GREATEST(0, oi.quantity - COALESCE(oi.voided_quantity, 0))
        ), 0)::integer
        INTO v_eligible_subtotal_paise
        FROM public.order_items oi
        LEFT JOIN public.menu_items mi
          ON mi.id = oi.menu_item_id AND mi.restaurant_id = p_restaurant_id
        WHERE oi.order_id = v_order.id
          AND oi.restaurant_id = p_restaurant_id
          AND (oi.quantity - COALESCE(oi.voided_quantity, 0)) > 0
          AND (
            (oi.menu_item_id IS NOT NULL AND jsonb_typeof(v_selected_rule->'menuItemIds') = 'array' AND (v_selected_rule->'menuItemIds') ? oi.menu_item_id::text)
            OR (mi.category_id IS NOT NULL AND jsonb_typeof(v_selected_rule->'categoryIds') = 'array' AND (v_selected_rule->'categoryIds') ? mi.category_id::text)
          );
      ELSE
        v_eligible_subtotal_paise := v_subtotal_paise;
      END IF;

      IF v_rule_type = 'PERCENTAGE' THEN
        v_raw_discount := ROUND((v_eligible_subtotal_paise::numeric * v_rule_value) / 100)::integer;
      ELSE
        v_raw_discount := v_rule_value::integer;
      END IF;

      v_discount_amount_paise := LEAST(v_eligible_subtotal_paise, GREATEST(0, v_raw_discount));
    ELSE
      v_discount_amount_paise := 0;
    END IF;
  ELSE
    v_discount_amount_paise := GREATEST(0, LEAST(v_subtotal_paise, COALESCE(v_order.discount_amount_paise, 0)));
  END IF;

  v_discounted_base := GREATEST(0, v_subtotal_paise - v_discount_amount_paise);
  v_service_base := CASE WHEN v_applies_after_discount THEN v_discounted_base ELSE v_subtotal_paise END;
  v_service_charge_paise := ROUND((v_service_base::numeric * v_service_rate) / 100)::integer;

  IF v_prices_include_tax THEN
    v_tax_amount_paise := CASE
      WHEN v_tax_rate > 0 THEN ROUND((v_discounted_base::numeric * v_tax_rate) / (100 + v_tax_rate))::integer
      ELSE 0
    END;
    v_total_amount_paise := v_discounted_base + v_service_charge_paise;
  ELSE
    v_tax_amount_paise := ROUND((v_discounted_base::numeric * v_tax_rate) / 100)::integer;
    v_total_amount_paise := v_discounted_base + v_tax_amount_paise + v_service_charge_paise;
  END IF;

  -- Check if every line item on the order is now completely voided.
  SELECT NOT EXISTS (
    SELECT 1
    FROM public.order_items oi
    WHERE oi.order_id = v_order.id
      AND oi.restaurant_id = p_restaurant_id
      AND (oi.quantity - COALESCE(oi.voided_quantity, 0)) > 0
  ) INTO v_all_voided;

  v_parent_status := v_order.status;
  IF v_all_voided AND v_order.status IN ('PLACED', 'ACCEPTED', 'PREPARING') THEN
    v_parent_status := 'CANCELLED';
    v_parent_transitioned := true;

    INSERT INTO public.order_status_history (
      restaurant_id, order_id, previous_status, new_status, changed_by, notes
    ) VALUES (
      p_restaurant_id, v_order.id, v_order.status, 'CANCELLED', p_actor_user_id,
      'All order items voided: ' || trim(p_reason)
    );

    UPDATE public.payments
    SET status = 'FAILED',
        failure_reason = 'All order items voided',
        updated_at = NOW()
    WHERE order_id = v_order.id
      AND restaurant_id = p_restaurant_id
      AND status = 'PENDING';
  END IF;

  UPDATE public.orders
  SET status = v_parent_status::order_status,
      subtotal_paise = v_subtotal_paise,
      tax_amount_paise = v_tax_amount_paise,
      service_charge_paise = v_service_charge_paise,
      discount_amount_paise = v_discount_amount_paise,
      total_amount_paise = v_total_amount_paise,
      updated_at = NOW()
  WHERE id = v_order.id
    AND restaurant_id = p_restaurant_id;

  RETURN jsonb_build_object(
    'duplicate', false,
    'voidId', v_inserted_void_id,
    'orderItemId', v_item.id,
    'actorRole', v_actor_role,
    'quantityVoided', p_quantity_voided,
    'nextVoidedQuantity', v_next_voided,
    'nextItemStatus', v_next_status,
    'allItemsVoided', v_all_voided,
    'inventoryRestored', (v_restored_count > 0),
    'restoredIngredientCount', v_restored_count,
    'subtotalPaise', v_subtotal_paise,
    'discountAmountPaise', v_discount_amount_paise,
    'taxAmountPaise', v_tax_amount_paise,
    'serviceChargePaise', v_service_charge_paise,
    'totalAmountPaise', v_total_amount_paise,
    'parentOrderStatus', v_parent_status,
    'parentOrderStatusTransitioned', v_parent_transitioned
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_void_order_item(
  uuid, uuid, uuid, uuid, integer, text, text, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_void_order_item(
  uuid, uuid, uuid, uuid, integer, text, text, boolean
) TO service_role;
