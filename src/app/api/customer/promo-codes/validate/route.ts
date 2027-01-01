import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth/session';
import { getClientIp, jsonError } from '@/lib/http/responses';
import { validatePromoCodeForCustomer } from '@/services/orders/promo-codes.server';
import { getValidatedDiningContext } from '@/services/tables';

export async function POST(request: Request) {
  try {
    const [user, dining] = await Promise.all([
      getAuthenticatedUser(),
      getValidatedDiningContext(),
    ]);

    if (!dining) {
      return NextResponse.json(
        { error: 'Your table session is inactive or expired. Please scan the table QR code again.' },
        { status: 401 }
      );
    }

    const body = await request.json();
    const result = await validatePromoCodeForCustomer(
      {
        restaurantId: dining.restaurant.id,
        tableSessionId: dining.session.id,
        customerId: user?.id ?? dining.customerId ?? null,
        guestSessionId: user ? null : dining.guestSessionId,
      },
      body,
      getClientIp(request)
    );

    return NextResponse.json(result.payload, {
      status: result.httpStatus,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err) {
    return jsonError(err);
  }
}
