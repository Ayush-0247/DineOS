import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, rows, type Db } from './setup';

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
  '00015_staff_audit_logs_owner_read.sql',
  '00034_table_qr_lifecycle.sql',
  // Re-run to verify migration idempotency.
  '00034_table_qr_lifecycle.sql',
];

async function setupQrSchema(targetDb: Db) {
  await targetDb.exec(BOOTSTRAP);
  for (const file of MIGRATIONS) {
    await targetDb.exec(
      readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8')
    );
  }
}

interface TenantSeed {
  restaurantId: string;
  slug: string;
  ownerUserId: string;
  ownerMemberId: string;
  managerUserId: string;
  managerMemberId: string;
  waiterUserId: string;
  waiterMemberId: string;
  tableId: string;
  tableNumber: string;
  qrToken: string;
}

async function seedTenant(targetDb: Db, label: string): Promise<TenantSeed> {
  const slug = `qr-test-${label}-${randomUUID().slice(0, 8)}`;
  const restaurantId = (
    await one(
      targetDb,
      `INSERT INTO public.restaurants (slug, name, address, phone, is_active)
       VALUES ($1, $2, '123 Test St', '9999999999', true) RETURNING id`,
      [slug, `Restaurant ${label}`]
    )
  ).id as string;

  const createMember = async (role: 'OWNER' | 'MANAGER' | 'WAITER') => {
    const userId = randomUUID();
    await rows(targetDb, 'INSERT INTO auth.users (id) VALUES ($1)', [userId]);
    await rows(targetDb, 'INSERT INTO public.profiles (id, full_name) VALUES ($1, $2)', [
      userId,
      `${label} ${role}`,
    ]);
    const memberId = (
      await one(
        targetDb,
        `INSERT INTO public.restaurant_members (restaurant_id, user_id, role, status)
         VALUES ($1, $2, $3::member_role, 'ACTIVE') RETURNING id`,
        [restaurantId, userId, role]
      )
    ).id as string;
    return { userId, memberId };
  };

  const owner = await createMember('OWNER');
  const manager = await createMember('MANAGER');
  const waiter = await createMember('WAITER');

  const tableNumber = `T-${label}`;
  const qrToken = `tok_${label}_${randomUUID().replaceAll('-', '')}`;
  const tableId = (
    await one(
      targetDb,
      `INSERT INTO public.restaurant_tables (restaurant_id, table_number, section, capacity, qr_token, is_active)
       VALUES ($1, $2, 'Main', 4, $3, true) RETURNING id`,
      [restaurantId, tableNumber, qrToken]
    )
  ).id as string;

  return {
    restaurantId,
    slug,
    ownerUserId: owner.userId,
    ownerMemberId: owner.memberId,
    managerUserId: manager.userId,
    managerMemberId: manager.memberId,
    waiterUserId: waiter.userId,
    waiterMemberId: waiter.memberId,
    tableId,
    tableNumber,
    qrToken,
  };
}

const db = new PGlite({ extensions: { pgcrypto } });
let tenantA: TenantSeed;
let tenantB: TenantSeed;

beforeAll(async () => {
  await setupQrSchema(db);
  tenantA = await seedTenant(db, 'a');
  tenantB = await seedTenant(db, 'b');
}, 60_000);

afterAll(async () => {
  await db.close();
});

describe('00034_table_qr_lifecycle (PGlite)', () => {
  it('restricts QR lifecycle RPCs strictly to service_role and removes the old 5-arg resolve signature', async () => {
    const signatures = [
      'public.rpc_resolve_table_qr_session(text, text, uuid, text, text)',
      'public.rpc_rotate_table_qr_token(uuid, uuid, uuid, uuid, text, text)',
      'public.rpc_revoke_table_qr_token(uuid, uuid, uuid, uuid, text)',
    ];

    for (const sig of signatures) {
      const privs = await one(
        db,
        `SELECT
           has_function_privilege('anon', $1, 'EXECUTE') AS anon_exec,
           has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_exec,
           has_function_privilege('service_role', $1, 'EXECUTE') AS service_exec`,
        [sig]
      );
      expect(privs).toEqual({
        anon_exec: false,
        auth_exec: false,
        service_exec: true,
      });
    }

    const legacy = await one(
      db,
      `SELECT to_regprocedure('public.rpc_resolve_table_qr_session(uuid, uuid, uuid, text, text)') AS fn`
    );
    expect(legacy.fn).toBeNull();
  });

  it('enforces CHECK constraint and partial unique index on restaurant_tables.qr_token', async () => {
    // Active row with NULL qr_token rejected
    await expect(
      rows(
        db,
        `INSERT INTO public.restaurant_tables (restaurant_id, table_number, qr_token, qr_revoked_at)
         VALUES ($1, 'BAD-1', NULL, NULL)`,
        [tenantA.restaurantId]
      )
    ).rejects.toThrow(/chk_restaurant_tables_qr_lifecycle/);

    // Revoked row with non-NULL qr_token rejected
    await expect(
      rows(
        db,
        `INSERT INTO public.restaurant_tables (restaurant_id, table_number, qr_token, qr_revoked_at)
         VALUES ($1, 'BAD-2', $2, NOW())`,
        [tenantA.restaurantId, `tok_${randomUUID()}`]
      )
    ).rejects.toThrow(/chk_restaurant_tables_qr_lifecycle/);

    // Blank / whitespace qr_token rejected
    await expect(
      rows(
        db,
        `INSERT INTO public.restaurant_tables (restaurant_id, table_number, qr_token, qr_revoked_at)
         VALUES ($1, 'BAD-3', '   ', NULL)`,
        [tenantA.restaurantId]
      )
    ).rejects.toThrow(/chk_restaurant_tables_qr_lifecycle/);

    // Duplicate non-null qr_token rejected with 23505
    await expect(
      rows(
        db,
        `INSERT INTO public.restaurant_tables (restaurant_id, table_number, qr_token)
         VALUES ($1, 'DUP-1', $2)`,
        [tenantA.restaurantId, tenantA.qrToken]
      )
    ).rejects.toMatchObject({ code: '23505' });

    // Multiple revoked rows with NULL qr_token are allowed by partial unique index
    const rev1 = await one(
      db,
      `INSERT INTO public.restaurant_tables (restaurant_id, table_number, qr_token, qr_revoked_at)
       VALUES ($1, 'REV-1', NULL, NOW()) RETURNING id`,
      [tenantA.restaurantId]
    );
    const rev2 = await one(
      db,
      `INSERT INTO public.restaurant_tables (restaurant_id, table_number, qr_token, qr_revoked_at)
       VALUES ($1, 'REV-2', NULL, NOW()) RETURNING id`,
      [tenantA.restaurantId]
    );
    expect(rev1.id).not.toBe(rev2.id);
  });

  it('rotates immediately, invalidates old token, preserves sessions/orders/receipts, and writes secret-free audit logs', async () => {
    const t = await seedTenant(db, 'rot');
    const oldToken = t.qrToken;

    // Open a session, order, and receipt on the table before rotation.
    const joined = await one(
      db,
      `SELECT public.rpc_resolve_table_qr_session($1, $2, NULL, 'guest-1', 'Alice') AS result`,
      [t.slug, oldToken]
    );
    const sessionId = joined.result.session.id as string;

    const orderId = (
      await one(
        db,
        `INSERT INTO public.orders (restaurant_id, table_id, table_session_id, order_number, subtotal_paise, total_amount_paise, payment_status)
         VALUES ($1, $2, $3, 1, 5000, 5000, 'SUCCESS') RETURNING id`,
        [t.restaurantId, t.tableId, sessionId]
      )
    ).id as string;

    const receiptId = (
      await one(
        db,
        `INSERT INTO public.receipts (restaurant_id, order_id, receipt_number, snapshot_data)
         VALUES ($1, $2, 'RCP-QR-1', '{"total":5000}'::jsonb) RETURNING id`,
        [t.restaurantId, orderId]
      )
    ).id as string;

    // Rotate via MANAGER.
    const newToken = `tok_new_${randomUUID().replaceAll('-', '')}`;
    const rotated = await one(
      db,
      `SELECT public.rpc_rotate_table_qr_token($1, $2, $3, $4, $5, '127.0.0.1') AS result`,
      [t.restaurantId, t.managerUserId, t.managerMemberId, t.tableId, newToken]
    );
    expect(rotated.result.qr_token).toBe(newToken);
    expect(rotated.result.qr_rotated_by).toBe(t.managerUserId);
    expect(rotated.result.qr_rotated_at).toBeTruthy();
    expect(rotated.result.qr_revoked_at).toBeNull();
    expect(rotated.result.qr_revoked_by).toBeNull();

    // Old token is rejected immediately; new token resolves the same session.
    await expect(
      one(
        db,
        `SELECT public.rpc_resolve_table_qr_session($1, $2, NULL, 'guest-2', 'Bob') AS result`,
        [t.slug, oldToken]
      )
    ).rejects.toThrow(/RESTRO_ERR:404:Invalid or inactive table QR code\./);

    const rejoined = await one(
      db,
      `SELECT public.rpc_resolve_table_qr_session($1, $2, NULL, 'guest-2', 'Bob') AS result`,
      [t.slug, newToken]
    );
    expect(rejoined.result.session.id).toBe(sessionId);

    // Cross-tenant (restaurant A slug + restaurant B token) is rejected.
    await expect(
      one(
        db,
        `SELECT public.rpc_resolve_table_qr_session($1, $2, NULL, 'guest-x', 'Mallory') AS result`,
        [tenantA.slug, newToken]
      )
    ).rejects.toThrow(/RESTRO_ERR:404:Invalid or inactive table QR code\./);

    // Audit record exists with actor + previousState='active' and zero raw tokens.
    const logs = await rows(
      db,
      `SELECT action, actor_user_id, actor_member_id, entity_id, metadata
       FROM public.staff_audit_logs
       WHERE restaurant_id = $1 AND entity_id = $2`,
      [t.restaurantId, t.tableId]
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: 'TABLE_QR_REGENERATED',
      actor_user_id: t.managerUserId,
      actor_member_id: t.managerMemberId,
      entity_id: t.tableId,
      metadata: { tableNumber: t.tableNumber, previousState: 'active' },
    });
    const serialized = JSON.stringify(logs[0].metadata);
    expect(serialized).not.toContain(oldToken);
    expect(serialized).not.toContain(newToken);

    // Revoke the table QR token and verify idempotency + data preservation.
    const revoked1 = await one(
      db,
      `SELECT public.rpc_revoke_table_qr_token($1, $2, $3, $4, '127.0.0.1') AS result`,
      [t.restaurantId, t.ownerUserId, t.ownerMemberId, t.tableId]
    );
    expect(revoked1.result.qr_token).toBeNull();
    expect(revoked1.result.qr_revoked_at).toBeTruthy();
    expect(revoked1.result.qr_revoked_by).toBe(t.ownerUserId);

    // Repeat revoke preserves original timestamp/actor and writes no duplicate audit row.
    const revoked2 = await one(
      db,
      `SELECT public.rpc_revoke_table_qr_token($1, $2, $3, $4, '127.0.0.1') AS result`,
      [t.restaurantId, t.managerUserId, t.managerMemberId, t.tableId]
    );
    expect(revoked2.result.qr_revoked_at).toBe(revoked1.result.qr_revoked_at);
    expect(revoked2.result.qr_revoked_by).toBe(t.ownerUserId);

    // Revoked token cannot join.
    await expect(
      one(
        db,
        `SELECT public.rpc_resolve_table_qr_session($1, $2, NULL, 'guest-3', 'Eve') AS result`,
        [t.slug, newToken]
      )
    ).rejects.toThrow(/RESTRO_ERR:404:Invalid or inactive table QR code\./);

    // Historical session, order, receipt, and table identity remain intact.
    const preserved = await one(
      db,
      `SELECT
         t.id AS table_id, t.table_number,
         s.id AS session_id, s.status AS session_status,
         o.id AS order_id, r.id AS receipt_id
       FROM public.restaurant_tables t
       JOIN public.table_sessions s ON s.table_id = t.id
       JOIN public.orders o ON o.table_id = t.id AND o.table_session_id = s.id
       JOIN public.receipts r ON r.order_id = o.id
       WHERE t.id = $1`,
      [t.tableId]
    );
    expect(preserved).toEqual({
      table_id: t.tableId,
      table_number: t.tableNumber,
      session_id: sessionId,
      session_status: 'ACTIVE',
      order_id: orderId,
      receipt_id: receiptId,
    });

    // Re-issue after revoke clears revoked metadata and sets previousState='revoked'.
    const reissuedToken = `tok_reissue_${randomUUID().replaceAll('-', '')}`;
    const reissued = await one(
      db,
      `SELECT public.rpc_rotate_table_qr_token($1, $2, $3, $4, $5, '127.0.0.1') AS result`,
      [t.restaurantId, t.ownerUserId, t.ownerMemberId, t.tableId, reissuedToken]
    );
    expect(reissued.result.qr_token).toBe(reissuedToken);
    expect(reissued.result.qr_revoked_at).toBeNull();
    expect(reissued.result.qr_revoked_by).toBeNull();
    expect(reissued.result.qr_rotated_by).toBe(t.ownerUserId);

    const allLogs = await rows(
      db,
      `SELECT action, actor_user_id, metadata
       FROM public.staff_audit_logs
       WHERE restaurant_id = $1 AND entity_id = $2
       ORDER BY created_at ASC, id ASC`,
      [t.restaurantId, t.tableId]
    );
    expect(allLogs.map((l) => l.action)).toEqual([
      'TABLE_QR_REGENERATED',
      'TABLE_QR_REVOKED',
      'TABLE_QR_REGENERATED',
    ]);
    expect(allLogs[1].metadata).toEqual({ tableNumber: t.tableNumber });
    expect(allLogs[2].metadata).toEqual({
      tableNumber: t.tableNumber,
      previousState: 'revoked',
    });
    const allMeta = JSON.stringify(allLogs);
    expect(allMeta).not.toContain(oldToken);
    expect(allMeta).not.toContain(newToken);
    expect(allMeta).not.toContain(reissuedToken);
  });

  it('rejects cross-tenant and non-manager RPC calls for rotation and revocation', async () => {
    // Restaurant A manager targeting Restaurant B table with A's restaurant_id -> 404
    await expect(
      one(
        db,
        `SELECT public.rpc_rotate_table_qr_token($1, $2, $3, $4, $5, NULL) AS result`,
        [
          tenantA.restaurantId,
          tenantA.managerUserId,
          tenantA.managerMemberId,
          tenantB.tableId,
          `tok_cross_${randomUUID()}`,
        ]
      )
    ).rejects.toThrow(/RESTRO_ERR:404:/);

    await expect(
      one(
        db,
        `SELECT public.rpc_revoke_table_qr_token($1, $2, $3, $4, NULL) AS result`,
        [
          tenantA.restaurantId,
          tenantA.managerUserId,
          tenantA.managerMemberId,
          tenantB.tableId,
        ]
      )
    ).rejects.toThrow(/RESTRO_ERR:404:/);

    // Restaurant A manager passing Restaurant B's restaurant_id + table_id -> 403
    await expect(
      one(
        db,
        `SELECT public.rpc_rotate_table_qr_token($1, $2, $3, $4, $5, NULL) AS result`,
        [
          tenantB.restaurantId,
          tenantA.managerUserId,
          tenantA.managerMemberId,
          tenantB.tableId,
          `tok_cross_${randomUUID()}`,
        ]
      )
    ).rejects.toThrow(/RESTRO_ERR:403:/);

    // Waiter cannot rotate or revoke -> 403
    await expect(
      one(
        db,
        `SELECT public.rpc_rotate_table_qr_token($1, $2, $3, $4, $5, NULL) AS result`,
        [
          tenantA.restaurantId,
          tenantA.waiterUserId,
          tenantA.waiterMemberId,
          tenantA.tableId,
          `tok_waiter_${randomUUID()}`,
        ]
      )
    ).rejects.toThrow(/RESTRO_ERR:403:/);

    await expect(
      one(
        db,
        `SELECT public.rpc_revoke_table_qr_token($1, $2, $3, $4, NULL) AS result`,
        [
          tenantA.restaurantId,
          tenantA.waiterUserId,
          tenantA.waiterMemberId,
          tenantA.tableId,
        ]
      )
    ).rejects.toThrow(/RESTRO_ERR:403:/);

    // Duplicate token collision inside rpc_rotate_table_qr_token fails with 23505 without mutating row
    await expect(
      one(
        db,
        `SELECT public.rpc_rotate_table_qr_token($1, $2, $3, $4, $5, NULL) AS result`,
        [
          tenantA.restaurantId,
          tenantA.ownerUserId,
          tenantA.ownerMemberId,
          tenantA.tableId,
          tenantB.qrToken,
        ]
      )
    ).rejects.toMatchObject({ code: '23505' });

    const stillA = await one(
      db,
      `SELECT qr_token FROM public.restaurant_tables WHERE id = $1`,
      [tenantA.tableId]
    );
    expect(stillA.qr_token).toBe(tenantA.qrToken);
  });
});

