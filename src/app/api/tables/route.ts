import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { hasPermission, PERMISSIONS } from '@/lib/permissions/rbac';
import { createTable, listTablesWithActiveSessions } from '@/services/tables';

export async function GET() {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER', 'WAITER']);
    const tables = await listTablesWithActiveSessions(actor.restaurantId);
    const canManageQr = hasPermission(actor.role, actor.permissions, PERMISSIONS.QR_MANAGE);
    const safeTables = canManageQr
      ? tables
      : tables.map((table) => ({ ...table, qrToken: null }));
    return NextResponse.json({ tables: safeTables, restaurantSlug: actor.restaurantSlug });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.TABLES_MANAGE);
    const body = await request.json();
    const table = await createTable(actor, body, getClientIp(request));
    return NextResponse.json({ table }, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
