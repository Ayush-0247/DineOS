import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  capture,
  one,
  paymentState,
  paymentWebhook,
  reserve,
  rows,
  rpc,
  seed,
  setupSchema,
  type Db,
  type Fixtures,
} from './setup';

let db: Db;
let pg: PGlite;
let fx: Fixtures;

async function pendingOrder(total = 1000) {
  return (
    await one(
      db,
      `INSERT INTO orders (restaurant_id, order_number, subtotal_paise, total_amount_paise, payment_status)
       VALUES ($1, $2, $3, $3, 'PENDING') RETURNING id`,
      [fx.restaurantId, Math.floor(Math.random() * 1_000_000_000), total]
    )
  ).id as string;
}

async function split(orderId: string, shares: number[]) {
  const splitId = (
    await one(
      db,
      `INSERT INTO bill_splits (restaurant_id, order_id, split_type, total_amount_paise, status)
       VALUES ($1, $2, 'CUSTOM', $3, 'OPEN') RETURNING id`,
      [fx.restaurantId, orderId, shares.reduce((sum, share) => sum + share, 0)]
    )
  ).id as string;
  const participants: string[] = [];
  for (const [index, share] of shares.entries()) {
    participants.push(
      (
        await one(
          db,
          `INSERT INTO split_participants
             (restaurant_id, bill_split_id, participant_name, amount_due_paise)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [fx.restaurantId, splitId, `Participant ${index + 1}`, share]
        )
      ).id
    );
  }
  return { splitId, participants };
}

const checkout = (orderId: string, participantId: string | null = null) =>
  rpc(db, 'rpc_reserve_razorpay_checkout', [fx.restaurantId, orderId, participantId]);

const attach = (paymentId: string, providerOrderId = `order_${randomUUID()}`) =>
  rpc(db, 'rpc_attach_razorpay_checkout_order', [paymentId, providerOrderId]);

beforeAll(async () => {
  pg = new PGlite({ extensions: { pgcrypto } });
  db = pg as unknown as Db;
  await setupSchema(db);
}, 60_000);

beforeEach(async () => {
  await pg.exec(`
    TRUNCATE payment_refunds, payment_webhook_events, payments,
             split_participants, bill_splits, orders, restaurant_members,
             profiles, restaurants, auth.users RESTART IDENTITY CASCADE;
  `);
  fx = await seed(db);
});

afterAll(async () => {
  await pg.close();
});

describe('Razorpay checkout reservations', () => {
  it('reuses one live full-order attempt instead of reserving twice', async () => {
    const orderId = await pendingOrder();
    const first = await checkout(orderId);
    await expect(checkout(orderId)).rejects.toThrow(/already being created/);

    const attached = await attach(first.payment.id, 'order_live_full');
    const repeated = await checkout(orderId);

    expect(attached.razorpay_order_id).toBe('order_live_full');
    expect(repeated).toMatchObject({ reused: true, payment: { id: first.payment.id } });
    expect(
      await one(db, "SELECT COUNT(*)::int AS n FROM payments WHERE order_id = $1 AND status = 'PENDING'", [orderId])
    ).toEqual({ n: 1 });
  });

  it('lets different split participants reserve shares that fit the order', async () => {
    const orderId = await pendingOrder();
    const { participants } = await split(orderId, [600, 400]);

    const first = await checkout(orderId, participants[0]);
    await attach(first.payment.id);
    const second = await checkout(orderId, participants[1]);
    await attach(second.payment.id);

    expect(first.payment.amount_paise).toBe(600);
    expect(second.payment.amount_paise).toBe(400);
    await expect(checkout(orderId)).rejects.toThrow(/Another checkout is already in progress/);
  });

  it('rejects a split checkout while a full-order attempt is live', async () => {
    const orderId = await pendingOrder();
    const { participants } = await split(orderId, [500, 500]);
    const full = await checkout(orderId);
    await attach(full.payment.id);

    await expect(checkout(orderId, participants[0])).rejects.toThrow(
      /Another checkout is already in progress/
    );
  });

  it('expires an abandoned attached checkout and allows a fresh attempt', async () => {
    const orderId = await pendingOrder();
    const first = await checkout(orderId);
    await attach(first.payment.id);
    await rows(
      db,
      "UPDATE payments SET reservation_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
      [first.payment.id]
    );

    const second = await checkout(orderId);

    expect(second.payment.id).not.toBe(first.payment.id);
    expect(
      await one(db, 'SELECT status, failure_reason FROM payments WHERE id = $1', [first.payment.id])
    ).toEqual({ status: 'FAILED', failure_reason: 'Checkout reservation expired' });
  });

  it('keeps a checkout live after payment.failed so the same checkout can retry', async () => {
    const orderId = await pendingOrder();
    const reservation = await checkout(orderId);
    await attach(reservation.payment.id, 'order_retry');
    const payment = {
      id: reservation.payment.id,
      orderId,
      rzpOrderId: 'order_retry',
      rzpPaymentId: 'pay_retry_success',
    };

    await paymentWebhook(db, { ...payment, rzpPaymentId: 'pay_first_failed' }, 'payment.failed');
    expect((await paymentState(db, payment)).status).toBe('PENDING');

    const captured = await capture(db, payment);
    expect(captured).toMatchObject({ exceptionalCapture: false, payment: { status: 'SUCCESS' } });
  });

  it('records a superseded capture exceptionally without settling totals', async () => {
    const orderId = await pendingOrder();
    const first = await checkout(orderId);
    await attach(first.payment.id, 'order_superseded');
    await rows(
      db,
      "UPDATE payments SET reservation_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
      [first.payment.id]
    );
    const second = await checkout(orderId);
    await attach(second.payment.id, 'order_winner');
    await capture(db, {
      id: second.payment.id,
      orderId,
      rzpOrderId: 'order_winner',
      rzpPaymentId: 'pay_winner',
    });

    const late = await capture(db, {
      id: first.payment.id,
      orderId,
      rzpOrderId: 'order_superseded',
      rzpPaymentId: 'pay_late',
    });

    expect(late).toMatchObject({
      exceptionalCapture: true,
      payment: { status: 'FAILED', razorpay_payment_id: 'pay_late' },
    });
    expect(late.payment.exceptional_capture_at).not.toBeNull();
    expect(
      await one(
        db,
        "SELECT COALESCE(SUM(amount_paise), 0)::int AS total FROM payments WHERE order_id = $1 AND status = 'SUCCESS'",
        [orderId]
      )
    ).toEqual({ total: 1000 });

    const refund = await reserve(
      db,
      fx,
      { id: first.payment.id, orderId, rzpOrderId: 'order_superseded', rzpPaymentId: 'pay_late' },
      1000
    );
    expect(refund.created).toBe(true);
  });

  it('records an expired reservation capture exceptionally without another checkout', async () => {
    const orderId = await pendingOrder();
    const reservation = await checkout(orderId);
    await attach(reservation.payment.id, 'order_expired_capture');
    await rows(
      db,
      "UPDATE payments SET reservation_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
      [reservation.payment.id]
    );

    const outcome = await capture(db, {
      id: reservation.payment.id,
      orderId,
      rzpOrderId: 'order_expired_capture',
      rzpPaymentId: 'pay_expired_capture',
    });

    expect(outcome).toMatchObject({
      exceptionalCapture: true,
      payment: { status: 'FAILED', razorpay_payment_id: 'pay_expired_capture' },
    });
    expect(outcome.payment.exceptional_capture_at).not.toBeNull();
    expect(
      await one(db, 'SELECT payment_status FROM orders WHERE id = $1', [orderId])
    ).toEqual({ payment_status: 'PENDING' });
    expect(
      await one(
        db,
        "SELECT COALESCE(SUM(amount_paise), 0)::int AS total FROM payments WHERE order_id = $1 AND status = 'SUCCESS'",
        [orderId]
      )
    ).toEqual({ total: 0 });
  });

  it('does not promote a FAILED attempt even when balance remains', async () => {
    const orderId = await pendingOrder();
    const payment = await fx.payment({ orderId, status: 'FAILED', linked: false });

    const outcome = await capture(db, payment);

    expect(outcome).toMatchObject({ exceptionalCapture: true, payment: { status: 'FAILED' } });
    expect(
      await one(db, 'SELECT payment_status FROM orders WHERE id = $1', [orderId])
    ).toEqual({ payment_status: 'PENDING' });
  });

  it('records a second capture under a settled checkout as a separate exception', async () => {
    const orderId = await pendingOrder();
    const reservation = await checkout(orderId);
    await attach(reservation.payment.id, 'order_settled');
    const payment = {
      id: reservation.payment.id,
      orderId,
      rzpOrderId: 'order_settled',
      rzpPaymentId: 'pay_first_capture',
    };
    await capture(db, payment);

    const second = await capture(db, { ...payment, rzpPaymentId: 'pay_second_capture' });

    expect(second).toMatchObject({
      exceptionalCapture: true,
      payment: { status: 'FAILED', razorpay_payment_id: 'pay_second_capture' },
    });
    expect(second.payment.id).not.toBe(payment.id);
  });
});
