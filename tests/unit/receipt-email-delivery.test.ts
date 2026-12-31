import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '@/lib/auth/session';
import type { DbReceiptEmailDeliveryRow, ReceiptModel, ReceiptSnapshotData } from '@/types/database';

const mocks = vi.hoisted(() => ({
  sendMail: vi.fn(),
  createTransport: vi.fn(),
  requireSupabaseDb: vi.fn(),
  ensureReceiptForOrder: vi.fn(),
  generateReceiptPdfBuffer: vi.fn(),
}));

vi.mock('nodemailer', () => ({
  default: {
    createTransport: mocks.createTransport,
  },
}));

vi.mock('@/lib/db', () => ({
  requireSupabaseDb: mocks.requireSupabaseDb,
  unwrapData: <T,>(res: { data: T | null; error: unknown }) => {
    if (res.error) throw res.error;
    if (res.data === null) throw new Error('Expected data');
    return res.data;
  },
  unwrapMaybe: <T,>(res: { data: T | null; error: unknown }) => {
    if (res.error) throw res.error;
    return res.data;
  },
  unwrapList: <T,>(res: { data: T[] | null; error: unknown }) => {
    if (res.error) throw res.error;
    return res.data ?? [];
  },
}));

vi.mock('@/services/receipts', () => ({
  ensureReceiptForOrder: mocks.ensureReceiptForOrder,
}));

vi.mock('@/lib/receipts/pdf', () => ({
  generateReceiptPdfBuffer: mocks.generateReceiptPdfBuffer,
}));

import {
  buildSafeReceiptEmailContent,
  classifySmtpFailureCode,
  maskEmailAddress,
} from '@/lib/receipts/email-template';
import { sendReceiptEmail } from '@/lib/email/smtp';
import {
  getCustomerReceiptEmailStatus,
  RECEIPT_RESEND_COOLDOWN_SECONDS,
  sendCustomerReceiptEmail,
  STALE_PENDING_TIMEOUT_SECONDS,
} from '@/services/receipts/email-delivery';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORDER_ID = '99999999-9999-4999-8999-999999999999';
const REST_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_REST_ID = '33333333-3333-4333-8333-333333333333';
const RECEIPT_ID = '44444444-4444-4444-8444-444444444444';
const CUST_ID = '55555555-5555-4555-8555-555555555555';
const OTHER_CUST_ID = '66666666-6666-4666-8666-666666666666';

const verifiedUser: AuthenticatedUser = {
  id: CUST_ID,
  email: 'paras.customer@example.com',
  phone: '+91 98765 00000',
  fullName: 'Paras Customer',
  emailConfirmedAt: '2026-12-01T10:00:00.000Z',
};

const unverifiedUser: AuthenticatedUser = {
  ...verifiedUser,
  emailConfirmedAt: null,
};

const sampleSnapshot: ReceiptSnapshotData = {
  restaurant: {
    name: 'Spice <Bistro>\r\nInjected',
    legalName: 'Spice Bistro Pvt Ltd',
    gstin: '29ABCDE1234F1Z5',
    address: '42 MG Road, Bangalore',
    phone: '+91 98765 43210',
    email: 'billing@spicebistro.test',
    currency: 'INR',
  },
  order: {
    id: ORDER_ID,
    orderNumber: 108,
    tableNumber: 'T-4',
    createdAt: '2026-12-30T10:00:00.000Z',
  },
  customer: {
    fullName: 'Paras Customer',
    phone: '+91 98765 99999',
  },
  items: [
    {
      name: 'Paneer Tikka',
      quantity: 2,
      unitPricePaise: 25000,
      totalPricePaise: 50000,
      customizations: 'Spice: Medium',
    },
  ],
  financials: {
    subtotalPaise: 50000,
    taxPaise: 2500,
    taxRatePercent: 5,
    serviceChargePaise: 0,
    serviceChargePercent: 0,
    discountPaise: 5000,
    promotion: {
      code: 'SAVE50',
      label: 'Festival Offer',
      type: 'FIXED',
      value: 5000,
      amountPaise: 5000,
    },
    totalPaise: 47500,
    paidPaise: 47500,
    paymentMethod: 'UPI',
    paymentStatus: 'SUCCESS',
  },
};

const sampleReceipt: ReceiptModel = {
  id: RECEIPT_ID,
  restaurantId: REST_ID,
  orderId: ORDER_ID,
  customerId: CUST_ID,
  receiptNumber: 'RCP-108-AB12',
  documentType: 'GST_TAX_INVOICE',
  snapshotData: sampleSnapshot,
  storagePath: `${REST_ID}/RCP-108-AB12.pdf`,
  generatedAt: '2026-12-30T10:05:00.000Z',
};

interface OrderRow {
  id: string;
  restaurant_id: string;
  customer_id: string | null;
  status: string;
  payment_status: string;
  order_number: number;
}

function createFakeDb(opts: {
  orders: OrderRow[];
  deliveries?: DbReceiptEmailDeliveryRow[];
  insertError?: { code: string; message: string } | null;
}) {
  const deliveries: DbReceiptEmailDeliveryRow[] = [...(opts.deliveries ?? [])];
  const recordedPayloads: Array<Record<string, unknown>> = [];

  const from = (table: string) => {
    if (table === 'orders') {
      const filters: Array<[string, unknown]> = [];
      const builder = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filters.push([col, val]);
          return builder;
        },
        maybeSingle: async () => {
          const hit = opts.orders.find((row) =>
            filters.every(([col, val]) => row[col as keyof OrderRow] === val)
          );
          return { data: hit ?? null, error: null };
        },
      };
      return builder;
    }

    if (table === 'receipt_email_deliveries') {
      const makeSelectBuilder = () => {
        const filters: Array<[string, unknown]> = [];
        let limitN: number | null = null;
        const builder = {
          eq: (col: string, val: unknown) => {
            filters.push([col, val]);
            return builder;
          },
          order: () => builder,
          limit: (n: number) => {
            limitN = n;
            return builder;
          },
          returns: async () => {
            const matched = deliveries
              .filter((row) =>
                filters.every(
                  ([col, val]) => row[col as keyof DbReceiptEmailDeliveryRow] === val
                )
              )
              .sort(
                (a, b) =>
                  new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
              );
            return {
              data: limitN !== null ? matched.slice(0, limitN) : matched,
              error: null,
            };
          },
          maybeSingle: async () => {
            const hit = deliveries.find((row) =>
              filters.every(
                ([col, val]) => row[col as keyof DbReceiptEmailDeliveryRow] === val
              )
            );
            return { data: hit ?? null, error: null };
          },
        };
        return builder;
      };

      return {
        select: () => makeSelectBuilder(),
        insert: (payload: Record<string, unknown>) => {
          recordedPayloads.push(payload);
          return {
            select: () => ({
              single: async () => {
                if (opts.insertError) {
                  return { data: null, error: opts.insertError };
                }
                const nowIso = String(payload.requested_at ?? new Date().toISOString());
                const row: DbReceiptEmailDeliveryRow = {
                  id: `del-${deliveries.length + 1}`,
                  restaurant_id: String(payload.restaurant_id),
                  order_id: String(payload.order_id),
                  receipt_id: String(payload.receipt_id),
                  customer_id: String(payload.customer_id),
                  status: payload.status as DbReceiptEmailDeliveryRow['status'],
                  failure_code: (payload.failure_code as string | null) ?? null,
                  idempotency_key: String(payload.idempotency_key),
                  provider_message_id: null,
                  is_resend: Boolean(payload.is_resend),
                  requested_at: nowIso,
                  completed_at: null,
                  created_at: nowIso,
                  updated_at: nowIso,
                };
                deliveries.push(row);
                return { data: row, error: null };
              },
            }),
          };
        },
        update: (payload: Record<string, unknown>) => {
          recordedPayloads.push(payload);
          const filters: Array<[string, unknown]> = [];
          const apply = () => {
            const hit = deliveries.find((row) =>
              filters.every(
                ([col, val]) => row[col as keyof DbReceiptEmailDeliveryRow] === val
              )
            );
            if (!hit) return null;
            Object.assign(hit, payload);
            return hit;
          };
          const builder = {
            eq: (col: string, val: unknown) => {
              filters.push([col, val]);
              return builder;
            },
            select: () => ({
              single: async () => {
                const updated = apply();
                return updated
                  ? { data: updated, error: null }
                  : { data: null, error: new Error('Row not found') };
              },
            }),
            then: (resolve: (v: { data: null; error: null }) => void) => {
              apply();
              resolve({ data: null, error: null });
            },
          };
          return builder;
        },
      };
    }

    throw new Error(`Unexpected table: ${table}`);
  };

  return { db: { from }, deliveries, recordedPayloads };
}

describe('Receipt email template & SMTP hardening', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    process.env.SMTP_USER = 'ops@spicebistro.example.com';
    process.env.SMTP_APP_PASSWORD = 'super-secret-smtp-password';
    process.env.EMAIL_FROM = 'DineOS <ops@spicebistro.example.com>';
    mocks.sendMail.mockReset();
    mocks.createTransport.mockReset();
    mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('masks email addresses safely for UI display', () => {
    expect(maskEmailAddress('paras.customer@example.com')).toBe('p***r@example.com');
    expect(maskEmailAddress('ab@example.com')).toBe('a***@example.com');
    expect(maskEmailAddress('invalid')).toBe('***');
  });

  it('classifies SMTP provider failures without leaking error messages or credentials', () => {
    expect(classifySmtpFailureCode({ code: 'EAUTH', message: 'super-secret-smtp-password' })).toBe(
      'SMTP_AUTH_FAILED'
    );
    expect(classifySmtpFailureCode({ responseCode: 535, message: 'Bad auth' })).toBe(
      'SMTP_AUTH_FAILED'
    );
    expect(classifySmtpFailureCode({ code: 'ETIMEDOUT' })).toBe('SMTP_TIMEOUT');
    expect(classifySmtpFailureCode({ code: 'ECONNREFUSED' })).toBe('SMTP_CONNECTION_FAILED');
    expect(classifySmtpFailureCode({ responseCode: 550 })).toBe('SMTP_REJECTED');
    expect(classifySmtpFailureCode(new Error('leaky password detail'))).toBe('SMTP_SEND_FAILED');
  });

  it('escapes HTML, strips subject newlines, and excludes customer PII/secrets', () => {
    const content = buildSafeReceiptEmailContent({
      receiptNumber: 'RCP-108-AB12\r\nBcc:evil@x.com',
      documentType: 'GST_TAX_INVOICE',
      generatedAtIso: sampleReceipt.generatedAt,
      snapshot: sampleSnapshot,
    });

    expect(content.subject).not.toMatch(/[\r\n]/);
    expect(content.html).toContain('&lt;Bistro&gt;');
    expect(content.html).not.toContain('<Bistro>');
    expect(content.html).toContain('29ABCDE1234F1Z5');
    expect(content.html).toContain('SAVE50');
    expect(content.text).toContain('Paneer Tikka');
    // Customer phone & restaurant private email & SMTP secret must never appear.
    expect(content.text).not.toContain('99999');
    expect(content.html).not.toContain('99999');
    expect(content.text).not.toContain('billing@spicebistro.test');
    expect(content.html).not.toContain('billing@spicebistro.test');
    expect(content.text).not.toContain('super-secret-smtp-password');
  });

  it('sends PDF attachment and HTML content via Nodemailer and hides raw provider errors', async () => {
    mocks.sendMail.mockResolvedValueOnce({ messageId: '<msg-1@example.com>\r\n' });
    const ok = await sendReceiptEmail({
      to: verifiedUser.email!,
      restaurantName: sampleSnapshot.restaurant.name,
      receiptNumber: sampleReceipt.receiptNumber,
      documentType: sampleReceipt.documentType,
      generatedAtIso: sampleReceipt.generatedAt,
      snapshot: sampleSnapshot,
      pdfBuffer: Buffer.from('%PDF-1.4'),
    });
    expect(ok).toEqual({ sent: true, messageId: '<msg-1@example.com>' });
    const callArg = mocks.sendMail.mock.calls[0][0];
    expect(callArg.to).toBe(verifiedUser.email);
    expect(callArg.html).toContain('Paneer Tikka');
    expect(callArg.attachments[0].contentType).toBe('application/pdf');
    expect(callArg.attachments[0].filename).toBe('RCP-108-AB12.pdf');

    mocks.sendMail.mockRejectedValueOnce(
      Object.assign(new Error('535 Auth failed for super-secret-smtp-password'), { code: 'EAUTH' })
    );
    const fail = await sendReceiptEmail({
      to: verifiedUser.email!,
      restaurantName: sampleSnapshot.restaurant.name,
      receiptNumber: sampleReceipt.receiptNumber,
      documentType: sampleReceipt.documentType,
      generatedAtIso: sampleReceipt.generatedAt,
      snapshot: sampleSnapshot,
      pdfBuffer: Buffer.from('%PDF-1.4'),
    });
    expect(fail).toEqual({ sent: false, reason: 'SMTP_AUTH_FAILED' });
  });
});

describe('Customer receipt email delivery service', () => {
  const originalEnv = { ...process.env };
  const baseNow = new Date('2026-12-30T12:00:00.000Z').getTime();

  beforeEach(() => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    process.env.SMTP_USER = 'ops@spicebistro.example.com';
    process.env.SMTP_APP_PASSWORD = 'super-secret-smtp-password';
    process.env.EMAIL_FROM = 'DineOS <ops@spicebistro.example.com>';
    mocks.sendMail.mockReset();
    mocks.createTransport.mockReset();
    mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
    mocks.ensureReceiptForOrder.mockReset();
    mocks.ensureReceiptForOrder.mockResolvedValue(sampleReceipt);
    mocks.generateReceiptPdfBuffer.mockReset();
    mocks.generateReceiptPdfBuffer.mockResolvedValue(Buffer.from('%PDF-1.4'));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('rejects unverified email addresses before touching SMTP', async () => {
    const fake = createFakeDb({
      orders: [
        {
          id: ORDER_ID,
          restaurant_id: REST_ID,
          customer_id: CUST_ID,
          status: 'COMPLETED',
          payment_status: 'SUCCESS',
          order_number: 108,
        },
      ],
    });
    mocks.requireSupabaseDb.mockReturnValue(fake.db);

    await expect(
      sendCustomerReceiptEmail({ orderId: ORDER_ID, user: unverifiedUser, nowMs: baseNow })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('enforces customer ownership and restaurant scoping', async () => {
    const fake = createFakeDb({
      orders: [
        {
          id: ORDER_ID,
          restaurant_id: REST_ID,
          customer_id: OTHER_CUST_ID,
          status: 'COMPLETED',
          payment_status: 'SUCCESS',
          order_number: 108,
        },
      ],
    });
    mocks.requireSupabaseDb.mockReturnValue(fake.db);

    await expect(
      getCustomerReceiptEmailStatus(ORDER_ID, verifiedUser, { nowMs: baseNow })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      sendCustomerReceiptEmail({ orderId: ORDER_ID, user: verifiedUser, nowMs: baseNow })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      sendCustomerReceiptEmail({
        orderId: ORDER_ID,
        user: verifiedUser,
        restaurantId: OTHER_REST_ID,
        nowMs: baseNow,
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      sendCustomerReceiptEmail({ orderId: OTHER_ORDER_ID, user: verifiedUser, nowMs: baseNow })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('rejects cancelled unpaid orders', async () => {
    const fake = createFakeDb({
      orders: [
        {
          id: ORDER_ID,
          restaurant_id: REST_ID,
          customer_id: CUST_ID,
          status: 'CANCELLED',
          payment_status: 'PENDING',
          order_number: 108,
        },
      ],
    });
    mocks.requireSupabaseDb.mockReturnValue(fake.db);

    const status = await getCustomerReceiptEmailStatus(ORDER_ID, verifiedUser, { nowMs: baseNow });
    expect(status.eligible).toBe(false);
    expect(status.canSend).toBe(false);

    await expect(
      sendCustomerReceiptEmail({ orderId: ORDER_ID, user: verifiedUser, nowMs: baseNow })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('sends once from persisted snapshot, replays idempotent keys, deduplicates cooldown, and supports resend', async () => {
    const fake = createFakeDb({
      orders: [
        {
          id: ORDER_ID,
          restaurant_id: REST_ID,
          customer_id: CUST_ID,
          status: 'COMPLETED',
          payment_status: 'SUCCESS',
          order_number: 108,
        },
      ],
    });
    mocks.requireSupabaseDb.mockReturnValue(fake.db);
    mocks.sendMail.mockResolvedValue({ messageId: '<msg-100@example.com>' });

    const first = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'idem-key-0001',
      nowMs: baseNow,
    });
    expect(first.delivery.status).toBe('SENT');
    expect(first.delivery.isResend).toBe(false);
    expect(first.replayed).toBe(false);
    expect(mocks.ensureReceiptForOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);

    // Same idempotency key replays without sending again.
    const replay = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'idem-key-0001',
      nowMs: baseNow + 10_000,
    });
    expect(replay.replayed).toBe(true);
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);

    // Different key inside cooldown window deduplicates without sending again.
    const tooSoon = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'idem-key-0002',
      nowMs: baseNow + 15_000,
    });
    expect(tooSoon.deduplicated).toBe(true);
    expect(tooSoon.cooldownRemainingSeconds).toBeGreaterThan(0);
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);

    // After cooldown expires, resend succeeds with isResend = true.
    const resend = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'idem-key-0003',
      nowMs: baseNow + (RECEIPT_RESEND_COOLDOWN_SECONDS + 5) * 1000,
    });
    expect(resend.delivery.status).toBe('SENT');
    expect(resend.delivery.isResend).toBe(true);
    expect(mocks.sendMail).toHaveBeenCalledTimes(2);

    // Ensure no sensitive data (email, SMTP password, receipt body) was written to DB rows.
    const serialized = JSON.stringify(fake.recordedPayloads);
    expect(serialized).not.toContain(verifiedUser.email!);
    expect(serialized).not.toContain('super-secret-smtp-password');
    expect(serialized).not.toContain('Paneer Tikka');
  });

  it('deduplicates active PENDING rows and recovers stale PENDING rows', async () => {
    const activePending: DbReceiptEmailDeliveryRow = {
      id: 'del-pending',
      restaurant_id: REST_ID,
      order_id: ORDER_ID,
      receipt_id: RECEIPT_ID,
      customer_id: CUST_ID,
      status: 'PENDING',
      failure_code: null,
      idempotency_key: 'pending-key-0001',
      provider_message_id: null,
      is_resend: false,
      requested_at: new Date(baseNow - 10_000).toISOString(),
      completed_at: null,
      created_at: new Date(baseNow - 10_000).toISOString(),
      updated_at: new Date(baseNow - 10_000).toISOString(),
    };
    const fake = createFakeDb({
      orders: [
        {
          id: ORDER_ID,
          restaurant_id: REST_ID,
          customer_id: CUST_ID,
          status: 'COMPLETED',
          payment_status: 'SUCCESS',
          order_number: 108,
        },
      ],
      deliveries: [activePending],
    });
    mocks.requireSupabaseDb.mockReturnValue(fake.db);
    mocks.sendMail.mockResolvedValue({ messageId: '<msg-recovered@example.com>' });

    const activeStatus = await getCustomerReceiptEmailStatus(ORDER_ID, verifiedUser, {
      nowMs: baseNow,
    });
    expect(activeStatus.hasActivePending).toBe(true);
    expect(activeStatus.canSend).toBe(false);

    const dedup = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'new-key-0002',
      nowMs: baseNow,
    });
    expect(dedup.deduplicated).toBe(true);
    expect(dedup.delivery.status).toBe('PENDING');
    expect(mocks.sendMail).not.toHaveBeenCalled();

    const staleTime = baseNow + (STALE_PENDING_TIMEOUT_SECONDS + 5) * 1000;
    const staleStatus = await getCustomerReceiptEmailStatus(ORDER_ID, verifiedUser, {
      nowMs: staleTime,
    });
    expect(staleStatus.hasActivePending).toBe(false);
    expect(staleStatus.canSend).toBe(true);

    // After stale timeout, previous pending row is marked FAILED and a new attempt sends.
    const recovered = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'new-key-0003',
      nowMs: staleTime,
    });
    expect(recovered.delivery.status).toBe('SENT');
    expect(fake.deliveries[0].status).toBe('FAILED');
    expect(fake.deliveries[0].failure_code).toBe('SMTP_TIMEOUT');
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  });

  it('records only safe failure_code on SMTP provider failure without leaking secrets or PII', async () => {
    const fake = createFakeDb({
      orders: [
        {
          id: ORDER_ID,
          restaurant_id: REST_ID,
          customer_id: CUST_ID,
          status: 'COMPLETED',
          payment_status: 'SUCCESS',
          order_number: 108,
        },
      ],
    });
    mocks.requireSupabaseDb.mockReturnValue(fake.db);
    mocks.sendMail.mockRejectedValueOnce(
      Object.assign(
        new Error('SMTP rejected super-secret-smtp-password for paras.customer@example.com'),
        { code: 'ETIMEDOUT' }
      )
    );

    const res = await sendCustomerReceiptEmail({
      orderId: ORDER_ID,
      user: verifiedUser,
      idempotencyKey: 'fail-key-0001',
      nowMs: baseNow,
    });

    expect(res.delivery.status).toBe('FAILED');
    expect(res.delivery.failureCode).toBe('SMTP_TIMEOUT');
    expect(res.delivery.retryable).toBe(true);
    expect(res.delivery.failureMessage).not.toContain('secret');
    expect(res.delivery.failureMessage).not.toContain('paras.customer@example.com');

    const serialized = JSON.stringify(fake.recordedPayloads);
    expect(serialized).not.toContain('super-secret-smtp-password');
    expect(serialized).not.toContain('paras.customer@example.com');
    expect(serialized).not.toContain('Paneer Tikka');
  });
});
