import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { createPromoCode, listPromoCodesForAdmin } from '@/services/orders/promo-codes.server';

export async function GET() {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.PRICING_MANAGE);
    const data = await listPromoCodesForAdmin(actor);
    return NextResponse.json(data, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(request: Request) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.PRICING_MANAGE);
    const body = await request.json();
    const promoCode = await createPromoCode(actor, body, getClientIp(request));
    return NextResponse.json({ promoCode }, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
