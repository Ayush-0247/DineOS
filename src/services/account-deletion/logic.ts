export const ACCOUNT_DELETION_CONFIRMATION_PHRASE = 'DELETE MY ACCOUNT';
export const DEFAULT_GRACE_PERIOD_DAYS = 14;
export const MIN_GRACE_PERIOD_DAYS = 1;
export const MAX_GRACE_PERIOD_DAYS = 90;
export const DEFAULT_REAUTH_WINDOW_MINUTES = 15;
export const MAX_DELETION_ATTEMPTS = 5;

// FAILED is the terminal state for a request whose worker attempts are
// exhausted (MAX_DELETION_ATTEMPTS). It is not an active status, so it does
// not block a fresh deletion request, and an operator can requeue it after
// fixing the underlying cause (see docs/CUSTOMER_DATA_DELETION.md).
export type DeletionRequestStatus =
  | 'PENDING'
  | 'CANCELLED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED';

export interface RetentionPolicyCategory {
  category: string;
  action: 'DELETE' | 'ANONYMISE' | 'RETAIN_MINIMAL';
  summary: string;
  rationale: string;
}

export const CUSTOMER_DATA_RETENTION_POLICY: readonly RetentionPolicyCategory[] = [
  {
    category: 'Profile & contact details',
    action: 'ANONYMISE',
    summary: 'Name, phone number, and email are scrubbed and replaced with a redacted placeholder.',
    rationale: 'Removes personal identifiers while preserving referential integrity.',
  },
  {
    category: 'Saved favourites',
    action: 'DELETE',
    summary: 'All saved restaurant and menu favourites are permanently deleted.',
    rationale: 'Personal preference data with no legal retention requirement.',
  },
  {
    category: 'Order & receipt financials',
    action: 'RETAIN_MINIMAL',
    summary: 'Order totals, line items, payment statuses, and receipt numbers are kept; free-text order notes are cleared.',
    rationale: 'Required for tax accounting, restaurant reconciliation, and chargeback defense.',
  },
  {
    category: 'Feedback & reviews',
    action: 'ANONYMISE',
    summary: 'Written review text is cleared while aggregate numeric ratings remain.',
    rationale: 'Prevents free-text PII retention without distorting restaurant rating metrics.',
  },
  {
    category: 'Deletion audit log',
    action: 'RETAIN_MINIMAL',
    summary: 'Non-PII deletion request lifecycle timestamps and status transitions are recorded.',
    rationale: 'Provides verifiable compliance auditability without storing sensitive user data.',
  },
] as const;

export function resolveGracePeriodDays(raw: string | undefined = process.env.ACCOUNT_DELETION_GRACE_DAYS): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_GRACE_PERIOD_DAYS;
  }
  return Math.min(MAX_GRACE_PERIOD_DAYS, Math.max(MIN_GRACE_PERIOD_DAYS, parsed));
}

export function computeGracePeriodEnd(requestedAt: Date, graceDays = resolveGracePeriodDays()): string {
  const ms = graceDays * 24 * 60 * 60 * 1000;
  return new Date(requestedAt.getTime() + ms).toISOString();
}

// Cancellation is only allowed strictly before the grace-period deadline.
// At or after grace_period_ends_at the request is due for processing (the
// worker claims rows with grace_period_ends_at <= now), so cancelling then
// must be rejected rather than racing the worker.
export function isGracePeriodActive(
  gracePeriodEndsAt: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (!gracePeriodEndsAt) {
    return false;
  }
  const endsMs = Date.parse(gracePeriodEndsAt);
  return Number.isFinite(endsMs) && endsMs > now.getTime();
}

export function isConfirmationValid(phrase: string | undefined | null): boolean {
  return (phrase ?? '').trim().toUpperCase() === ACCOUNT_DELETION_CONFIRMATION_PHRASE;
}

export function isRecentAuthentication(
  lastSignInAt: string | null | undefined,
  now: Date = new Date(),
  maxMinutes: number = DEFAULT_REAUTH_WINDOW_MINUTES
): boolean {
  if (!lastSignInAt) {
    return false;
  }
  const signedInMs = Date.parse(lastSignInAt);
  if (!Number.isFinite(signedInMs)) {
    return false;
  }
  const ageMs = now.getTime() - signedInMs;
  return ageMs >= 0 && ageMs <= maxMinutes * 60 * 1000;
}

export function buildRedactedEmail(userId: string): string {
  return `deleted-${userId}@redacted.invalid`;
}

export function sanitizeDeletionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown deletion error');
  return raw
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\+?\d[\d\s-]{7,}\d/g, '[redacted-phone]')
    .slice(0, 240);
}
