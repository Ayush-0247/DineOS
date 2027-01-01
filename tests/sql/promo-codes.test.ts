import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, rows, rpc, type Db } from './setup';

const BOOTSTRAP = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
END $$;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, raw_user_meta_data JSONB);
CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql
  AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN,
  file_size_limit BIGINT, allowed_mime_types TEXT[]);
CREATE TABLE storage.objects (id UUID, bucket_id TEXT, name TEXT, owner UUID);
`;

const MIGRATIONS = [
  '00002_restroos_production_schema_and_rls.sql',
  '00003_supabase_rpc_functions.sql',
  '00011_order_submission_idempotency.sql',
  '00016_configurable_pricing_rules.sql',
  '00033_promo_codes.sql',
  // Re-run to verify idempotency.
  '00033_promo_codes.sql',
];

async function setupPromoSchema(db: Db) {
  await db.exec(BOOTSTRAP);
  for (const file of MIGRATIONS) {
    await db.exec(readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8'));
  }
}

async function seedTenant(db: Db) {
  const restaurantId: string = (
    await one(
      db,
      "INSERT INTO restaurants (slug, name, address, phone) VALUES ($1, 'Promo Cafe', 'Main St', '1234567890') RETURNING id",
      [randomUUID()]
    )
  ).id;
  const tableId: string = (
    await one(
      db,
      "INSERT INTO restaurant_tables (restaurant_id, table_number, qr_token) VALUES ($1, 'T1', $2) RETURNING id",
      [restaurantId, randomUUID()]
    )
  ).id;
  const sessionId: string = (
    await one(
      db,
      "INSERT INTO table_sessions (restaurant_id, table_id, status) VALUES ($1, $2, 'ACTIVE') RETURNING id",
      [restaurantId, tableId]
    )
  ).id;
  const categoryId: string = (
    await one(
      db,
      "INSERT INTO menu_categories (restaurant_id, name) VALUES ($1, 'Mains') RETURNING id",
      [restaurantId]
    )
  ).id;
  const menuItemId: string = (
    await one(
      db,
      "INSERT INTO menu_items (restaurant_id, category_id, name, price_paise) VALUES ($1, $2, 'Pasta', 10000) RETURNING id",
      [restaurantId, categoryId]
    )
  ).id;
  return { restaurantId, tableId, sessionId, menuItemId };
}

async function createCustomer(db: Db) {
  const id = randomUUID();
  await rows(db, 'INSERT INTO auth.users (id) VALUES ($1)', [id]);
  await rows(db, 'INSERT INTO profiles (id) VALUES ($1)', [id]);
  return id;
}

function placeOrderWithPromo(
  db: Db,
  params: {
    restaurantId: string;
    tableId: string;
    sessionId: string;
    menuItemId: string;
    customerId: string | null;
    guestSessionId?: string | null;
    promoCode: string | null;
    subtotalPaise?: number;
    discountPaise?: number;
    idempotencyKey?: string | null;
    payloadHash?: string | null;
  }
) {
  const subtotal = params.subtotalPaise ?? 10000;
  const discount = params.discountPaise ?? 1000;
  const total = subtotal - discount;
  return rpc(db, 'rpc_place_customer_order_with_promo', [
    params.restaurantId,
    params.tableId,
    params.sessionId,
    params.customerId,
    params.guestSessionId ?? null,
    'PLACED',
    subtotal,
    0,
    0,
    discount,
    total,
    'CASH',
    null,
    JSON.stringify([
      {
        menuItemId: params.menuItemId,
        itemNameSnapshot: 'Pasta',
        quantity: 1,
        unitPriceSnapshotPaise: subtotal,
        customizations: [],
        specialInstructions: null,
        totalPricePaise: subtotal,
      },
    ]),
    JSON.stringify({
      serviceCharge: { ratePercent: 0, appliesAfterDiscount: true, amountPaise: 0 },
      discount: { id: 'rule-1', label: 'Promo', type: 'FIXED', value: discount, amountPaise: discount },
      promo: params.promoCode
        ? {
            code: params.promoCode,
            discountRuleId: 'rule-1',
            discountRuleLabel: 'Promo',
            discountType: 'FIXED',
            discountValue: discount,
            discountAmountPaise: discount,
          }
        : null,
      rounding: 'NEAREST_PAISE',
    }),
    params.promoCode,
    params.idempotencyKey ?? null,
    params.payloadHash ?? null,
    86400,
  ]);
}

const db = new PGlite({ extensions: { pgcrypto } });
let tenantA: Awaited<ReturnType<typeof seedTenant>>;
let tenantB: Awaited<ReturnType<typeof seedTenant>>;

beforeAll(async () => {
  await setupPromoSchema(db);
  tenantA = await seedTenant(db);
  tenantB = await seedTenant(db);
}, 60_000);

afterAll(() => db.close());

describe('00033_promo_codes SQL integration', () => {
  it('enforces global & per-customer limits, snapshots immutability, and idempotent replay', async () => {
    const cust1 = await createCustomer(db);
    const cust2 = await createCustomer(db);
    const promoId: string = (
      await one(
        db,
        `INSERT INTO promo_codes (restaurant_id, code, discount_rule_id, global_usage_limit, per_customer_usage_limit)
         VALUES ($1, 'SAVE10', 'rule-1', 2, 1) RETURNING id`,
        [tenantA.restaurantId]
      )
    ).id;

    // Customer 1 redeems once (succeeds)
    const first = await placeOrderWithPromo(db, {
      ...tenantA,
      customerId: cust1,
      promoCode: 'save10',
      idempotencyKey: 'idem-key-0001',
      payloadHash: 'hash-0001',
    });
    expect(first.idempotentReplay).toBe(false);
    expect(first.order.pricing_snapshot.promo.code).toBe('SAVE10');
    expect(first.order.pricing_snapshot.promo.promoCodeId).toBe(promoId);

    // Customer 1 tries again with a new key -> blocked by per-customer limit
    await expect(
      placeOrderWithPromo(db, { ...tenantA, customerId: cust1, promoCode: 'SAVE10' })
    ).rejects.toThrow('RESTRO_ERR:409:You have reached the usage limit for this promo code.');

    // Tenant B cannot redeem Tenant A's promo code
    await expect(
      placeOrderWithPromo(db, { ...tenantB, customerId: cust2, promoCode: 'SAVE10' })
    ).rejects.toThrow('RESTRO_ERR:400:Invalid promo code.');

    // Customer 2 takes the 2nd (final) global slot
    const second = await placeOrderWithPromo(db, {
      ...tenantA,
      customerId: cust2,
      promoCode: 'SAVE10',
      idempotencyKey: 'idem-key-0002',
      payloadHash: 'hash-0002',
    });
    expect(second.idempotentReplay).toBe(false);

    // Replay of Customer 2's exact submission returns the original order despite exhausted pool!
    const replay = await placeOrderWithPromo(db, {
      ...tenantA,
      customerId: cust2,
      promoCode: 'SAVE10',
      idempotencyKey: 'idem-key-0002',
      payloadHash: 'hash-0002',
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.order.id).toBe(second.order.id);

    // A 3rd customer cannot redeem -> global limit exhausted
    const cust3 = await createCustomer(db);
    await expect(
      placeOrderWithPromo(db, { ...tenantA, customerId: cust3, promoCode: 'SAVE10' })
    ).rejects.toThrow('RESTRO_ERR:409:This promo code has been fully redeemed.');

    // Redemption snapshot is immutable
    await expect(
      rows(
        db,
        `UPDATE promo_code_redemptions SET discount_amount_paise = 9999 WHERE order_id = $1`,
        [first.order.id]
      )
    ).rejects.toThrow('Promo redemption snapshots are immutable.');

    // Order pricing snapshot is immutable
    await expect(
      rows(
        db,
        `UPDATE orders SET pricing_snapshot = '{}'::jsonb WHERE id = $1`,
        [first.order.id]
      )
    ).rejects.toThrow('Order pricing snapshots are immutable.');
  });

  it('releases redemption on unpaid cancel only and never double-decrements', async () => {
    const cust1 = await createCustomer(db);
    const cust2 = await createCustomer(db);
    const promoId: string = (
      await one(
        db,
        `INSERT INTO promo_codes (restaurant_id, code, discount_rule_id, global_usage_limit, per_customer_usage_limit)
         VALUES ($1, 'CANCELTEST', 'rule-1', 1, 1) RETURNING id`,
        [tenantA.restaurantId]
      )
    ).id;

    const placed = await placeOrderWithPromo(db, {
      ...tenantA,
      customerId: cust1,
      promoCode: 'CANCELTEST',
    });
    expect((await one(db, 'SELECT usage_count FROM promo_codes WHERE id = $1', [promoId])).usage_count).toBe(1);

    // Unpaid cancel releases the redemption and decrements usage_count.
    await rows(db, "UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [placed.order.id]);
    expect((await one(db, 'SELECT usage_count FROM promo_codes WHERE id = $1', [promoId])).usage_count).toBe(0);
    expect(
      (await one(db, 'SELECT status, release_reason FROM promo_code_redemptions WHERE order_id = $1', [placed.order.id]))
    ).toEqual({ status: 'RELEASED', release_reason: 'ORDER_CANCELLED' });

    // Customer 2 can now claim the released slot and settle it.
    const settled = await placeOrderWithPromo(db, {
      ...tenantA,
      customerId: cust2,
      promoCode: 'CANCELTEST',
    });
    await rows(db, "UPDATE orders SET payment_status = 'SUCCESS' WHERE id = $1", [settled.order.id]);
    await rows(db, "UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [settled.order.id]);

    // Paid cancellation keeps redemption CONSUMED and usage_count = 1.
    expect((await one(db, 'SELECT usage_count FROM promo_codes WHERE id = $1', [promoId])).usage_count).toBe(1);
    expect(
      (await one(db, 'SELECT status FROM promo_code_redemptions WHERE order_id = $1', [settled.order.id])).status
    ).toBe('CONSUMED');

    // Original order snapshot remains intact.
    const snap = (await one(db, 'SELECT pricing_snapshot FROM orders WHERE id = $1', [placed.order.id])).pricing_snapshot;
    expect(snap.promo.code).toBe('CANCELTEST');
  });

  it('denies anon and authenticated roles direct table and RPC access', async () => {
    await expect(
      db.exec(`SET ROLE authenticated; SELECT * FROM public.promo_codes;`)
    ).rejects.toThrow(/permission denied/);
    await db.exec('RESET ROLE;');

    await expect(
      db.exec(`SET ROLE anon; SELECT * FROM public.promo_code_redemptions;`)
    ).rejects.toThrow(/permission denied/);
    await db.exec('RESET ROLE;');

    await expect(
      db.exec(
        `SET ROLE authenticated; SELECT public.rpc_place_customer_order_with_promo(
          '00000000-0000-0000-0000-000000000000'::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid,
          '00000000-0000-0000-0000-000000000000'::uuid,
          NULL, NULL, 'PLACED'::order_status, 1000, 0, 0, 0, 1000,
          'CASH'::payment_method, NULL, '[]'::jsonb, '{}'::jsonb, 'TEST', NULL, NULL, 86400
        );`
      )
    ).rejects.toThrow(/permission denied/);
    await db.exec('RESET ROLE;');
  });
});
