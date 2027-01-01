-- Prevent duplicate Razorpay checkout attempts from over-collecting payments.
--
-- Run after 00006_razorpay_refund_confirmation.sql and before deploying the
-- matching application code. Dependencies: tables from
-- 00002_restroos_production_schema_and_rls.sql (orders, payments,
-- bill_splits, split_participants, payment_webhook_events,
-- staff_audit_logs) and payment_refunds plus rpc_reserve_razorpay_refund()
-- from 00006. Nothing here depends on migrations 00015 to 00033, so existing
-- databases can apply this file on its own once its version is confirmed;
-- fresh installs simply run it in filename order. The DDL is additive and
-- re-runnable (IF NOT EXISTS columns/indexes, CREATE OR REPLACE functions),
-- and the backfill only stamps a 30-minute expiry on still-PENDING UPI
-- attempts that already carry a Razorpay order id, matching the live
-- checkout window. The SQL test setup applies this file twice to prove
-- re-running it is safe.
--
-- Version 00035 assigned in Discussion #186 (2026-12-31), after main
-- took 00033 and 00034. This file was renamed to version 00035; the
-- SQL below is unchanged apart from this header comment. If main
-- moves again, renumber this file and its references in
-- tests/sql/setup.ts, docs/ARCHITECTURE.md and README.md together;
-- the SQL below does not depend on the version number.
--
-- Lifecycle:
--   * rpc_reserve_razorpay_checkout() atomically reserves the outstanding
--     full-order or split-participant balance before Razorpay is called.
--     The short reservation lease covers provider-order creation only.
--   * rpc_attach_razorpay_checkout_order() links the provider order and
--     extends the live checkout window to 30 minutes. Repeating checkout
--     for the same scope returns that live attempt instead of creating a
--     second provider order.
--   * A payment.failed webhook records the failed provider attempt but
--     keeps the checkout reservation PENDING, so an ordinary retry in the
--     same Razorpay checkout can still capture normally.
--   * Expired, superseded, cancelled, or otherwise FAILED attempts are
--     never promoted to SUCCESS. If Razorpay nevertheless confirms money
--     was captured, exceptional_capture_at records it for reconciliation
--     and refund without adding it to order or participant totals.

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS reservation_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS exceptional_capture_at TIMESTAMPTZ;

UPDATE public.payments
SET reservation_expires_at = created_at + INTERVAL '30 minutes'
WHERE status = 'PENDING'
  AND method = 'UPI'
  AND razorpay_order_id IS NOT NULL
  AND reservation_expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_payments_live_razorpay_reservation
  ON public.payments(order_id, split_participant_id, reservation_expires_at)
  WHERE status = 'PENDING' AND method = 'UPI';

CREATE INDEX IF NOT EXISTS idx_payments_exceptional_capture
  ON public.payments(restaurant_id, exceptional_capture_at)
  WHERE exceptional_capture_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.rpc_reserve_razorpay_checkout(
  p_restaurant_id UUID,
  p_order_id UUID,
  p_split_participant_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_part public.split_participants%ROWTYPE;
  v_split public.bill_splits%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_success_total INT;
  v_order_remaining INT;
  v_scope_remaining INT;
  v_live_total INT;
  v_overlap_total INT;
BEGIN
  -- Serialize reservation and capture for one order before either takes row
  -- locks. Cash paths lock participant/order before pending payments, and
  -- this function follows that same order after the advisory lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('razorpay-checkout:' || p_order_id::text, 0));

  IF p_split_participant_id IS NOT NULL THEN
    SELECT * INTO v_part
    FROM public.split_participants
    WHERE id = p_split_participant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RESTRO_ERR:404:Split participant not found.' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_split
    FROM public.bill_splits
    WHERE id = v_part.bill_split_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_part.restaurant_id <> p_restaurant_id
       OR v_split.restaurant_id <> p_restaurant_id
       OR v_split.order_id <> p_order_id THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:This split participant does not belong to this order.'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_split.status = 'CANCELLED' THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:This bill split has been cancelled.' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Order not found.' USING ERRCODE = 'P0001';
  END IF;
  IF v_order.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Cannot pay for a cancelled order.' USING ERRCODE = 'P0001';
  END IF;

  -- Attached checkouts get 30 minutes. A reservation with no provider order
  -- only gets the two-minute lease set at insert time, because the customer
  -- was never given a checkout they could complete. Legacy attached rows
  -- were backfilled above from created_at.
  UPDATE public.payments
  SET status = 'FAILED',
      failure_reason = 'Checkout reservation expired',
      updated_at = NOW()
  WHERE order_id = p_order_id
    AND method = 'UPI'
    AND status = 'PENDING'
    AND COALESCE(reservation_expires_at, created_at + INTERVAL '30 minutes') <= NOW();

  SELECT COALESCE(SUM(amount_paise), 0) INTO v_success_total
  FROM public.payments
  WHERE order_id = p_order_id AND status = 'SUCCESS';
  v_order_remaining := GREATEST(0, v_order.total_amount_paise - v_success_total);

  IF p_split_participant_id IS NOT NULL THEN
    v_scope_remaining := GREATEST(0, v_part.amount_due_paise - v_part.amount_paid_paise);
  ELSE
    v_scope_remaining := v_order_remaining;
  END IF;

  PERFORM 1
  FROM public.payments
  WHERE order_id = p_order_id
    AND method = 'UPI'
    AND status = 'PENDING'
  ORDER BY id
  FOR UPDATE;

  IF v_scope_remaining <= 0 OR v_order_remaining <= 0 THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:No remaining balance to pay for this order.'
      USING ERRCODE = 'P0001';
  END IF;

  -- One live attempt per scope. Legacy duplicates are superseded in favour
  -- of the earliest attempt; a later capture on a superseded row is handled
  -- as an exceptional capture, never as a normal success.
  SELECT * INTO v_payment
  FROM public.payments
  WHERE order_id = p_order_id
    AND method = 'UPI'
    AND status = 'PENDING'
    AND split_participant_id IS NOT DISTINCT FROM p_split_participant_id
  ORDER BY created_at, id
  LIMIT 1;

  IF FOUND THEN
    UPDATE public.payments
    SET status = 'FAILED',
        failure_reason = 'Superseded by an earlier live checkout attempt',
        updated_at = NOW()
    WHERE order_id = p_order_id
      AND method = 'UPI'
      AND status = 'PENDING'
      AND split_participant_id IS NOT DISTINCT FROM p_split_participant_id
      AND id <> v_payment.id;

    IF v_payment.amount_paise <> v_scope_remaining THEN
      UPDATE public.payments
      SET status = 'FAILED',
          failure_reason = 'Superseded because the outstanding balance changed',
          updated_at = NOW()
      WHERE id = v_payment.id;
      v_payment := NULL;
    ELSIF v_payment.razorpay_order_id IS NULL THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:A checkout for this balance is already being created. Please retry in a moment.'
        USING ERRCODE = 'P0001';
    ELSE
      RETURN jsonb_build_object('payment', to_jsonb(v_payment), 'reused', true);
    END IF;
  END IF;

  -- A full-order attempt overlaps every split share, and a split attempt
  -- overlaps a full-order attempt. Different participants may check out at
  -- the same time only while their reservations fit the order balance.
  SELECT
    COALESCE(SUM(amount_paise), 0),
    COALESCE(SUM(amount_paise) FILTER (
      WHERE (p_split_participant_id IS NULL AND split_participant_id IS NOT NULL)
         OR (p_split_participant_id IS NOT NULL AND split_participant_id IS NULL)
    ), 0)
  INTO v_live_total, v_overlap_total
  FROM public.payments
  WHERE order_id = p_order_id
    AND method = 'UPI'
    AND status = 'PENDING';

  IF v_overlap_total > 0 THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Another checkout is already in progress for this order.'
      USING ERRCODE = 'P0001';
  END IF;
  IF v_live_total + v_scope_remaining > v_order_remaining THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Another checkout has already reserved part of this order balance.'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.payments (
    restaurant_id, order_id, split_participant_id, amount_paise, method,
    status, idempotency_key, reservation_expires_at
  ) VALUES (
    p_restaurant_id, p_order_id, p_split_participant_id, v_scope_remaining,
    'UPI', 'PENDING', 'rzp_reservation:' || gen_random_uuid()::text,
    NOW() + INTERVAL '2 minutes'
  )
  RETURNING * INTO v_payment;

  RETURN jsonb_build_object('payment', to_jsonb(v_payment), 'reused', false);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_attach_razorpay_checkout_order(
  p_payment_id UUID,
  p_razorpay_order_id TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
BEGIN
  IF NULLIF(TRIM(p_razorpay_order_id), '') IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Razorpay order id is required.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Payment order record not found.' USING ERRCODE = 'P0001';
  END IF;
  IF v_payment.razorpay_order_id = p_razorpay_order_id AND v_payment.status = 'PENDING' THEN
    RETURN to_jsonb(v_payment);
  END IF;
  IF v_payment.status <> 'PENDING'
     OR v_payment.razorpay_order_id IS NOT NULL
     OR COALESCE(v_payment.reservation_expires_at, v_payment.created_at + INTERVAL '2 minutes') <= NOW() THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This checkout reservation is no longer live. Please start checkout again.'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payments
  SET razorpay_order_id = p_razorpay_order_id,
      reservation_expires_at = NOW() + INTERVAL '30 minutes',
      updated_at = NOW()
  WHERE id = p_payment_id
  RETURNING * INTO v_payment;

  RETURN to_jsonb(v_payment);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_release_razorpay_checkout(
  p_payment_id UUID,
  p_reason TEXT DEFAULT 'Razorpay order creation failed'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
BEGIN
  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Payment order record not found.' USING ERRCODE = 'P0001';
  END IF;

  IF v_payment.status = 'PENDING' AND v_payment.razorpay_order_id IS NULL THEN
    UPDATE public.payments
    SET status = 'FAILED',
        failure_reason = COALESCE(NULLIF(p_reason, ''), 'Razorpay order creation failed'),
        updated_at = NOW()
    WHERE id = p_payment_id
    RETURNING * INTO v_payment;
  END IF;

  RETURN to_jsonb(v_payment);
END;
$$;

-- Replaces the 00004 version with overpayment guards and participant-level
-- superseding. Capture pre-checks the same balances so an over-collecting
-- capture can be recorded exceptionally instead of rolling back here.
CREATE OR REPLACE FUNCTION public.internal_reconcile_payment_success(
  p_order_id UUID,
  p_restaurant_id UUID,
  p_split_participant_id UUID,
  p_amount_paise INT,
  p_method payment_method
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_part public.split_participants%ROWTYPE;
  v_split public.bill_splits%ROWTYPE;
  v_next_paid INT;
  v_part_paid BOOLEAN;
  v_all_settled BOOLEAN;
  v_any_paid BOOLEAN;
  v_order public.orders%ROWTYPE;
  v_total_paid INT;
BEGIN
  IF p_split_participant_id IS NOT NULL THEN
    SELECT * INTO v_part
    FROM public.split_participants
    WHERE id = p_split_participant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RESTRO_ERR:404:Split participant not found.' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_split
    FROM public.bill_splits
    WHERE id = v_part.bill_split_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_part.restaurant_id <> p_restaurant_id
       OR v_split.restaurant_id <> p_restaurant_id
       OR v_split.order_id <> p_order_id THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:This split participant does not belong to this order.'
        USING ERRCODE = 'P0001';
    END IF;

    v_next_paid := v_part.amount_paid_paise + p_amount_paise;
    IF v_next_paid > v_part.amount_due_paise THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:Payment exceeds this participant share.'
        USING ERRCODE = 'P0001';
    END IF;
    v_part_paid := v_next_paid >= v_part.amount_due_paise;

    UPDATE public.split_participants
    SET amount_paid_paise = v_next_paid,
        payment_method = p_method,
        payment_status = CASE WHEN v_part_paid THEN 'SUCCESS'::payment_status ELSE 'PENDING'::payment_status END,
        updated_at = NOW()
    WHERE id = v_part.id;

    IF v_part_paid THEN
      UPDATE public.payments
      SET status = 'FAILED',
          failure_reason = 'Superseded by settled participant payment',
          updated_at = NOW()
      WHERE split_participant_id = v_part.id AND status = 'PENDING';
    END IF;

    SELECT
      bool_and(payment_status = 'SUCCESS'),
      bool_or(amount_paid_paise > 0)
    INTO v_all_settled, v_any_paid
    FROM public.split_participants
    WHERE bill_split_id = v_part.bill_split_id;

    UPDATE public.bill_splits
    SET status = CASE
          WHEN v_all_settled THEN 'SETTLED'::bill_split_status
          WHEN v_any_paid THEN 'PARTIALLY_PAID'::bill_split_status
          ELSE 'OPEN'::bill_split_status
        END,
        settled_at = CASE WHEN v_all_settled THEN NOW() ELSE NULL END,
        updated_at = NOW()
    WHERE id = v_part.bill_split_id;
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Order not found.' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(SUM(amount_paise), 0) INTO v_total_paid
  FROM public.payments
  WHERE order_id = v_order.id AND status = 'SUCCESS';

  IF v_total_paid > v_order.total_amount_paise THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Payment exceeds the order balance.' USING ERRCODE = 'P0001';
  END IF;

  IF v_total_paid >= v_order.total_amount_paise AND v_order.payment_status <> 'SUCCESS' THEN
    UPDATE public.orders
    SET payment_status = 'SUCCESS', updated_at = NOW()
    WHERE id = v_order.id;

    UPDATE public.payments
    SET status = 'FAILED', failure_reason = 'Superseded by settled payment', updated_at = NOW()
    WHERE order_id = v_order.id AND status = 'PENDING';
  END IF;
END;
$$;

-- Shared capture path for client verification and webhooks. The caller has
-- verified the provider signature and taken the advisory lock for the
-- provider payment id. Only a live PENDING attempt that still fits the
-- outstanding balance becomes SUCCESS.
CREATE OR REPLACE FUNCTION public.internal_capture_razorpay_payment(
  p_payment_id UUID,
  p_razorpay_payment_id TEXT,
  p_razorpay_signature TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_existing public.payments%ROWTYPE;
  v_part public.split_participants%ROWTYPE;
  v_split public.bill_splits%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_success_total INT;
  v_fits BOOLEAN := true;
  v_failed_refunds JSONB;
  v_order_id UUID;
BEGIN
  IF NULLIF(TRIM(p_razorpay_payment_id), '') IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Razorpay payment id is required.' USING ERRCODE = 'P0001';
  END IF;

  SELECT order_id INTO v_order_id
  FROM public.payments
  WHERE id = p_payment_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Payment order record not found.' USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('razorpay-checkout:' || v_order_id::text, 0));

  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  SELECT * INTO v_existing
  FROM public.payments
  WHERE razorpay_payment_id = p_razorpay_payment_id
  FOR UPDATE;

  IF FOUND AND v_existing.id <> v_payment.id THEN
    IF v_existing.order_id = v_payment.order_id
       AND v_existing.exceptional_capture_at IS NOT NULL THEN
      RETURN jsonb_build_object(
        'payment', to_jsonb(v_existing),
        'alreadyProcessed', true,
        'exceptionalCapture', true,
        'failedRefunds', '[]'::jsonb
      );
    END IF;
    RAISE EXCEPTION 'RESTRO_ERR:409:This Razorpay payment is already linked to another payment record.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_payment.status IN ('SUCCESS', 'PARTIALLY_REFUNDED', 'REFUNDED')
     AND v_payment.razorpay_payment_id = p_razorpay_payment_id THEN
    RETURN jsonb_build_object(
      'payment', to_jsonb(v_payment),
      'alreadyProcessed', true,
      'exceptionalCapture', v_payment.exceptional_capture_at IS NOT NULL,
      'failedRefunds', '[]'::jsonb
    );
  END IF;

  IF v_payment.exceptional_capture_at IS NOT NULL
     AND v_payment.razorpay_payment_id = p_razorpay_payment_id THEN
    RETURN jsonb_build_object(
      'payment', to_jsonb(v_payment),
      'alreadyProcessed', true,
      'exceptionalCapture', true,
      'failedRefunds', '[]'::jsonb
    );
  END IF;

  IF v_payment.split_participant_id IS NOT NULL THEN
    SELECT * INTO v_part
    FROM public.split_participants
    WHERE id = v_payment.split_participant_id
    FOR UPDATE;
    IF FOUND THEN
      SELECT * INTO v_split
      FROM public.bill_splits
      WHERE id = v_part.bill_split_id
      FOR UPDATE;
    END IF;
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = v_payment.order_id AND restaurant_id = v_payment.restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Order not found.' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(SUM(amount_paise), 0) INTO v_success_total
  FROM public.payments
  WHERE order_id = v_order.id AND status = 'SUCCESS';

  -- Expiry is enforced here, not only by the sweep in
  -- rpc_reserve_razorpay_checkout(): a delayed verification or webhook can
  -- arrive after the reservation expires but before any new checkout
  -- request, and that capture must be exceptional, never a normal success.
  v_fits := v_payment.status = 'PENDING'
    AND COALESCE(v_payment.reservation_expires_at,
                 v_payment.created_at + INTERVAL '30 minutes') > NOW()
    AND v_order.status <> 'CANCELLED'
    AND v_success_total + v_payment.amount_paise <= v_order.total_amount_paise;

  IF v_payment.split_participant_id IS NOT NULL THEN
    v_fits := v_fits
      AND v_part.id IS NOT NULL
      AND v_split.id IS NOT NULL
      AND v_part.restaurant_id = v_payment.restaurant_id
      AND v_split.restaurant_id = v_payment.restaurant_id
      AND v_split.order_id = v_payment.order_id
      AND v_split.status <> 'CANCELLED'
      AND v_part.amount_paid_paise + v_payment.amount_paise <= v_part.amount_due_paise;
  END IF;

  IF NOT v_fits THEN
    IF v_payment.status IN ('SUCCESS', 'PARTIALLY_REFUNDED', 'REFUNDED') THEN
      -- A second provider capture under an already settled checkout gets its
      -- own exceptional row. The provider order id stays on the original row
      -- because that column is unique; the reason carries it for staff.
      INSERT INTO public.payments (
        restaurant_id, order_id, split_participant_id, amount_paise, method,
        status, idempotency_key, razorpay_payment_id, razorpay_signature,
        confirmed_at, failure_reason, exceptional_capture_at
      ) VALUES (
        v_payment.restaurant_id, v_payment.order_id, v_payment.split_participant_id,
        v_payment.amount_paise, 'UPI', 'FAILED',
        'rzp_exceptional:' || p_razorpay_payment_id,
        p_razorpay_payment_id, p_razorpay_signature, NOW(),
        'Exceptional captured payment requires reconciliation or refund (Razorpay order '
          || COALESCE(v_payment.razorpay_order_id, 'unknown') || ')',
        NOW()
      )
      RETURNING * INTO v_payment;
    ELSE
      UPDATE public.payments
      SET status = 'FAILED',
          razorpay_payment_id = p_razorpay_payment_id,
          razorpay_signature = COALESCE(p_razorpay_signature, razorpay_signature),
          confirmed_at = NOW(),
          failure_reason = 'Exceptional captured payment requires reconciliation or refund',
          exceptional_capture_at = NOW(),
          updated_at = NOW()
      WHERE id = v_payment.id
      RETURNING * INTO v_payment;
    END IF;

    v_failed_refunds := public.internal_replay_razorpay_refund_events(v_payment.id);
    SELECT * INTO v_payment FROM public.payments WHERE id = v_payment.id;

    RETURN jsonb_build_object(
      'payment', to_jsonb(v_payment),
      'alreadyProcessed', false,
      'exceptionalCapture', true,
      'failedRefunds', v_failed_refunds
    );
  END IF;

  UPDATE public.payments
  SET status = 'SUCCESS',
      razorpay_payment_id = p_razorpay_payment_id,
      razorpay_signature = COALESCE(p_razorpay_signature, razorpay_signature),
      confirmed_at = NOW(),
      failure_reason = NULL,
      updated_at = NOW()
  WHERE id = v_payment.id
  RETURNING * INTO v_payment;

  PERFORM public.internal_reconcile_payment_success(
    v_payment.order_id,
    v_payment.restaurant_id,
    v_payment.split_participant_id,
    v_payment.amount_paise,
    'UPI'
  );

  v_failed_refunds := public.internal_replay_razorpay_refund_events(v_payment.id);
  SELECT * INTO v_payment FROM public.payments WHERE id = v_payment.id;

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_payment),
    'alreadyProcessed', false,
    'exceptionalCapture', false,
    'failedRefunds', v_failed_refunds
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_capture_razorpay_payment(
  p_payment_id UUID,
  p_razorpay_payment_id TEXT,
  p_razorpay_signature TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_razorpay_payment_id, 0));
  RETURN public.internal_capture_razorpay_payment(
    p_payment_id, p_razorpay_payment_id, p_razorpay_signature
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_process_razorpay_webhook(
  p_event_id TEXT,
  p_event_type TEXT,
  p_payload JSONB,
  p_razorpay_order_id TEXT DEFAULT NULL,
  p_razorpay_payment_id TEXT DEFAULT NULL,
  p_error_description TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_webhook_id UUID;
  v_payment public.payments%ROWTYPE;
  v_capture JSONB;
  v_reason TEXT;
BEGIN
  INSERT INTO public.payment_webhook_events (provider, event_id, event_type, payload, status)
  VALUES ('RAZORPAY', p_event_id, p_event_type, COALESCE(p_payload, '{}'::jsonb), 'PROCESSED')
  ON CONFLICT (event_id) DO NOTHING
  RETURNING id INTO v_webhook_id;

  IF v_webhook_id IS NULL THEN
    RETURN jsonb_build_object(
      'duplicate', true, 'orderId', NULL, 'failedAlert', NULL,
      'exceptionalCapture', false, 'failedRefunds', '[]'::jsonb
    );
  END IF;

  IF p_razorpay_order_id IS NULL OR p_razorpay_order_id = '' THEN
    RETURN jsonb_build_object(
      'duplicate', false, 'orderId', NULL, 'failedAlert', NULL,
      'exceptionalCapture', false, 'failedRefunds', '[]'::jsonb
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_razorpay_payment_id, 0));

  SELECT * INTO v_payment
  FROM public.payments
  WHERE razorpay_order_id = p_razorpay_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'duplicate', false, 'orderId', NULL, 'failedAlert', NULL,
      'exceptionalCapture', false, 'failedRefunds', '[]'::jsonb
    );
  END IF;

  UPDATE public.payment_webhook_events
  SET restaurant_id = v_payment.restaurant_id
  WHERE id = v_webhook_id;

  IF p_event_type IN ('payment.captured', 'order.paid') THEN
    IF NULLIF(TRIM(p_razorpay_payment_id), '') IS NULL THEN
      RETURN jsonb_build_object(
        'duplicate', false, 'orderId', v_payment.order_id, 'failedAlert', NULL,
        'exceptionalCapture', false, 'failedRefunds', '[]'::jsonb
      );
    END IF;

    v_capture := public.internal_capture_razorpay_payment(
      v_payment.id, p_razorpay_payment_id, NULL
    );

    RETURN jsonb_build_object(
      'duplicate', false,
      'orderId', v_payment.order_id,
      'failedAlert', CASE
        WHEN (v_capture ->> 'exceptionalCapture')::boolean
         AND NOT (v_capture ->> 'alreadyProcessed')::boolean
        THEN jsonb_build_object(
          'restaurantId', v_payment.restaurant_id,
          'orderId', v_payment.order_id,
          'reason', 'Exceptional captured Razorpay payment requires reconciliation or refund'
        )
        ELSE NULL
      END,
      'exceptionalCapture', (v_capture ->> 'exceptionalCapture')::boolean,
      'failedRefunds', COALESCE(v_capture -> 'failedRefunds', '[]'::jsonb)
    );
  END IF;

  IF p_event_type = 'payment.failed' THEN
    SELECT * INTO v_payment FROM public.payments WHERE id = v_payment.id FOR UPDATE;
  END IF;

  IF p_event_type = 'payment.failed' AND v_payment.status = 'PENDING' THEN
    v_reason := COALESCE(NULLIF(p_error_description, ''), 'Online payment failed');
    -- One failed provider attempt does not kill the Razorpay checkout. Keep
    -- the reservation live until its expiry so a retry in the same checkout
    -- can capture normally; do not claim the failed payment id, because the
    -- retry will arrive under a different one.
    UPDATE public.payments
    SET failure_reason = v_reason,
        updated_at = NOW()
    WHERE id = v_payment.id;

    RETURN jsonb_build_object(
      'duplicate', false,
      'orderId', v_payment.order_id,
      'failedAlert', jsonb_build_object(
        'restaurantId', v_payment.restaurant_id,
        'orderId', v_payment.order_id,
        'reason', v_reason
      ),
      'exceptionalCapture', false,
      'failedRefunds', '[]'::jsonb
    );
  END IF;

  RETURN jsonb_build_object(
    'duplicate', false, 'orderId', NULL, 'failedAlert', NULL,
    'exceptionalCapture', false, 'failedRefunds', '[]'::jsonb
  );
END;
$$;

-- Exceptional captures hold real provider money, so staff must be able to
-- refund them through the existing confirmed-refund workflow even though the
-- payment never became a normal SUCCESS.
CREATE OR REPLACE FUNCTION public.rpc_reserve_razorpay_refund(
  p_restaurant_id UUID,
  p_payment_id UUID,
  p_request_key UUID,
  p_amount_paise INT,
  p_reason TEXT,
  p_actor_user_id UUID,
  p_actor_member_id UUID,
  p_ip_address TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_refund public.payment_refunds%ROWTYPE;
  v_pending INT;
BEGIN
  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Payment record not found.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_refund
  FROM public.payment_refunds
  WHERE payment_id = p_payment_id AND request_key = p_request_key;

  IF FOUND THEN
    IF v_refund.amount_paise <> p_amount_paise THEN
      RAISE EXCEPTION 'RESTRO_ERR:409:This refund request was already used for a different amount.' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object('refund', to_jsonb(v_refund), 'created', false);
  END IF;

  IF v_payment.status NOT IN ('SUCCESS', 'PARTIALLY_REFUNDED')
     AND NOT (v_payment.status = 'FAILED' AND v_payment.exceptional_capture_at IS NOT NULL) THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Only successful or exceptional captured payments can be refunded.' USING ERRCODE = 'P0001';
  END IF;

  IF v_payment.razorpay_payment_id IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:This payment has no Razorpay payment reference to refund.' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payment_refunds
    WHERE payment_id = p_payment_id AND status = 'PENDING' AND provider_refund_id IS NULL
  ) THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:An earlier refund for this payment is still unconfirmed. Retry it before starting another.' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(SUM(amount_paise), 0) INTO v_pending
  FROM public.payment_refunds
  WHERE payment_id = p_payment_id AND status = 'PENDING';

  IF p_amount_paise > v_payment.amount_paise - v_payment.refunded_amount_paise - v_pending THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Refund amount exceeds remaining refundable balance.' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.payment_refunds (
    restaurant_id, payment_id, request_key, amount_paise, reason, actor_user_id, actor_member_id
  ) VALUES (
    p_restaurant_id, p_payment_id, p_request_key, p_amount_paise, p_reason, p_actor_user_id, p_actor_member_id
  )
  RETURNING * INTO v_refund;

  INSERT INTO public.staff_audit_logs (
    restaurant_id, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata, ip_address
  ) VALUES (
    p_restaurant_id,
    p_actor_user_id,
    p_actor_member_id,
    'PAYMENT_REFUND_REQUESTED',
    'payment',
    p_payment_id::text,
    jsonb_build_object(
      'refundId', v_refund.id,
      'amountPaise', p_amount_paise,
      'reason', p_reason,
      'nextStatus', v_refund.status
    ),
    p_ip_address
  );

  RETURN jsonb_build_object('refund', to_jsonb(v_refund), 'created', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.internal_apply_razorpay_refund_event(
  p_webhook_id UUID,
  p_razorpay_payment_id TEXT,
  p_provider_refund_id TEXT,
  p_amount_paise INT,
  p_status refund_status,
  p_reference TEXT,
  p_failure_reason TEXT
) RETURNS public.payment_refunds
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_refund public.payment_refunds%ROWTYPE;
BEGIN
  SELECT * INTO v_payment
  FROM public.payments
  WHERE razorpay_payment_id = p_razorpay_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE public.payment_webhook_events
  SET restaurant_id = v_payment.restaurant_id
  WHERE id = p_webhook_id;

  IF v_payment.status NOT IN ('SUCCESS', 'PARTIALLY_REFUNDED', 'REFUNDED')
     AND v_payment.exceptional_capture_at IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_refund
  FROM public.payment_refunds
  WHERE payment_id = v_payment.id AND provider_refund_id = p_provider_refund_id;

  IF NOT FOUND THEN
    SELECT * INTO v_refund
    FROM public.payment_refunds
    WHERE payment_id = v_payment.id
      AND id::text = p_reference
      AND provider_refund_id IS NULL
      AND amount_paise = p_amount_paise;
  END IF;

  IF v_refund.id IS NULL THEN
    IF p_amount_paise > v_payment.amount_paise - v_payment.refunded_amount_paise THEN
      RETURN NULL;
    END IF;

    INSERT INTO public.payment_refunds (restaurant_id, payment_id, amount_paise, reason)
    VALUES (v_payment.restaurant_id, v_payment.id, p_amount_paise, 'Refund issued from Razorpay')
    RETURNING * INTO v_refund;
  END IF;

  v_refund := public.internal_transition_refund(
    v_refund.id, p_status, p_provider_refund_id, p_failure_reason, 'webhook'
  );

  UPDATE public.payment_webhook_events
  SET status = 'PROCESSED', processed_at = clock_timestamp()
  WHERE id = p_webhook_id;

  RETURN v_refund;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_reserve_razorpay_checkout(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reserve_razorpay_checkout(UUID, UUID, UUID) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_attach_razorpay_checkout_order(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_attach_razorpay_checkout_order(UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_release_razorpay_checkout(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_release_razorpay_checkout(UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.internal_reconcile_payment_success(UUID, UUID, UUID, INT, payment_method) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.internal_reconcile_payment_success(UUID, UUID, UUID, INT, payment_method) TO service_role;

REVOKE ALL ON FUNCTION public.internal_capture_razorpay_payment(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.internal_capture_razorpay_payment(UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_capture_razorpay_payment(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_capture_razorpay_payment(UUID, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_process_razorpay_webhook(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_process_razorpay_webhook(TEXT, TEXT, JSONB, TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_reserve_razorpay_refund(UUID, UUID, UUID, INT, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reserve_razorpay_refund(UUID, UUID, UUID, INT, TEXT, UUID, UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.internal_apply_razorpay_refund_event(UUID, TEXT, TEXT, INT, refund_status, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.internal_apply_razorpay_refund_event(UUID, TEXT, TEXT, INT, refund_status, TEXT, TEXT) TO service_role;
