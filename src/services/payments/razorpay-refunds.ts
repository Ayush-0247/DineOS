import 'server-only';
import type { RefundStatus } from '@/types/database';

// Plain fetch because the razorpay SDK cannot send per-request headers (idempotency key).
const API_BASE = 'https://api.razorpay.com/v1/payments';
const REQUEST_TIMEOUT_MS = 15000;
// 100 is the largest page Razorpay allows.
const LOOKUP_PAGE_SIZE = 100;
const LOOKUP_MAX_PAGES = 20;

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

interface RefundRequest {
  credentials: RazorpayCredentials;
  razorpayPaymentId: string;
  amountPaise: number;
  refundId: string;
}

export type RazorpayRefundAccepted = { providerRefundId: string; status: RefundStatus };

export type CreateRefundOutcome =
  | ({ kind: 'accepted' } & RazorpayRefundAccepted)
  | { kind: 'rejected'; reason: string }
  | { kind: 'unknown' };

export type FindRefundOutcome =
  | ({ kind: 'found' } & RazorpayRefundAccepted)
  | { kind: 'missing' }
  | { kind: 'unknown' };

interface RefundEntity {
  id?: unknown;
  amount?: unknown;
  payment_id?: unknown;
  status?: unknown;
  receipt?: unknown;
  notes?: { refund_id?: unknown } | null;
}

export function mapRazorpayRefundStatus(status: unknown): RefundStatus {
  if (status === 'processed') return 'PROCESSED';
  if (status === 'failed') return 'FAILED';
  return 'PENDING';
}

/** Returns null when there is no usable answer: network error, timeout or unparsable body. */
async function callRazorpay(
  path: string,
  credentials: RazorpayCredentials,
  init: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}
): Promise<{ status: number; ok: boolean; body: unknown } | null> {
  const auth = Buffer.from(`${credentials.keyId}:${credentials.keySecret}`).toString('base64');
  try {
    const res = await fetch(`${API_BASE}/${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Basic ${auth}` },
      cache: 'no-store',
      signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, ok: res.ok, body: await res.json() };
  } catch {
    return null;
  }
}

function toAccepted(entity: RefundEntity | null, req: RefundRequest): RazorpayRefundAccepted | null {
  if (
    !entity ||
    typeof entity.id !== 'string' ||
    !entity.id ||
    entity.amount !== req.amountPaise ||
    entity.payment_id !== req.razorpayPaymentId
  ) {
    return null;
  }
  return { providerRefundId: entity.id, status: mapRazorpayRefundStatus(entity.status) };
}

export async function createRazorpayRefund(req: RefundRequest): Promise<CreateRefundOutcome> {
  const res = await callRazorpay(
    `${encodeURIComponent(req.razorpayPaymentId)}/refund`,
    req.credentials,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Refund-Idempotency': req.refundId },
      body: JSON.stringify({
        amount: req.amountPaise,
        speed: 'normal',
        receipt: req.refundId,
        notes: { refund_id: req.refundId },
      }),
    }
  );
  if (!res) return { kind: 'unknown' };

  if (res.ok) {
    const accepted = toAccepted(res.body as RefundEntity | null, req);
    return accepted ? { kind: 'accepted', ...accepted } : { kind: 'unknown' };
  }

  // 408, 409 and 429 do not say whether the refund exists.
  if (res.status >= 400 && res.status < 500 && ![408, 409, 429].includes(res.status)) {
    const body = res.body as { error?: { description?: string } } | null;
    return { kind: 'rejected', reason: body?.error?.description || `HTTP ${res.status}` };
  }
  return { kind: 'unknown' };
}

/** Returns null unless the body is a well-formed page of refunds. */
function parseRefundPage(body: unknown): RefundEntity[] | null {
  const page = body as { count?: unknown; items?: unknown } | null;
  const items = page?.items;
  if (!Array.isArray(items) || items.length > LOOKUP_PAGE_SIZE) return null;
  // Razorpay reports the number of items in this page; a mismatch means a truncated body.
  if (page?.count !== undefined && page.count !== items.length) return null;
  const wellFormed = items.every((item) => typeof item?.id === 'string' && item.id);
  return wellFormed ? items : null;
}

/**
 * Searches every page of the payment's refunds. `missing` means Razorpay confirmed the end
 * of the list; an interrupted, malformed or over-budget lookup is always `unknown`.
 */
export async function findRazorpayRefund(
  req: RefundRequest & { providerRefundId: string | null }
): Promise<FindRefundOutcome> {
  // One deadline for the whole lookup, so extra pages cannot multiply the request time.
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  for (let page = 0; page < LOOKUP_MAX_PAGES; page++) {
    const skip = page * LOOKUP_PAGE_SIZE;
    const res = await callRazorpay(
      `${encodeURIComponent(req.razorpayPaymentId)}/refunds?count=${LOOKUP_PAGE_SIZE}${skip ? `&skip=${skip}` : ''}`,
      req.credentials,
      { signal }
    );
    const items = res?.ok ? parseRefundPage(res.body) : null;
    if (!items) return { kind: 'unknown' };

    const match = items.find((item) =>
      req.providerRefundId
        ? item.id === req.providerRefundId
        : item.receipt === req.refundId || item.notes?.refund_id === req.refundId
    );
    if (match) {
      const accepted = toAccepted(match, req);
      return accepted ? { kind: 'found', ...accepted } : { kind: 'unknown' };
    }

    // There is no has_more flag or total: only a page that is not full ends the list.
    if (items.length < LOOKUP_PAGE_SIZE) return { kind: 'missing' };
  }
  return { kind: 'unknown' };
}
