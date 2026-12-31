import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { getPromoCodeDetailForAdmin, updatePromoCode } from '@/services/orders/promo-codes.server';

export async function GET(
  _request: Request,
  context: { params: Promise<{ promoId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.PRICING_MANAGE);
    const { promoId } = await context.params;
    const data = await getPromoCodeDetailForAdmin(actor, promoId);
    return NextResponse.json(data, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err) {
    return jsonError(err);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ promoId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.PRICING_MANAGE);
    const { promoId } = await context.params;
    const body = await request.json();
    const promoCode = await updatePromoCode(actor, promoId, body, getClientIp(request));
    return NextResponse.json({ promoCode });
  } catch (err) {
    return jsonError(err);
  }
}
