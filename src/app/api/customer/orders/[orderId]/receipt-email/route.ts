import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import { DomainError } from '@/lib/errors';
import { jsonError } from '@/lib/http/responses';
import { checkRateLimit, RATE_LIMIT_POLICIES, rateLimitResponse } from '@/lib/security/rate-limit';
import { receiptEmailRequestSchema } from '@/lib/validations/schemas';
import {
  getCustomerReceiptEmailStatus,
  sendCustomerReceiptEmail,
} from '@/services/receipts/email-delivery';

type Context = { params: Promise<{ orderId: string }> };

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request, context: Context) {
  try {
    const user = await requireAuth();
    const { orderId } = await context.params;
    const url = new URL(request.url);
    const restaurantIdParam = url.searchParams.get('restaurantId') || undefined;
    if (restaurantIdParam && !UUID_REGEX.test(restaurantIdParam)) {
      throw new DomainError('Valid restaurant ID required.', 400);
    }

    const status = await getCustomerReceiptEmailStatus(orderId, user, {
      restaurantId: restaurantIdParam,
    });
    return NextResponse.json(status, { headers: NO_STORE_HEADERS });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const user = await requireAuth();
    const { orderId } = await context.params;

    const rawText = await request.text();
    let body: unknown = {};
    if (rawText.trim()) {
      try {
        body = JSON.parse(rawText);
      } catch {
        throw new DomainError('Invalid JSON request body.', 400);
      }
    }

    const parsed = receiptEmailRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new DomainError(
        parsed.error.issues[0]?.message || 'Invalid receipt email request.',
        400
      );
    }

    // Reject unverified accounts before consuming rate-limit budget.
    if (!user.email || !user.email.trim() || !user.emailConfirmedAt) {
      throw new DomainError(
        'Verify your account email address before requesting an emailed receipt.',
        403
      );
    }

    const [orderRl, userRl] = await Promise.all([
      checkRateLimit(
        `receipt-email-order:${user.id}:${orderId}`,
        RATE_LIMIT_POLICIES.receiptEmailOrder
      ),
      checkRateLimit(
        `receipt-email-user:${user.id}`,
        RATE_LIMIT_POLICIES.receiptEmailCustomer
      ),
    ]);
    if (!orderRl.allowed) {
      return rateLimitResponse(
        orderRl,
        'Too many receipt email requests for this order. Please wait a few minutes and try again.'
      );
    }
    if (!userRl.allowed) {
      return rateLimitResponse(
        userRl,
        'Too many receipt email requests. Please wait a while and try again.'
      );
    }

    const result = await sendCustomerReceiptEmail({
      orderId,
      user,
      idempotencyKey: parsed.data.idempotencyKey,
      restaurantId: parsed.data.restaurantId,
    });

    if (result.delivery.status === 'FAILED') {
      return NextResponse.json(
        {
          delivery: result.delivery,
          verifiedEmailMasked: result.verifiedEmailMasked,
          cooldownRemainingSeconds: result.cooldownRemainingSeconds,
          error: result.delivery.failureMessage,
          retryable: result.delivery.retryable,
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (result.delivery.status === 'PENDING') {
      return NextResponse.json(result, { status: 202, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(result, {
      status: result.replayed || result.deduplicated ? 200 : 201,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    return jsonError(err);
  }
}
