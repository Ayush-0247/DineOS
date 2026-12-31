import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = process.env.PROMO_TEST_DATABASE_URL;
const ALLOW_SETUP = process.env.PROMO_TEST_DATABASE_ALLOW_SETUP === 'true';

const describeWithPg = DATABASE_URL && ALLOW_SETUP ? describe : describe.skip;

const BOOTSTRAP = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY, email TEXT, raw_user_meta_data JSONB);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql
  AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN,
  file_size_limit BIGINT, allowed_mime_types TEXT[]);
CREATE TABLE IF NOT EXISTS storage.objects (id UUID, bucket_id TEXT, name TEXT, owner UUID);
`;

const MIGRATIONS = [
  '00002_restroos_production_schema_and_rls.sql',
  '00003_supabase_rpc_functions.sql',
  '00011_order_submission_idempotency.sql',
  '00016_configurable_pricing_rules.sql',
  '00033_promo_codes.sql',
];

describeWithPg('00033_promo_codes PostgreSQL concurrency', () => {
  const adminClient = new Client({ connectionString: DATABASE_URL });
  let restaurantId = '';
  let tableId = '';
  let sessionId = '';
  let menuItemId = '';
  let promoId = '';
  const customerIds: string[] = [];

  beforeAll(async () => {
    await adminClient.connect();
    await adminClient.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await adminClient.query(BOOTSTRAP);
    for (const file of MIGRATIONS) {
      const sql = readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8');
      await adminClient.query(sql);
    }

    restaurantId = (
      await adminClient.query(
        "INSERT INTO restaurants (slug, name, address, phone) VALUES ($1, 'Race Cafe', 'St', '1234567890') RETURNING id",
        [randomUUID()]
      )
    ).rows[0].id;
    tableId = (
      await adminClient.query(
        "INSERT INTO restaurant_tables (restaurant_id, table_number, qr_token) VALUES ($1, 'T1', $2) RETURNING id",
        [restaurantId, randomUUID()]
      )
    ).rows[0].id;
    sessionId = (
      await adminClient.query(
        "INSERT INTO table_sessions (restaurant_id, table_id, status) VALUES ($1, $2, 'ACTIVE') RETURNING id",
        [restaurantId, tableId]
      )
    ).rows[0].id;
    const categoryId = (
      await adminClient.query(
        "INSERT INTO menu_categories (restaurant_id, name) VALUES ($1, 'Mains') RETURNING id",
        [restaurantId]
      )
    ).rows[0].id;
    menuItemId = (
      await adminClient.query(
        "INSERT INTO menu_items (restaurant_id, category_id, name, price_paise) VALUES ($1, $2, 'Burger', 10000) RETURNING id",
        [restaurantId, categoryId]
      )
    ).rows[0].id;
    promoId = (
      await adminClient.query(
        `INSERT INTO promo_codes (restaurant_id, code, discount_rule_id, global_usage_limit, per_customer_usage_limit)
         VALUES ($1, 'RACE2', 'rule-1', 2, 1) RETURNING id`,
        [restaurantId]
      )
    ).rows[0].id;

    for (let i = 0; i < 6; i += 1) {
      const id = randomUUID();
      await adminClient.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
      await adminClient.query('INSERT INTO profiles (id) VALUES ($1)', [id]);
      customerIds.push(id);
    }
  }, 60_000);

  afterAll(async () => {
    await adminClient.end();
  });

  it('never exceeds global_usage_limit under concurrent checkouts', async () => {
    const workers = customerIds.map(async (customerId) => {
      const client = new Client({ connectionString: DATABASE_URL });
      await client.connect();
      try {
        await client.query(
          `SELECT public.rpc_place_customer_order_with_promo(
            $1, $2, $3, $4, NULL, 'PLACED', 10000, 0, 0, 1000, 9000, 'CASH', NULL,
            $5::jsonb, $6::jsonb, 'RACE2', NULL, NULL, 86400
          )`,
          [
            restaurantId,
            tableId,
            sessionId,
            customerId,
            JSON.stringify([
              {
                menuItemId,
                itemNameSnapshot: 'Burger',
                quantity: 1,
                unitPriceSnapshotPaise: 10000,
                customizations: [],
                specialInstructions: null,
                totalPricePaise: 10000,
              },
            ]),
            JSON.stringify({
              serviceCharge: { ratePercent: 0, appliesAfterDiscount: true, amountPaise: 0 },
              discount: { id: 'rule-1', label: 'Race', type: 'FIXED', value: 1000, amountPaise: 1000 },
              rounding: 'NEAREST_PAISE',
            }),
          ]
        );
        return 'ok';
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        await client.end();
      }
    });

    const outcomes = await Promise.all(workers);
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(2);
    expect(outcomes.filter((o) => o.includes('fully redeemed'))).toHaveLength(4);

    const promo = (await adminClient.query('SELECT usage_count FROM promo_codes WHERE id = $1', [promoId])).rows[0];
    expect(promo.usage_count).toBe(2);
  });

  it('never exceeds per_customer_usage_limit under concurrent checkouts from the same customer', async () => {
    const perCustomerPromoId: string = (
      await adminClient.query(
        `INSERT INTO promo_codes (restaurant_id, code, discount_rule_id, global_usage_limit, per_customer_usage_limit)
         VALUES ($1, 'ONCE1', 'rule-1', 10, 1) RETURNING id`,
        [restaurantId]
      )
    ).rows[0].id;
    const customerId = customerIds[0];

    const workers = Array.from({ length: 4 }, async (_, idx) => {
      const client = new Client({ connectionString: DATABASE_URL });
      await client.connect();
      try {
        await client.query(
          `SELECT public.rpc_place_customer_order_with_promo(
            $1, $2, $3, $4, NULL, 'PLACED', 10000, 0, 0, 1000, 9000, 'CASH', NULL,
            $5::jsonb, $6::jsonb, 'ONCE1', $7, $8, 86400
          )`,
          [
            restaurantId,
            tableId,
            sessionId,
            customerId,
            JSON.stringify([
              {
                menuItemId,
                itemNameSnapshot: 'Burger',
                quantity: 1,
                unitPriceSnapshotPaise: 10000,
                customizations: [],
                specialInstructions: null,
                totalPricePaise: 10000,
              },
            ]),
            JSON.stringify({
              serviceCharge: { ratePercent: 0, appliesAfterDiscount: true, amountPaise: 0 },
              discount: { id: 'rule-1', label: 'Once', type: 'FIXED', value: 1000, amountPaise: 1000 },
              rounding: 'NEAREST_PAISE',
            }),
            `once-idem-key-${idx}-abcd`,
            `once-hash-${idx}`,
          ]
        );
        return 'ok';
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        await client.end();
      }
    });

    const outcomes = await Promise.all(workers);
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(1);
    expect(outcomes.filter((o) => o.includes('usage limit for this promo code'))).toHaveLength(3);

    const promo = (
      await adminClient.query('SELECT usage_count FROM promo_codes WHERE id = $1', [perCustomerPromoId])
    ).rows[0];
    expect(promo.usage_count).toBe(1);
  });
});
