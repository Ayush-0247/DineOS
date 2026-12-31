import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getEffectivePermissions, type MemberRole } from '@/lib/permissions/rbac';
import { buildTable } from '../fixtures/factories';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  requireSupabaseDb: vi.fn(),
  listFloorAlerts: vi.fn(),
  getBoardNotificationPreferences: vi.fn(),
  listWorkflowNotificationEvents: vi.fn(),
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
  };
});

vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  requireSupabaseDb: mocks.requireSupabaseDb,
}));

vi.mock('@/services/alerts', () => ({
  createOrTouchAlert: vi.fn(),
  listFloorAlerts: mocks.listFloorAlerts,
  listKitchenStockAlerts: vi.fn(),
}));

vi.mock('@/services/notifications/preferences-data', () => ({
  getBoardNotificationPreferences: mocks.getBoardNotificationPreferences,
  listWorkflowNotificationEvents: mocks.listWorkflowNotificationEvents,
}));

import { AuthError } from '@/lib/auth/session';
import { GET as getStaffFloor } from '@/app/api/staff/floor/route';
import { getFloorOverview } from '@/services/orders';

function makeActor(role: MemberRole, restaurantId = 'rest-a') {
  return {
    memberId: `member-${role.toLowerCase()}`,
    restaurantId,
    restaurantSlug: restaurantId,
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

function makeFakeFloorDb(tableRows: unknown[], sessionRows: unknown[] = []) {
  const selectCalls: Array<{ table: string; columns: string }> = [];

  const db = {
    from: (table: string) => ({
      select: (columns = '*') => {
        selectCalls.push({ table, columns });
        const rows =
          table === 'restaurant_tables'
            ? tableRows
            : table === 'table_sessions'
              ? sessionRows
              : [];
        const query = {
          eq: () => query,
          in: () => query,
          order: () => query,
          returns: async () => ({ data: rows, error: null }),
        };
        return query;
      },
    }),
  };

  return { db, selectCalls };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listFloorAlerts.mockResolvedValue([]);
  mocks.getBoardNotificationPreferences.mockResolvedValue({});
  mocks.listWorkflowNotificationEvents.mockResolvedValue([]);
});

describe('GET /api/staff/floor & getFloorOverview QR token redaction', () => {
  it('projects only non-secret columns from restaurant_tables and omits qrToken even if present in rows', async () => {
    const secretToken = 'super-secret-qr-token-123';
    const rawTable = {
      ...buildTable({
        id: 'tbl-1',
        restaurant_id: 'rest-a',
        table_number: 'A-1',
        section: 'Main',
        capacity: 4,
        qr_token: secretToken,
        is_active: true,
      }),
      qr_rotated_at: '2026-01-01T09:00:00.000Z',
      qr_rotated_by: 'user-owner',
      qr_revoked_at: null,
      qr_revoked_by: null,
    };

    const { db, selectCalls } = makeFakeFloorDb([rawTable]);
    mocks.requireSupabaseDb.mockReturnValue(db);

    const overview = await getFloorOverview('rest-a');

    const tableSelect = selectCalls.find((c) => c.table === 'restaurant_tables');
    expect(tableSelect).toBeDefined();
    expect(tableSelect!.columns).not.toBe('*');
    expect(tableSelect!.columns).not.toContain('qr_token');
    expect(tableSelect!.columns).not.toContain('qr_rotated');
    expect(tableSelect!.columns).not.toContain('qr_revoked');

    expect(overview.tables).toHaveLength(1);
    const returned = overview.tables[0] as Record<string, unknown>;
    expect(returned).toMatchObject({
      id: 'tbl-1',
      restaurantId: 'rest-a',
      tableNumber: 'A-1',
      section: 'Main',
      capacity: 4,
      isActive: true,
      activeSession: null,
      alerts: [],
    });
    expect('qrToken' in returned).toBe(false);
    expect('qr_token' in returned).toBe(false);
    expect('qrRotatedAt' in returned).toBe(false);
    expect('qrRevokedAt' in returned).toBe(false);
    expect(JSON.stringify(overview)).not.toContain(secretToken);
  });

  it('never exposes qrToken via GET /api/staff/floor for WAITER, MANAGER, or OWNER and rejects KITCHEN', async () => {
    const secretToken = 'secret-floor-qr-token-xyz';
    const rawTable = buildTable({
      id: 'tbl-2',
      restaurant_id: 'rest-a',
      table_number: 'B-2',
      qr_token: secretToken,
    });

    for (const role of ['WAITER', 'MANAGER', 'OWNER'] as MemberRole[]) {
      const { db } = makeFakeFloorDb([rawTable]);
      mocks.requireSupabaseDb.mockReturnValue(db);
      mocks.requireRestaurantAccess.mockResolvedValueOnce(makeActor(role));

      const res = await getStaffFloor();
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(secretToken);
      expect(bodyText).not.toContain('qrToken');
      expect(bodyText).not.toContain('qr_token');

      const body = JSON.parse(bodyText) as { tables: Array<Record<string, unknown>> };
      expect(body.tables).toHaveLength(1);
      expect(body.tables[0].tableNumber).toBe('B-2');
    }

    mocks.requireRestaurantAccess.mockRejectedValueOnce(new AuthError('Role KITCHEN forbidden', 403));
    const kitchenRes = await getStaffFloor();
    expect(kitchenRes.status).toBe(403);
  });
});

