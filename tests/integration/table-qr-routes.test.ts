import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DomainError } from '@/lib/errors';
import { getEffectivePermissions, hasPermission, type MemberRole, type Permission } from '@/lib/permissions/rbac';
import { buildRestaurant, buildTable } from '../fixtures/factories';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  requireSupabaseDb: vi.fn(),
  getSupabaseDb: vi.fn(),
  getAuthenticatedUser: vi.fn(),
  getOrCreateGuestSessionId: vi.fn(),
  setDiningContextCookie: vi.fn(),
  checkRateLimit: vi.fn(),
  generateTableQrPngBuffer: vi.fn(),
  generateTableQrSvg: vi.fn(),
  generateAllTablesQrZipBuffer: vi.fn(),
  generatePrintableQrStickerSheetPdf: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: { status?: number; headers?: Record<string, string> }) {
      return new MockNextResponse(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

vi.mock('@/components/customer/TableQrEntryClient', () => ({
  TableQrEntryClient: () => null,
}));

vi.mock('@/lib/auth/session', () => {
  class AuthError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode = 401) {
      super(message);
      this.name = 'AuthError';
      this.statusCode = statusCode;
    }
  }
  return {
    AuthError,
    requireRestaurantAccess: mocks.requireRestaurantAccess,
    getAuthenticatedUser: mocks.getAuthenticatedUser,
    getOrCreateGuestSessionId: mocks.getOrCreateGuestSessionId,
    setDiningContextCookie: mocks.setDiningContextCookie,
    getDiningContextCookie: vi.fn(),
  };
});

vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  requireSupabaseDb: mocks.requireSupabaseDb,
  getSupabaseDb: mocks.getSupabaseDb,
}));

vi.mock('@/lib/security/rate-limit', () => ({
  RATE_LIMIT_POLICIES: { qrJoin: { name: 'table:qr-join', limit: 60, windowSeconds: 300 } },
  checkRateLimit: mocks.checkRateLimit,
  rateLimitResponse: vi.fn(() => new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 })),
}));

vi.mock('@/lib/qr', () => ({
  generateTableQrPngBuffer: mocks.generateTableQrPngBuffer,
  generateTableQrSvg: mocks.generateTableQrSvg,
  generateAllTablesQrZipBuffer: mocks.generateAllTablesQrZipBuffer,
  generatePrintableQrStickerSheetPdf: mocks.generatePrintableQrStickerSheetPdf,
}));

import { GET as getTables } from '@/app/api/tables/route';
import { POST as regenerateQr } from '@/app/api/tables/[tableId]/regenerate-qr/route';
import { POST as revokeQr } from '@/app/api/tables/[tableId]/revoke-qr/route';
import { GET as downloadTableQr } from '@/app/api/tables/[tableId]/qr/route';
import { GET as downloadQrBundle } from '@/app/api/tables/qr-bundle/route';
import { POST as joinTableQr } from '@/app/api/r/[restaurantSlug]/table/[qrToken]/join/route';
import RestaurantTableQrPage from '@/app/r/[restaurantSlug]/table/[qrToken]/page';
import { regenerateTableQrToken } from '@/services/tables';
import { AuthError } from '@/lib/auth/session';

function makeActor(role: MemberRole, restaurantId = 'rest-a', restaurantSlug = 'rest-a') {
  return {
    memberId: `member-${role.toLowerCase()}`,
    restaurantId,
    restaurantSlug,
    restaurantName: 'Test Bistro',
    userId: `user-${role.toLowerCase()}`,
    fullName: `Test ${role}`,
    email: `${role.toLowerCase()}@example.test`,
    role,
    status: 'ACTIVE',
    permissions: getEffectivePermissions(role, []),
    authMethod: 'SUPABASE' as const,
  };
}

function makeSelectQuery(rows: unknown[]) {
  const filters: Array<[string, string, unknown]> = [];
  const resolveRows = () =>
    rows.filter((row) => {
      const record = row as Record<string, unknown>;
      return filters.every(([op, col, val]) => {
        if (op === 'eq') return record[col] === val;
        if (op === 'is') return val === null ? record[col] == null : record[col] === val;
        if (op === 'not-is') return val === null ? record[col] != null : record[col] !== val;
        if (op === 'in') return Array.isArray(val) && val.includes(record[col]);
        return true;
      });
    });

  const q = {
    eq(col: string, val: unknown) {
      filters.push(['eq', col, val]);
      return q;
    },
    is(col: string, val: unknown) {
      filters.push(['is', col, val]);
      return q;
    },
    not(col: string, op: string, val: unknown) {
      if (op === 'is') filters.push(['not-is', col, val]);
      return q;
    },
    in(col: string, vals: unknown[]) {
      filters.push(['in', col, vals]);
      return q;
    },
    order() {
      return q;
    },
    maybeSingle: async () => ({ data: resolveRows()[0] ?? null, error: null }),
    returns: async () => ({ data: resolveRows(), error: null }),
  };
  return q;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkRateLimit.mockResolvedValue({ allowed: true });
  mocks.getAuthenticatedUser.mockResolvedValue(null);
  mocks.getOrCreateGuestSessionId.mockResolvedValue('guest-abc');
  mocks.setDiningContextCookie.mockResolvedValue(undefined);
  mocks.generateTableQrPngBuffer.mockResolvedValue(Buffer.from('png'));
  mocks.generateTableQrSvg.mockResolvedValue('<svg/>');
  mocks.generateAllTablesQrZipBuffer.mockResolvedValue(Buffer.from('PK'));
  mocks.generatePrintableQrStickerSheetPdf.mockResolvedValue(Buffer.from('%PDF-'));
});

describe('table QR routes & service security', () => {
  it('enforces 401 unauthenticated and 403 for WAITER/KITCHEN/CUSTOMER on regenerate-qr and revoke-qr', async () => {
    mocks.requireRestaurantAccess.mockRejectedValueOnce(new AuthError('Authentication required', 401));
    const unauth = await revokeQr(new Request('http://localhost/api/tables/t1/revoke-qr', { method: 'POST' }), {
      params: Promise.resolve({ tableId: 't1' }),
    });
    expect(unauth.status).toBe(401);

    for (const role of ['WAITER', 'KITCHEN', 'CUSTOMER'] as MemberRole[]) {
      mocks.requireRestaurantAccess.mockImplementationOnce(
        async (allowedRoles: MemberRole[], perm?: Permission) => {
          const actor = makeActor(role);
          if (!allowedRoles.includes(actor.role) || (perm && !hasPermission(actor.role, actor.permissions, perm))) {
            throw new AuthError(`Role ${role} forbidden`, 403);
          }
          return actor;
        }
      );
      const resRevoke = await revokeQr(
        new Request('http://localhost/api/tables/t1/revoke-qr', { method: 'POST' }),
        { params: Promise.resolve({ tableId: 't1' }) }
      );
      expect(resRevoke.status).toBe(403);

      mocks.requireRestaurantAccess.mockImplementationOnce(
        async (allowedRoles: MemberRole[], perm?: Permission) => {
          const actor = makeActor(role);
          if (!allowedRoles.includes(actor.role) || (perm && !hasPermission(actor.role, actor.permissions, perm))) {
            throw new AuthError(`Role ${role} forbidden`, 403);
          }
          return actor;
        }
      );
      const resRegen = await regenerateQr(
        new Request('http://localhost/api/tables/t1/regenerate-qr', { method: 'POST' }),
        { params: Promise.resolve({ tableId: 't1' }) }
      );
      expect(resRegen.status).toBe(403);
    }
  });

  it('redacts qrToken from GET /api/tables for WAITER and preserves it for OWNER/MANAGER', async () => {
    const tableRow = buildTable({ id: 't1', restaurant_id: 'rest-a', qr_token: 'secret-qr-token' });
    const fakeDb = {
      from: (tbl: string) => ({
        select: () => makeSelectQuery(tbl === 'restaurant_tables' ? [tableRow] : []),
      }),
    };
    mocks.requireSupabaseDb.mockReturnValue(fakeDb);

    mocks.requireRestaurantAccess.mockResolvedValueOnce(makeActor('WAITER'));
    const waiterRes = await getTables();
    const waiterBody = await waiterRes.json();
    expect(waiterRes.status).toBe(200);
    expect(waiterBody.tables[0].qrToken).toBeNull();

    mocks.requireRestaurantAccess.mockResolvedValueOnce(makeActor('MANAGER'));
    const managerRes = await getTables();
    const managerBody = await managerRes.json();
    expect(managerRes.status).toBe(200);
    expect(managerBody.tables[0].qrToken).toBe('secret-qr-token');
  });

  it('returns 409 when downloading QR for a revoked table and skips revoked tables in qr-bundle', async () => {
    const activeRow = buildTable({
      id: 't-active',
      restaurant_id: 'rest-a',
      table_number: 'A-1',
      qr_token: 'active-token',
      qr_revoked_at: null,
      is_active: true,
    });
    const revokedRow = buildTable({
      id: 't-revoked',
      restaurant_id: 'rest-a',
      table_number: 'A-2',
      qr_token: null,
      qr_revoked_at: '2026-01-01T00:00:00.000Z',
      is_active: true,
    });

    mocks.requireRestaurantAccess.mockResolvedValue(makeActor('MANAGER'));
    mocks.requireSupabaseDb.mockReturnValue({
      from: () => ({ select: () => makeSelectQuery([activeRow, revokedRow]) }),
    });

    const revokedDownload = await downloadTableQr(
      new Request('http://localhost/api/tables/t-revoked/qr?format=png'),
      { params: Promise.resolve({ tableId: 't-revoked' }) }
    );
    expect(revokedDownload.status).toBe(409);

    const bundleRes = await downloadQrBundle(
      new Request('http://localhost/api/tables/qr-bundle?format=zip')
    );
    expect(bundleRes.status).toBe(200);
    expect(mocks.generateAllTablesQrZipBuffer).toHaveBeenCalledTimes(1);
    expect(mocks.generateAllTablesQrZipBuffer.mock.calls[0][0].tables).toHaveLength(1);
    expect(mocks.generateAllTablesQrZipBuffer.mock.calls[0][0].tables[0].tableNumber).toBe('A-1');
  });

  it('retries regenerateTableQrToken on 23505 collision up to bounded limit', async () => {
    const seenTokens: string[] = [];
    const updatedRow = buildTable({ id: 't1', restaurant_id: 'rest-a', qr_token: 'tok-final' });

    const rpcMock = vi.fn(async (_fn: string, args: { p_new_qr_token: string }) => {
      seenTokens.push(args.p_new_qr_token);
      if (seenTokens.length < 3) {
        return { data: null, error: { code: '23505', message: 'duplicate key value' } };
      }
      return { data: { ...updatedRow, qr_token: args.p_new_qr_token }, error: null };
    });

    mocks.requireSupabaseDb.mockReturnValue({ rpc: rpcMock });

    const result = await regenerateTableQrToken(makeActor('OWNER'), 't1', '127.0.0.1');
    expect(rpcMock).toHaveBeenCalledTimes(3);
    expect(new Set(seenTokens).size).toBe(3);
    expect(result.qrToken).toBe(seenTokens[2]);

    const alwaysCollide = vi.fn(async () => ({
      data: null,
      error: { code: '23505', message: 'duplicate key value' },
    }));
    mocks.requireSupabaseDb.mockReturnValue({ rpc: alwaysCollide });

    await expect(regenerateTableQrToken(makeActor('OWNER'), 't1')).rejects.toMatchObject({
      name: 'DomainError',
      statusCode: 503,
    } satisfies Partial<DomainError>);
    expect(alwaysCollide).toHaveBeenCalledTimes(5);
  });

  it('ignores client-supplied tableId/restaurantId on POST .../join and returns unified error without internal IDs', async () => {
    const restRow = buildRestaurant({ id: 'secret-rest-id', slug: 'spice-bistro', is_active: true });
    const tableRow = buildTable({
      id: 'secret-table-id',
      restaurant_id: 'secret-rest-id',
      table_number: 'VIP-99',
      qr_token: 'real-active-token',
      qr_revoked_at: null,
      is_active: true,
    });
    const sessionRow = {
      id: 'sess-1',
      restaurant_id: 'secret-rest-id',
      table_id: 'secret-table-id',
      status: 'ACTIVE',
      opened_at: '2026-01-01T00:00:00.000Z',
      closed_at: null,
      closed_by: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const participantRow = {
      id: 'part-1',
      restaurant_id: 'secret-rest-id',
      table_session_id: 'sess-1',
      customer_id: null,
      guest_session_id: 'guest-abc',
      display_name: 'Alice',
      joined_at: '2026-01-01T00:00:00.000Z',
    };

    const rpcMock = vi.fn(async () => ({
      data: { session: sessionRow, participant: participantRow },
      error: null,
    }));

    mocks.requireSupabaseDb.mockReturnValue({
      from: (tbl: string) => ({
        select: () =>
          makeSelectQuery(tbl === 'restaurants' ? [restRow] : tbl === 'restaurant_tables' ? [tableRow] : []),
      }),
      rpc: rpcMock,
    });

    const validJoin = await joinTableQr(
      new Request(
        'http://localhost/api/r/spice-bistro/table/real-active-token/join?restaurantId=evil-rest&tableId=evil-table',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            displayName: 'Alice',
            restaurantId: 'evil-rest',
            tableId: 'evil-table',
          }),
        }
      ),
      { params: Promise.resolve({ restaurantSlug: 'spice-bistro', qrToken: 'real-active-token' }) }
    );
    expect(validJoin.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('rpc_resolve_table_qr_session', {
      p_restaurant_slug: 'spice-bistro',
      p_qr_token: 'real-active-token',
      p_customer_id: null,
      p_guest_session_id: 'guest-abc',
      p_display_name: 'Alice',
    });

    // Inactive table produces identical 404 message as unknown token, with zero internal IDs.
    const inactiveTable = { ...tableRow, is_active: false, qr_token: 'inactive-token' };
    mocks.requireSupabaseDb.mockReturnValue({
      from: (tbl: string) => ({
        select: () =>
          makeSelectQuery(tbl === 'restaurants' ? [restRow] : tbl === 'restaurant_tables' ? [inactiveTable] : []),
      }),
      rpc: rpcMock,
    });

    const inactiveRes = await joinTableQr(
      new Request('http://localhost/api/r/spice-bistro/table/inactive-token/join', { method: 'POST' }),
      { params: Promise.resolve({ restaurantSlug: 'spice-bistro', qrToken: 'inactive-token' }) }
    );
    const unknownRes = await joinTableQr(
      new Request('http://localhost/api/r/spice-bistro/table/does-not-exist/join', { method: 'POST' }),
      { params: Promise.resolve({ restaurantSlug: 'spice-bistro', qrToken: 'does-not-exist' }) }
    );

    expect(inactiveRes.status).toBe(404);
    expect(unknownRes.status).toBe(404);
    const inactiveBody = await inactiveRes.text();
    const unknownBody = await unknownRes.text();
    expect(inactiveBody).toBe(unknownBody);
    expect(inactiveBody).not.toContain('secret-table-id');
    expect(inactiveBody).not.toContain('secret-rest-id');
    expect(inactiveBody).not.toContain('VIP-99');
    expect(inactiveBody).not.toContain('inactive-token');
  });

  it('renders a unified inactive/revoked state on the public SSR page without leaking internal IDs or table details', async () => {
    const restRow = buildRestaurant({ id: 'secret-rest-id', slug: 'spice-bistro', is_active: true });
    const inactiveTable = buildTable({
      id: 'secret-table-id',
      restaurant_id: 'secret-rest-id',
      table_number: 'PRIVATE-7',
      qr_token: 'stale-token-xyz',
      is_active: false,
      qr_revoked_at: '2026-01-01T00:00:00.000Z',
    });

    mocks.getSupabaseDb.mockReturnValue({
      from: (tbl: string) => ({
        select: () =>
          makeSelectQuery(tbl === 'restaurants' ? [restRow] : tbl === 'restaurant_tables' ? [inactiveTable] : []),
      }),
    });

    const el = await RestaurantTableQrPage({
      params: Promise.resolve({ restaurantSlug: 'spice-bistro', qrToken: 'stale-token-xyz' }),
    });
    const html = renderToStaticMarkup(el);

    expect(html).toContain('QR code is invalid or inactive');
    expect(html).not.toContain('secret-table-id');
    expect(html).not.toContain('secret-rest-id');
    expect(html).not.toContain('PRIVATE-7');
    expect(html).not.toContain('stale-token-xyz');
  });
});
