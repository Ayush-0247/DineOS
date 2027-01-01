import 'server-only';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapData, unwrapList, unwrapMaybe } from '@/lib/db';
import { sendReceiptEmail } from '@/lib/email/smtp';
import { DomainError } from '@/lib/errors';
import {
  isReceiptEmailFailureCode,
  maskEmailAddress,
  SAFE_RECEIPT_FAILURE_MESSAGES,
  type ReceiptEmailFailureCode,
} from '@/lib/receipts/email-template';
import { generateReceiptPdfBuffer } from '@/lib/receipts/pdf';
import { ensureReceiptForOrder } from '@/services/receipts';
import type {
  DbOrderRow,
  DbReceiptEmailDeliveryRow,
  ReceiptEmailDeliveryRecord,
} from '@/types/database';

export const RECEIPT_RESEND_COOLDOWN_SECONDS = 60;
export const STALE_PENDING_TIMEOUT_SECONDS = 120;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OrderOwnershipRow = Pick<
  DbOrderRow,
  'id' | 'restaurant_id' | 'customer_id' | 'status' | 'payment_status' | 'order_number'
>;

export interface CustomerReceiptEmailStatus {
  orderId: string;
  restaurantId: string;
  eligible: boolean;
  ineligibleReason: string | null;
  verifiedEmail: boolean;
  verifiedEmailMasked: string | null;
  hasActivePending: boolean;
  canSend: boolean;
  cooldownRemainingSeconds: number;
  latestDelivery: ReceiptEmailDeliveryRecord | null;
  deliveries: ReceiptEmailDeliveryRecord[];
}

export interface SendCustomerReceiptEmailResult {
  delivery: ReceiptEmailDeliveryRecord;
  replayed: boolean;
  deduplicated: boolean;
  verifiedEmailMasked: string;
  cooldownRemainingSeconds: number;
}

function toSafeFailureCode(value: unknown): ReceiptEmailFailureCode | null {
  if (value === null || value === undefined) return null;
  return isReceiptEmailFailureCode(value) ? value : 'SMTP_SEND_FAILED';
}

function mapDeliveryRecord(row: DbReceiptEmailDeliveryRow): ReceiptEmailDeliveryRecord {
  const safeCode = row.status === 'FAILED' ? toSafeFailureCode(row.failure_code) ?? 'SMTP_SEND_FAILED' : null;
  return {
    id: row.id,
    status: row.status,
    failureCode: safeCode,
    failureMessage: safeCode ? SAFE_RECEIPT_FAILURE_MESSAGES[safeCode] : null,
    isResend: Boolean(row.is_resend),
    requestedAt: row.requested_at,
    completedAt: row.completed_at,
    retryable: row.status === 'FAILED' && safeCode !== 'SMTP_NOT_CONFIGURED',
  };
}

function computeCooldownRemainingSeconds(
  deliveries: DbReceiptEmailDeliveryRow[],
  nowMs: number
): number {
  const lastSent = deliveries.find((row) => row.status === 'SENT');
  if (!lastSent) return 0;
  const sentAtMs = new Date(lastSent.completed_at ?? lastSent.requested_at).getTime();
  if (Number.isNaN(sentAtMs)) return 0;
  const elapsedSeconds = (nowMs - sentAtMs) / 1000;
  if (elapsedSeconds >= RECEIPT_RESEND_COOLDOWN_SECONDS) return 0;
  return Math.max(1, Math.ceil(RECEIPT_RESEND_COOLDOWN_SECONDS - elapsedSeconds));
}

function isStalePending(row: DbReceiptEmailDeliveryRow, nowMs: number): boolean {
  if (row.status !== 'PENDING') return false;
  const requestedMs = new Date(row.requested_at).getTime();
  if (Number.isNaN(requestedMs)) return true;
  return (nowMs - requestedMs) / 1000 >= STALE_PENDING_TIMEOUT_SECONDS;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === '23505';
}

function hasVerifiedEmail(user: AuthenticatedUser): user is AuthenticatedUser & { email: string } {
  return Boolean(user.email && user.email.trim() && user.emailConfirmedAt);
}

async function verifyCustomerOrderOwnershipAndScope(
  orderId: string,
  customerId: string,
  expectedRestaurantId?: string
): Promise<OrderOwnershipRow> {
  if (!UUID_REGEX.test(orderId)) {
    throw new DomainError('Order not found.', 404);
  }
  if (expectedRestaurantId && !UUID_REGEX.test(expectedRestaurantId)) {
    throw new DomainError('Order not found for this restaurant.', 404);
  }

  const db = requireSupabaseDb();
  const order = unwrapMaybe(
    await db
      .from('orders')
      .select('id, restaurant_id, customer_id, status, payment_status, order_number')
      .eq('id', orderId)
      .maybeSingle<OrderOwnershipRow>(),
    'receiptEmailFindOrder'
  );

  if (!order) {
    throw new DomainError('Order not found.', 404);
  }
  if (expectedRestaurantId && order.restaurant_id !== expectedRestaurantId) {
    throw new DomainError('Order not found for this restaurant.', 404);
  }
  if (!order.customer_id || order.customer_id !== customerId) {
    throw new DomainError('You do not have permission to access receipts for this order.', 403);
  }
  return order;
}

function checkOrderEligibility(order: OrderOwnershipRow): {
  eligible: boolean;
  ineligibleReason: string | null;
} {
  if (order.status === 'CANCELLED' && order.payment_status !== 'SUCCESS') {
    return {
      eligible: false,
      ineligibleReason: 'Cancelled unpaid orders are not eligible for receipt emails.',
    };
  }
  return { eligible: true, ineligibleReason: null };
}

async function listRecentDeliveries(
  restaurantId: string,
  orderId: string,
  customerId: string
): Promise<DbReceiptEmailDeliveryRow[]> {
  const db = requireSupabaseDb();
  return unwrapList(
    await db
      .from('receipt_email_deliveries')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .eq('order_id', orderId)
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false })
      .limit(10)
      .returns<DbReceiptEmailDeliveryRow[]>(),
    'receiptEmailListDeliveries'
  );
}

export async function getCustomerReceiptEmailStatus(
  orderId: string,
  user: AuthenticatedUser,
  options?: { restaurantId?: string; nowMs?: number }
): Promise<CustomerReceiptEmailStatus> {
  const nowMs = options?.nowMs ?? Date.now();
  const order = await verifyCustomerOrderOwnershipAndScope(orderId, user.id, options?.restaurantId);
  const { eligible, ineligibleReason } = checkOrderEligibility(order);
  const verified = hasVerifiedEmail(user);
  const verifiedEmailMasked = verified ? maskEmailAddress(user.email) : null;
  const rows = await listRecentDeliveries(order.restaurant_id, order.id, user.id);
  const deliveries = rows.map(mapDeliveryRecord);
  const cooldownRemainingSeconds = computeCooldownRemainingSeconds(rows, nowMs);
  const hasActivePending = rows.some((row) => row.status === 'PENDING' && !isStalePending(row, nowMs));

  return {
    orderId: order.id,
    restaurantId: order.restaurant_id,
    eligible,
    ineligibleReason,
    verifiedEmail: verified,
    verifiedEmailMasked,
    hasActivePending,
    canSend: eligible && verified && !hasActivePending && cooldownRemainingSeconds === 0,
    cooldownRemainingSeconds,
    latestDelivery: deliveries[0] ?? null,
    deliveries,
  };
}

export async function sendCustomerReceiptEmail(params: {
  orderId: string;
  user: AuthenticatedUser;
  idempotencyKey?: string;
  restaurantId?: string;
  nowMs?: number;
}): Promise<SendCustomerReceiptEmailResult> {
  const { orderId, user, restaurantId } = params;
  const nowMs = params.nowMs ?? Date.now();

  if (!hasVerifiedEmail(user)) {
    throw new DomainError(
      'Verify your account email address before requesting an emailed receipt.',
      403
    );
  }
  const verifiedEmail = user.email.trim();
  const verifiedEmailMasked = maskEmailAddress(verifiedEmail);

  const order = await verifyCustomerOrderOwnershipAndScope(orderId, user.id, restaurantId);
  const { eligible, ineligibleReason } = checkOrderEligibility(order);
  if (!eligible) {
    throw new DomainError(ineligibleReason || 'This order is not eligible for receipt emails.', 409);
  }

  const db = requireSupabaseDb();
  const idempotencyKey = params.idempotencyKey?.trim() || randomUUID();

  // 1. Idempotency replay check scoped to restaurant + order.
  const existingByKey = unwrapMaybe(
    await db
      .from('receipt_email_deliveries')
      .select('*')
      .eq('restaurant_id', order.restaurant_id)
      .eq('order_id', order.id)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle<DbReceiptEmailDeliveryRow>(),
    'receiptEmailFindByKey'
  );

  const recentRows = await listRecentDeliveries(order.restaurant_id, order.id, user.id);
  const cooldownRemainingSeconds = computeCooldownRemainingSeconds(recentRows, nowMs);

  if (existingByKey) {
    return {
      delivery: mapDeliveryRecord(existingByKey),
      replayed: true,
      deduplicated: false,
      verifiedEmailMasked,
      cooldownRemainingSeconds,
    };
  }

  // 2. Check active pending delivery or resend cooldown.
  for (const row of recentRows) {
    if (row.status === 'PENDING') {
      if (!isStalePending(row, nowMs)) {
        return {
          delivery: mapDeliveryRecord(row),
          replayed: false,
          deduplicated: true,
          verifiedEmailMasked,
          cooldownRemainingSeconds,
        };
      }
      // Clear stale pending rows so an interrupted process cannot permanently block future resends.
      await db
        .from('receipt_email_deliveries')
        .update({
          status: 'FAILED',
          failure_code: 'SMTP_TIMEOUT',
          completed_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        })
        .eq('id', row.id)
        .eq('restaurant_id', order.restaurant_id)
        .eq('status', 'PENDING');
    }
  }

  if (cooldownRemainingSeconds > 0) {
    const lastSent = recentRows.find((row) => row.status === 'SENT');
    if (lastSent) {
      return {
        delivery: mapDeliveryRecord(lastSent),
        replayed: false,
        deduplicated: true,
        verifiedEmailMasked,
        cooldownRemainingSeconds,
      };
    }
  }

  const isResend = recentRows.some((row) => row.status === 'SENT');

  // 3. Build/load persisted receipt snapshot (never trust client-submitted totals or items).
  const receipt = await ensureReceiptForOrder(order.id);
  if (receipt.restaurantId !== order.restaurant_id || receipt.orderId !== order.id) {
    throw new DomainError('Receipt does not match the requested order.', 403);
  }

  // 4. Reserve PENDING delivery record atomically before calling SMTP.
  const nowIso = new Date(nowMs).toISOString();
  const insertResult = await db
    .from('receipt_email_deliveries')
    .insert({
      restaurant_id: order.restaurant_id,
      order_id: order.id,
      receipt_id: receipt.id,
      customer_id: user.id,
      status: 'PENDING',
      failure_code: null,
      idempotency_key: idempotencyKey,
      is_resend: isResend,
      requested_at: nowIso,
      updated_at: nowIso,
    })
    .select('*')
    .single<DbReceiptEmailDeliveryRow>();

  if (insertResult.error) {
    if (isUniqueConstraintError(insertResult.error)) {
      const replayRow = unwrapMaybe(
        await db
          .from('receipt_email_deliveries')
          .select('*')
          .eq('restaurant_id', order.restaurant_id)
          .eq('order_id', order.id)
          .eq('idempotency_key', idempotencyKey)
          .maybeSingle<DbReceiptEmailDeliveryRow>(),
        'receiptEmailReplayAfterConflict'
      );
      if (replayRow) {
        return {
          delivery: mapDeliveryRecord(replayRow),
          replayed: true,
          deduplicated: false,
          verifiedEmailMasked,
          cooldownRemainingSeconds,
        };
      }
      const pendingRow = unwrapMaybe(
        await db
          .from('receipt_email_deliveries')
          .select('*')
          .eq('restaurant_id', order.restaurant_id)
          .eq('order_id', order.id)
          .eq('status', 'PENDING')
          .maybeSingle<DbReceiptEmailDeliveryRow>(),
        'receiptEmailPendingAfterConflict'
      );
      if (pendingRow) {
        return {
          delivery: mapDeliveryRecord(pendingRow),
          replayed: false,
          deduplicated: true,
          verifiedEmailMasked,
          cooldownRemainingSeconds,
        };
      }
    }
    unwrapData(insertResult, 'receiptEmailInsertPending');
  }

  const pendingDelivery = unwrapData<DbReceiptEmailDeliveryRow>(
    insertResult,
    'receiptEmailInsertPending'
  );

  // 5. Render PDF strictly from persisted receipt snapshot.
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await generateReceiptPdfBuffer({
      receiptNumber: receipt.receiptNumber,
      documentType: receipt.documentType,
      generatedAtIso: receipt.generatedAt,
      snapshot: receipt.snapshotData,
    });
  } catch {
    const failedAtIso = new Date(params.nowMs ?? Date.now()).toISOString();
    const failedRow = unwrapData<DbReceiptEmailDeliveryRow>(
      await db
        .from('receipt_email_deliveries')
        .update({
          status: 'FAILED',
          failure_code: 'PDF_GENERATION_FAILED',
          completed_at: failedAtIso,
          updated_at: failedAtIso,
        })
        .eq('id', pendingDelivery.id)
        .eq('restaurant_id', order.restaurant_id)
        .select('*')
        .single<DbReceiptEmailDeliveryRow>(),
      'receiptEmailMarkPdfFailed'
    );
    return {
      delivery: mapDeliveryRecord(failedRow),
      replayed: false,
      deduplicated: false,
      verifiedEmailMasked,
      cooldownRemainingSeconds: 0,
    };
  }

  // 6. Send via server-side SMTP (Nodemailer) strictly to the verified account email.
  const sendResult = await sendReceiptEmail({
    to: verifiedEmail,
    restaurantName: receipt.snapshotData.restaurant.name,
    receiptNumber: receipt.receiptNumber,
    documentType: receipt.documentType,
    generatedAtIso: receipt.generatedAt,
    snapshot: receipt.snapshotData,
    pdfBuffer,
  });

  const completedIso = new Date(params.nowMs ?? Date.now()).toISOString();
  if (sendResult.sent) {
    const sentRow = unwrapData<DbReceiptEmailDeliveryRow>(
      await db
        .from('receipt_email_deliveries')
        .update({
          status: 'SENT',
          failure_code: null,
          provider_message_id: sendResult.messageId ?? null,
          completed_at: completedIso,
          updated_at: completedIso,
        })
        .eq('id', pendingDelivery.id)
        .eq('restaurant_id', order.restaurant_id)
        .select('*')
        .single<DbReceiptEmailDeliveryRow>(),
      'receiptEmailMarkSent'
    );
    return {
      delivery: mapDeliveryRecord(sentRow),
      replayed: false,
      deduplicated: false,
      verifiedEmailMasked,
      cooldownRemainingSeconds: RECEIPT_RESEND_COOLDOWN_SECONDS,
    };
  }

  const safeCode = toSafeFailureCode(sendResult.reason) ?? 'SMTP_SEND_FAILED';
  const failedRow = unwrapData<DbReceiptEmailDeliveryRow>(
    await db
      .from('receipt_email_deliveries')
      .update({
        status: 'FAILED',
        failure_code: safeCode,
        completed_at: completedIso,
        updated_at: completedIso,
      })
      .eq('id', pendingDelivery.id)
      .eq('restaurant_id', order.restaurant_id)
      .select('*')
      .single<DbReceiptEmailDeliveryRow>(),
    'receiptEmailMarkFailed'
  );
  return {
    delivery: mapDeliveryRecord(failedRow),
    replayed: false,
    deduplicated: false,
    verifiedEmailMasked,
    cooldownRemainingSeconds: 0,
  };
}
