// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReceiptEmailCard } from '@/components/customer/ReceiptEmailCard';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast }) }));

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ReceiptEmailCard', () => {
  it('shows sign-in guidance when unauthenticated', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ error: 'Unauthorized' }, 401)));
    render(<ReceiptEmailCard orderId="order-1" />);
    expect(
      await screen.findByText(/Sign in with a verified email address/i)
    ).toBeTruthy();
  });

  it('disables sending when account email is unverified', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({
          orderId: 'order-1',
          restaurantId: 'rest-1',
          eligible: true,
          ineligibleReason: null,
          verifiedEmail: false,
          verifiedEmailMasked: null,
          canSend: false,
          cooldownRemainingSeconds: 0,
          latestDelivery: null,
          deliveries: [],
        })
      )
    );
    render(<ReceiptEmailCard orderId="order-1" />);
    expect(
      await screen.findByText(/Verify your account email address/i)
    ).toBeTruthy();
    const btn = screen.getByRole('button', { name: /Email receipt/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('reuses idempotency key on network error, uses a fresh key after recorded failure, and shows sent state', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const postReplies: Array<ReturnType<typeof reply> | Error> = [
      new Error('network down'),
      reply(
        {
          delivery: {
            id: 'del-fail',
            status: 'FAILED',
            failureCode: 'SMTP_TIMEOUT',
            failureMessage: 'The email service took too long to respond. Please retry in a moment.',
            isResend: false,
            requestedAt: '2026-12-30T12:00:00.000Z',
            completedAt: '2026-12-30T12:00:02.000Z',
            retryable: true,
          },
          error: 'The email service took too long to respond. Please retry in a moment.',
          retryable: true,
        },
        503
      ),
      reply(
        {
          delivery: {
            id: 'del-ok',
            status: 'SENT',
            failureCode: null,
            failureMessage: null,
            isResend: false,
            requestedAt: '2026-12-30T12:00:05.000Z',
            completedAt: '2026-12-30T12:00:06.000Z',
            retryable: false,
          },
          verifiedEmailMasked: 'p***s@example.com',
          cooldownRemainingSeconds: 60,
        },
        201
      ),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.method) {
          return reply({
            orderId: 'order-1',
            restaurantId: 'rest-1',
            eligible: true,
            ineligibleReason: null,
            verifiedEmail: true,
            verifiedEmailMasked: 'p***s@example.com',
            canSend: true,
            cooldownRemainingSeconds: 0,
            latestDelivery: null,
            deliveries: [],
          });
        }
        sentBodies.push(JSON.parse(String(init.body)));
        const next = postReplies.shift();
        if (next instanceof Error) throw next;
        return next;
      })
    );

    render(<ReceiptEmailCard orderId="order-1" />);
    const sendBtn = await screen.findByRole('button', { name: /Email receipt/i });
    expect(screen.getByText('p***s@example.com')).toBeTruthy();

    // 1. Network error keeps key for retry.
    fireEvent.click(sendBtn);
    await screen.findByText(/Network error while sending receipt email/i);

    // 2. Retry hits recorded 503 failure (same key).
    fireEvent.click(screen.getByRole('button', { name: /Retry email/i }));
    await screen.findByText(/took too long to respond/i);

    // 3. Retry after recorded failure uses a fresh key and succeeds.
    fireEvent.click(screen.getByRole('button', { name: /Retry email/i }));
    await waitFor(() => expect(screen.getByText(/Receipt emailed/i)).toBeTruthy());

    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[1].idempotencyKey).toBe(sentBodies[0].idempotencyKey);
    expect(sentBodies[2].idempotencyKey).not.toBe(sentBodies[1].idempotencyKey);
    expect(screen.getByText(/You can resend in/i)).toBeTruthy();
  });

  it('allows retrying when backend reports a stale PENDING delivery with canSend: true', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.method) {
          return reply({
            orderId: 'order-1',
            restaurantId: 'rest-1',
            eligible: true,
            ineligibleReason: null,
            verifiedEmail: true,
            verifiedEmailMasked: 'p***s@example.com',
            hasActivePending: false,
            canSend: true,
            cooldownRemainingSeconds: 0,
            latestDelivery: {
              id: 'del-stale',
              status: 'PENDING',
              failureCode: null,
              failureMessage: null,
              isResend: false,
              requestedAt: '2026-12-30T11:50:00.000Z',
              completedAt: null,
              retryable: false,
            },
            deliveries: [],
          });
        }
        sentBodies.push(JSON.parse(String(init.body)));
        return reply(
          {
            delivery: {
              id: 'del-ok',
              status: 'SENT',
              failureCode: null,
              failureMessage: null,
              isResend: false,
              requestedAt: '2026-12-30T12:00:00.000Z',
              completedAt: '2026-12-30T12:00:01.000Z',
              retryable: false,
            },
            verifiedEmailMasked: 'p***s@example.com',
            cooldownRemainingSeconds: 60,
          },
          201
        );
      })
    );

    render(<ReceiptEmailCard orderId="order-1" pollIntervalMs={50} />);
    await screen.findByText(/previous receipt email attempt timed out/i);
    expect(screen.getByText('Timed out')).toBeTruthy();

    const retryBtn = screen.getByRole('button', { name: /Retry email/i }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);
    fireEvent.click(retryBtn);

    await waitFor(() => expect(screen.getByText(/Receipt emailed/i)).toBeTruthy());
    expect(sentBodies).toHaveLength(1);
  });

  it('polls after a 202 pending response and transitions to SENT', async () => {
    let getCount = 0;
    const pendingDelivery = {
      id: 'del-pending',
      status: 'PENDING',
      failureCode: null,
      failureMessage: null,
      isResend: false,
      requestedAt: '2026-12-30T12:00:00.000Z',
      completedAt: null,
      retryable: false,
    };
    const sentDelivery = {
      ...pendingDelivery,
      status: 'SENT',
      completedAt: '2026-12-30T12:00:02.000Z',
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return reply(
            {
              delivery: pendingDelivery,
              replayed: false,
              deduplicated: true,
              verifiedEmailMasked: 'p***s@example.com',
              cooldownRemainingSeconds: 0,
            },
            202
          );
        }
        getCount += 1;
        if (getCount === 1) {
          return reply({
            orderId: 'order-1',
            restaurantId: 'rest-1',
            eligible: true,
            ineligibleReason: null,
            verifiedEmail: true,
            verifiedEmailMasked: 'p***s@example.com',
            hasActivePending: false,
            canSend: true,
            cooldownRemainingSeconds: 0,
            latestDelivery: null,
            deliveries: [],
          });
        }
        if (getCount === 2) {
          return reply({
            orderId: 'order-1',
            restaurantId: 'rest-1',
            eligible: true,
            ineligibleReason: null,
            verifiedEmail: true,
            verifiedEmailMasked: 'p***s@example.com',
            hasActivePending: true,
            canSend: false,
            cooldownRemainingSeconds: 0,
            latestDelivery: pendingDelivery,
            deliveries: [pendingDelivery],
          });
        }
        return reply({
          orderId: 'order-1',
          restaurantId: 'rest-1',
          eligible: true,
          ineligibleReason: null,
          verifiedEmail: true,
          verifiedEmailMasked: 'p***s@example.com',
          hasActivePending: false,
          canSend: false,
          cooldownRemainingSeconds: 60,
          latestDelivery: sentDelivery,
          deliveries: [sentDelivery],
        });
      })
    );

    render(<ReceiptEmailCard orderId="order-1" pollIntervalMs={30} />);
    const sendBtn = await screen.findByRole('button', { name: /Email receipt/i });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(screen.getByText('Sending')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Receipt emailed')).toBeTruthy());
    expect(getCount).toBeGreaterThanOrEqual(3);
  });

  it('polls after a 202 pending response and transitions to retryable FAILED', async () => {
    let getCount = 0;
    const pendingDelivery = {
      id: 'del-pending-fail',
      status: 'PENDING',
      failureCode: null,
      failureMessage: null,
      isResend: false,
      requestedAt: '2026-12-30T12:00:00.000Z',
      completedAt: null,
      retryable: false,
    };
    const failedDelivery = {
      ...pendingDelivery,
      status: 'FAILED',
      failureCode: 'SMTP_TIMEOUT',
      failureMessage: 'The email service took too long to respond. Please retry in a moment.',
      completedAt: '2026-12-30T12:00:02.000Z',
      retryable: true,
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return reply(
            {
              delivery: pendingDelivery,
              replayed: false,
              deduplicated: true,
              verifiedEmailMasked: 'p***s@example.com',
              cooldownRemainingSeconds: 0,
            },
            202
          );
        }
        getCount += 1;
        if (getCount === 1) {
          return reply({
            orderId: 'order-1',
            restaurantId: 'rest-1',
            eligible: true,
            ineligibleReason: null,
            verifiedEmail: true,
            verifiedEmailMasked: 'p***s@example.com',
            hasActivePending: false,
            canSend: true,
            cooldownRemainingSeconds: 0,
            latestDelivery: null,
            deliveries: [],
          });
        }
        return reply({
          orderId: 'order-1',
          restaurantId: 'rest-1',
          eligible: true,
          ineligibleReason: null,
          verifiedEmail: true,
          verifiedEmailMasked: 'p***s@example.com',
          hasActivePending: false,
          canSend: true,
          cooldownRemainingSeconds: 0,
          latestDelivery: failedDelivery,
          deliveries: [failedDelivery],
        });
      })
    );

    render(<ReceiptEmailCard orderId="order-1" pollIntervalMs={30} />);
    const sendBtn = await screen.findByRole('button', { name: /Email receipt/i });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(screen.getByText('Delivery failed')).toBeTruthy());
    expect(screen.getByText(/took too long to respond/i)).toBeTruthy();
    const retryBtn = screen.getByRole('button', { name: /Retry email/i }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);
  });
});
