import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  checkRateLimit: vi.fn(),
  getCustomerReceiptEmailStatus: vi.fn(),
  sendCustomerReceiptEmail: vi.fn(),
}));

vi.mock('@/lib/auth/session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/session')>('@/lib/auth/session');
  return {
    ...actual,
    requireAuth: mocks.requireAuth,
  };
});

vi.mock('@/lib/security/rate-limit', async () => {
  const actual = await vi.importActual<typeof import('@/lib/security/rate-limit')>(
    '@/lib/security/rate-limit'
  );
  return {
    ...actual,
    checkRateLimit: mocks.checkRateLimit,
  };
});

vi.mock('@/services/receipts/email-delivery', () => ({
  getCustomerReceiptEmailStatus: mocks.getCustomerReceiptEmailStatus,
  sendCustomerReceiptEmail: mocks.sendCustomerReceiptEmail,
}));

import { AuthError } from '@/lib/auth/session';
import { GET, POST } from '@/app/api/customer/orders/[orderId]/receipt-email/route';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const REST_ID = '22222222-2222-4222-8222-222222222222';
const verifiedUser = {
  id: '55555555-5555-4555-8555-555555555555',
  email: 'paras@example.com',
  phone: null,
  fullName: 'Paras',
  emailConfirmedAt: '2026-12-01T10:00:00.000Z',
};

const allowedRateLimit = {
  allowed: true,
  limit: 3,
  remaining: 2,
  resetAtMs: Date.now() + 60_000,
  retryAfterSeconds: 60,
  backend: 'memory-dev' as const,
};

const ctx = { params: Promise.resolve({ orderId: ORDER_ID }) };

beforeEach(() => {
  mocks.requireAuth.mockReset();
  mocks.checkRateLimit.mockReset();
  mocks.getCustomerReceiptEmailStatus.mockReset();
  mocks.sendCustomerReceiptEmail.mockReset();
  mocks.checkRateLimit.mockResolvedValue(allowedRateLimit);
});

describe('customer receipt-email route', () => {
  it('returns 401 when unauthenticated on GET and POST', async () => {
    mocks.requireAuth.mockRejectedValue(new AuthError('Authentication required', 401));

    const getRes = await GET(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`),
      ctx
    );
    const postRes = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
      }),
      ctx
    );

    expect(getRes.status).toBe(401);
    expect(postRes.status).toBe(401);
    expect(mocks.sendCustomerReceiptEmail).not.toHaveBeenCalled();
  });

  it('rejects arbitrary recipients and client-submitted totals with 400', async () => {
    mocks.requireAuth.mockResolvedValue(verifiedUser);

    for (const badBody of [
      { email: 'attacker@evil.test' },
      { to: 'attacker@evil.test' },
      { recipientEmail: 'attacker@evil.test' },
      { totalPaise: 100 },
    ]) {
      const res = await POST(
        new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody),
        }),
        ctx
      );
      expect(res.status).toBe(400);
    }
    expect(mocks.sendCustomerReceiptEmail).not.toHaveBeenCalled();
  });

  it('rejects unverified accounts with 403 before consuming rate limits', async () => {
    mocks.requireAuth.mockResolvedValue({ ...verifiedUser, emailConfirmedAt: null });

    const res = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'valid-key-0001' }),
      }),
      ctx
    );

    expect(res.status).toBe(403);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.sendCustomerReceiptEmail).not.toHaveBeenCalled();
  });

  it('returns 429 when rate limited and 503 when the rate-limit backend is unavailable', async () => {
    mocks.requireAuth.mockResolvedValue(verifiedUser);
    mocks.checkRateLimit.mockResolvedValueOnce({
      ...allowedRateLimit,
      allowed: false,
      remaining: 0,
      reason: 'limit_exceeded',
    });

    const limitedRes = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
      ctx
    );
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get('retry-after')).toBeTruthy();

    mocks.checkRateLimit.mockResolvedValueOnce({
      ...allowedRateLimit,
      allowed: false,
      remaining: 0,
      unavailable: true,
      backend: 'unavailable',
      reason: 'store_timeout',
    });
    const outageRes = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
      ctx
    );
    expect(outageRes.status).toBe(503);
    expect(mocks.sendCustomerReceiptEmail).not.toHaveBeenCalled();
  });

  it('maps SENT (201), replay (200), PENDING (202), and FAILED (503) responses with no-store', async () => {
    mocks.requireAuth.mockResolvedValue(verifiedUser);

    const baseDelivery = {
      id: 'del-1',
      status: 'SENT',
      failureCode: null,
      failureMessage: null,
      isResend: false,
      requestedAt: '2026-12-30T12:00:00.000Z',
      completedAt: '2026-12-30T12:00:01.000Z',
      retryable: false,
    };

    mocks.sendCustomerReceiptEmail.mockResolvedValueOnce({
      delivery: baseDelivery,
      replayed: false,
      deduplicated: false,
      verifiedEmailMasked: 'p***s@example.com',
      cooldownRemainingSeconds: 60,
    });
    const created = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'idem-route-0001', restaurantId: REST_ID }),
      }),
      ctx
    );
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');

    mocks.sendCustomerReceiptEmail.mockResolvedValueOnce({
      delivery: baseDelivery,
      replayed: true,
      deduplicated: false,
      verifiedEmailMasked: 'p***s@example.com',
      cooldownRemainingSeconds: 45,
    });
    const replayed = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: 'idem-route-0001' }),
      }),
      ctx
    );
    expect(replayed.status).toBe(200);

    mocks.sendCustomerReceiptEmail.mockResolvedValueOnce({
      delivery: { ...baseDelivery, status: 'PENDING', completedAt: null },
      replayed: false,
      deduplicated: true,
      verifiedEmailMasked: 'p***s@example.com',
      cooldownRemainingSeconds: 0,
    });
    const pending = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
      }),
      ctx
    );
    expect(pending.status).toBe(202);

    mocks.sendCustomerReceiptEmail.mockResolvedValueOnce({
      delivery: {
        ...baseDelivery,
        status: 'FAILED',
        failureCode: 'SMTP_TIMEOUT',
        failureMessage: 'The email service took too long to respond. Please retry in a moment.',
        retryable: true,
      },
      replayed: false,
      deduplicated: false,
      verifiedEmailMasked: 'p***s@example.com',
      cooldownRemainingSeconds: 0,
    });
    const failed = await POST(
      new Request(`http://localhost/api/customer/orders/${ORDER_ID}/receipt-email`, {
        method: 'POST',
      }),
      ctx
    );
    expect(failed.status).toBe(503);
    const failedBody = await failed.json();
    expect(failedBody.retryable).toBe(true);
    expect(failedBody.delivery.failureCode).toBe('SMTP_TIMEOUT');
  });
});
