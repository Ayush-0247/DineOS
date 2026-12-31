import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { voidOrderItem } from '@/services/orders';
import { ItemVoidError } from '@/services/orders/item-voids';

export async function POST(
  request: Request,
  context: { params: Promise<{ orderId: string; itemId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.ORDERS_CANCEL);
    const { orderId, itemId } = await context.params;
    const rawBody = await request.json().catch(() => null);
    const result = await voidOrderItem(actor, orderId, itemId, rawBody);
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ItemVoidError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return jsonError(err);
  }
}
