import 'server-only';
import { randomBytes } from 'node:crypto';
import { requireSupabaseDb } from '@/lib/db';
import type { AuthenticatedUser } from '@/lib/auth/session';
import {
  buildRedactedEmail,
  computeGracePeriodEnd,
  CUSTOMER_DATA_RETENTION_POLICY,
  isConfirmationValid,
  isGracePeriodActive,
  isRecentAuthentication,
  MAX_DELETION_ATTEMPTS,
  resolveGracePeriodDays,
  sanitizeDeletionError,
  type DeletionRequestStatus,
  type RetentionPolicyCategory,
} from './logic';

export interface AccountDeletionRequestRecord {
  id: string;
  user_id: string;
  status: DeletionRequestStatus;
  requested_at: string;
  grace_period_ends_at: string;
  reauthenticated_at: string | null;
  cancelled_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  attempts: number;
  last_error: string | null;
  processing_lease_expires_at?: string | null;
}

export interface AccountDeletionStatusResponse {
  gracePeriodDays: number;
  retentionPolicy: readonly RetentionPolicyCategory[];
  activeRequest: {
    id: string;
    status: DeletionRequestStatus;
    requestedAt: string;
    gracePeriodEndsAt: string;
    cancelledAt: string | null;
    completedAt: string | null;
    failedAt: string | null;
  } | null;
}

export class AccountDeletionError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'AccountDeletionError';
    this.statusCode = statusCode;
  }
}

function toPublicRequest(row: AccountDeletionRequestRecord | null): AccountDeletionStatusResponse['activeRequest'] {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    requestedAt: row.requested_at,
    gracePeriodEndsAt: row.grace_period_ends_at,
    cancelledAt: row.cancelled_at,
    completedAt: row.completed_at,
    failedAt: row.failed_at ?? null,
  };
}

export async function getAccountDeletionStatus(userId: string): Promise<AccountDeletionStatusResponse> {
  const db = requireSupabaseDb();
  const { data, error } = await db
    .from('account_deletion_requests')
    .select('id, user_id, status, requested_at, grace_period_ends_at, reauthenticated_at, cancelled_at, completed_at, failed_at, attempts, last_error')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle<AccountDeletionRequestRecord>();

  if (error) {
    throw new AccountDeletionError('Failed to load account deletion status.', 500);
  }

  return {
    gracePeriodDays: resolveGracePeriodDays(),
    retentionPolicy: CUSTOMER_DATA_RETENTION_POLICY,
    activeRequest: toPublicRequest(data ?? null),
  };
}

export async function requestAccountDeletion(
  user: AuthenticatedUser,
  input: {
    confirmationPhrase?: string;
    lastSignInAt?: string | null;
    reauthenticated?: boolean;
    now?: Date;
  }
): Promise<AccountDeletionStatusResponse> {
  if (!isConfirmationValid(input.confirmationPhrase)) {
    throw new AccountDeletionError(
      'Please type "DELETE MY ACCOUNT" exactly to confirm account deletion.',
      400
    );
  }

  const now = input.now ?? new Date();
  const hasRecentAuth =
    input.reauthenticated === true || isRecentAuthentication(input.lastSignInAt, now);
  if (!hasRecentAuth) {
    throw new AccountDeletionError(
      'Recent authentication is required before requesting account deletion. Please sign in again and retry.',
      401
    );
  }

  const db = requireSupabaseDb();

  // Idempotency: return existing PENDING/PROCESSING request without creating duplicates
  const { data: existing, error: lookupError } = await db
    .from('account_deletion_requests')
    .select('id, user_id, status, requested_at, grace_period_ends_at, reauthenticated_at, cancelled_at, completed_at, failed_at, attempts, last_error')
    .eq('user_id', user.id)
    .in('status', ['PENDING', 'PROCESSING'])
    .limit(1)
    .maybeSingle<AccountDeletionRequestRecord>();

  if (lookupError) {
    throw new AccountDeletionError('Failed to verify existing deletion requests.', 500);
  }

  if (existing) {
    return {
      gracePeriodDays: resolveGracePeriodDays(),
      retentionPolicy: CUSTOMER_DATA_RETENTION_POLICY,
      activeRequest: toPublicRequest(existing),
    };
  }

  const gracePeriodDays = resolveGracePeriodDays();
  const requestedAtIso = now.toISOString();
  const graceEndsIso = computeGracePeriodEnd(now, gracePeriodDays);

  const { data: inserted, error: insertError } = await db
    .from('account_deletion_requests')
    .insert({
      user_id: user.id,
      status: 'PENDING',
      requested_at: requestedAtIso,
      grace_period_ends_at: graceEndsIso,
      reauthenticated_at: requestedAtIso,
      retention_snapshot: {
        gracePeriodDays,
        categories: CUSTOMER_DATA_RETENTION_POLICY.map((c) => ({
          category: c.category,
          action: c.action,
        })),
      },
      updated_at: requestedAtIso,
    })
    .select('id, user_id, status, requested_at, grace_period_ends_at, reauthenticated_at, cancelled_at, completed_at, failed_at, attempts, last_error')
    .single<AccountDeletionRequestRecord>();

  if (insertError || !inserted) {
    throw new AccountDeletionError('Could not create account deletion request.', 500);
  }

  return {
    gracePeriodDays,
    retentionPolicy: CUSTOMER_DATA_RETENTION_POLICY,
    activeRequest: toPublicRequest(inserted),
  };
}

export async function cancelAccountDeletion(
  userId: string,
  now: Date = new Date()
): Promise<AccountDeletionStatusResponse> {
  const db = requireSupabaseDb();
  const { data: existing, error: lookupError } = await db
    .from('account_deletion_requests')
    .select('id, user_id, status, requested_at, grace_period_ends_at, reauthenticated_at, cancelled_at, completed_at, failed_at, attempts, last_error')
    .eq('user_id', userId)
    .eq('status', 'PENDING')
    .limit(1)
    .maybeSingle<AccountDeletionRequestRecord>();

  if (lookupError) {
    throw new AccountDeletionError('Failed to look up deletion request.', 500);
  }

  if (!existing) {
    throw new AccountDeletionError('No pending account deletion request found to cancel.', 404);
  }

  // Grace-period deadline enforcement: once grace_period_ends_at has
  // elapsed the request is due for processing and can no longer be
  // cancelled, even if the worker has not claimed it yet.
  if (!isGracePeriodActive(existing.grace_period_ends_at, now)) {
    throw new AccountDeletionError(
      'The grace period for this account deletion request has expired, so it can no longer be cancelled.',
      409
    );
  }

  const nowIso = now.toISOString();
  // The deadline is also enforced atomically in the update itself
  // (grace_period_ends_at > now), so a cancellation that races the
  // deadline or the worker claim matches zero rows instead of
  // cancelling a request that is already due.
  const { data: updated, error: updateError } = await db
    .from('account_deletion_requests')
    .update({
      status: 'CANCELLED',
      cancelled_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', existing.id)
    .eq('user_id', userId)
    .eq('status', 'PENDING')
    .gt('grace_period_ends_at', nowIso)
    .select('id, user_id, status, requested_at, grace_period_ends_at, reauthenticated_at, cancelled_at, completed_at, failed_at, attempts, last_error')
    .maybeSingle<AccountDeletionRequestRecord>();

  if (updateError) {
    throw new AccountDeletionError('Failed to cancel pending deletion request.', 500);
  }

  if (!updated) {
    throw new AccountDeletionError(
      'The grace period for this account deletion request has expired, so it can no longer be cancelled.',
      409
    );
  }

  return {
    gracePeriodDays: resolveGracePeriodDays(),
    retentionPolicy: CUSTOMER_DATA_RETENTION_POLICY,
    activeRequest: toPublicRequest(updated),
  };
}

export interface ProcessDeletionsSummary {
  processed: number;
  completed: number;
  failed: number;
  skipped: number;
  // Requests moved to the terminal FAILED state in this run because their
  // attempts were exhausted (including stale exhausted rows swept below).
  exhausted: number;
}

// A PROCESSING request that has used all attempts and has not been touched
// for this long is no longer being worked on (its final failure update was
// lost, e.g. the database was briefly unavailable), so it is safe to move
// it to the terminal FAILED state instead of leaving it PROCESSING forever.
const EXHAUSTED_SWEEP_STALE_MS = 60 * 60 * 1000;

// How long a worker's claim on a PROCESSING request stays exclusively
// theirs. A second cron invocation that fetches the request while the
// lease is still running cannot claim it (the lease condition is part of
// the atomic claim update below); the request only becomes eligible for
// retry once the lease has expired, which also covers a worker that died
// mid-attempt. The lease is cleared when the attempt finishes, so a
// recorded failure can be retried by the next cron run immediately.
const PROCESSING_LEASE_MS = 30 * 60 * 1000;

export async function processDueAccountDeletions(
  now: Date = new Date(),
  batchSize = 25
): Promise<ProcessDeletionsSummary> {
  const db = requireSupabaseDb();
  const nowIso = now.toISOString();
  const summary: ProcessDeletionsSummary = {
    processed: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    exhausted: 0,
  };

  // Terminal-state sweep: requests that exhausted their attempts but are
  // still PROCESSING (their final failure transition never landed) move to
  // FAILED once they are stale, so no request is left PROCESSING
  // indefinitely. The staleness guard keeps this from touching a worker
  // that is still running its final attempt.
  const staleBeforeIso = new Date(now.getTime() - EXHAUSTED_SWEEP_STALE_MS).toISOString();
  const { data: swept, error: sweepError } = await db
    .from('account_deletion_requests')
    // last_error is intentionally left untouched so the original sanitized
    // failure cause is preserved for operator review.
    .update({
      status: 'FAILED',
      failed_at: nowIso,
      processing_lease_expires_at: null,
      updated_at: nowIso,
    })
    .eq('status', 'PROCESSING')
    .gte('attempts', MAX_DELETION_ATTEMPTS)
    .lt('updated_at', staleBeforeIso)
    .select('id')
    .returns<Array<{ id: string }>>();

  if (sweepError) {
    throw new AccountDeletionError('Failed to finalize exhausted account deletion requests.', 500);
  }
  summary.exhausted += swept?.length ?? 0;

  const { data: dueRequests, error: fetchError } = await db
    .from('account_deletion_requests')
    .select('id, user_id, status, requested_at, grace_period_ends_at, reauthenticated_at, cancelled_at, completed_at, failed_at, attempts, last_error, processing_lease_expires_at')
    .in('status', ['PENDING', 'PROCESSING'])
    .lte('grace_period_ends_at', nowIso)
    .lt('attempts', MAX_DELETION_ATTEMPTS)
    .order('grace_period_ends_at', { ascending: true })
    .limit(batchSize)
    .returns<AccountDeletionRequestRecord[]>();

  if (fetchError) {
    throw new AccountDeletionError('Failed to query due account deletion requests.', 500);
  }

  for (const req of dueRequests ?? []) {
    if (req.status === 'COMPLETED' || req.status === 'CANCELLED' || req.status === 'FAILED') {
      summary.skipped += 1;
      continue;
    }

    const nextAttempts = (req.attempts ?? 0) + 1;

    // Atomic compare-and-swap claim with a processing lease: the update
    // only lands if the row is still in the exact state this worker
    // fetched (same status and same attempts counter) AND, for a
    // PROCESSING request, its previous claim's lease has expired (or was
    // never set, e.g. an operator-requeued row). A cancellation after the
    // fetch (PENDING -> CANCELLED), a concurrent worker that claimed the
    // request first (status/attempts already advanced), or a second cron
    // invocation that starts while the first worker is still processing
    // (lease still in the future) all make the claim match zero rows, so
    // this worker skips the request instead of overwriting CANCELLED or
    // processing the same deletion twice. The lease expiry is checked in
    // the update itself, not just against the fetched row, so it cannot
    // race with the first worker's claim.
    const leaseExpiresIso = new Date(now.getTime() + PROCESSING_LEASE_MS).toISOString();
    let claimQuery = db
      .from('account_deletion_requests')
      .update({
        status: 'PROCESSING',
        attempts: nextAttempts,
        processing_lease_expires_at: leaseExpiresIso,
        updated_at: nowIso,
      })
      .eq('id', req.id)
      .eq('user_id', req.user_id)
      .eq('status', req.status)
      .eq('attempts', req.attempts ?? 0);
    if (req.status === 'PROCESSING') {
      claimQuery =
        req.processing_lease_expires_at == null
          ? claimQuery.is('processing_lease_expires_at', null)
          : claimQuery.lt('processing_lease_expires_at', nowIso);
    }
    const { data: claimed, error: claimError } = await claimQuery
      .select('id')
      .maybeSingle<{ id: string }>();

    if (claimError) {
      summary.failed += 1;
      continue;
    }

    if (!claimed) {
      summary.skipped += 1;
      continue;
    }

    summary.processed += 1;

    try {
      // 1. Delete non-essential personal preference rows
      const favRes = await db.from('customer_favourites').delete().eq('user_id', req.user_id);
      if (favRes.error) throw favRes.error;

      // 2. Scrub free-text order notes while keeping financial totals & items intact
      const ordersRes = await db
        .from('orders')
        .update({ special_instructions: null, updated_at: nowIso })
        .eq('customer_id', req.user_id);
      if (ordersRes.error) throw ordersRes.error;

      // 3. Scrub free-text feedback reviews while preserving numeric ratings
      const feedbackRes = await db
        .from('feedback')
        .update({ review: null, updated_at: nowIso })
        .eq('customer_id', req.user_id);
      if (feedbackRes.error) throw feedbackRes.error;

      // 4. Anonymise profile PII while keeping referential FK integrity
      const redactedEmail = buildRedactedEmail(req.user_id);
      const profileRes = await db
        .from('profiles')
        .update({
          full_name: 'Deleted User',
          phone: null,
          email: redactedEmail,
          deleted_at: nowIso,
          anonymized_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', req.user_id);
      if (profileRes.error) throw profileRes.error;

      // 5. Disable & scrub the Supabase Auth account without triggering ON DELETE CASCADE
      //    so required financial records (orders/payments/receipts) and audit trails remain intact.
      const adminAuth = (db as unknown as {
        auth?: {
          admin?: {
            updateUserById?: (
              uid: string,
              attrs: Record<string, unknown>
            ) => Promise<{ error: { message?: string } | null }>;
          };
        };
      }).auth?.admin;

      if (!adminAuth?.updateUserById) {
        throw new Error('Supabase Auth admin client is unavailable to disable deleted user.');
      }

      const authUpdateRes = await adminAuth.updateUserById(req.user_id, {
        email: redactedEmail,
        email_confirm: true,
        phone: '',
        password: randomBytes(32).toString('hex'),
        ban_duration: '876000h',
        user_metadata: { full_name: 'Deleted User', deleted: true, anonymized_at: nowIso },
        app_metadata: { deleted: true, anonymized_at: nowIso },
      });
      if (authUpdateRes.error) {
        throw new Error(authUpdateRes.error.message || 'Failed to disable Supabase Auth user.');
      }

      // Revoke every existing session. auth.admin.signOut() cannot do this
      // from the worker: it requires the user's own JWT, which the worker
      // does not have, and a ban alone does not revoke existing sessions.
      // Instead the service-role-only RPC deletes the user's auth.sessions
      // rows (refresh tokens cascade from sessions), so no session can be
      // refreshed into a new access token. A failure here fails the whole
      // attempt for retry rather than being silently ignored. Note an
      // already-issued access JWT cannot be revoked and stays valid until
      // it expires; see docs/CUSTOMER_DATA_DELETION.md.
      const revokeRes = await db.rpc('rpc_revoke_user_auth_sessions', {
        p_user_id: req.user_id,
      });
      if (revokeRes.error) {
        throw new Error(
          revokeRes.error.message || 'Failed to revoke Supabase Auth sessions for deleted user.'
        );
      }

      // 6. Record a non-PII audit event in staff_audit_logs (the project's
      //    existing audit table) before completion, so a completed deletion
      //    always has a corresponding audit trail entry. This insert is
      //    idempotent: a partial unique index
      //    (uq_staff_audit_logs_account_deletion_completed) allows only one
      //    completion event per deletion request, so if a previous attempt
      //    inserted the event but then failed before marking the request
      //    COMPLETED, the retry hits a unique violation (23505) here and
      //    treats the event as already recorded instead of duplicating it.
      const auditRes = await db.from('staff_audit_logs').insert({
        restaurant_id: null,
        actor_user_id: req.user_id,
        action: 'customer.account_deletion_completed',
        entity_type: 'account_deletion_request',
        entity_id: req.id,
        metadata: { attempts: nextAttempts },
      });
      if (auditRes.error && auditRes.error.code !== '23505') throw auditRes.error;

      // 7. Mark request COMPLETED only after Auth account is disabled, PII
      //    is scrubbed and the audit event is written. The status/attempts
      //    guards ensure only the worker that owns this claim completes it.
      const doneRes = await db
        .from('account_deletion_requests')
        .update({
          status: 'COMPLETED',
          completed_at: nowIso,
          last_error: null,
          processing_lease_expires_at: null,
          updated_at: nowIso,
        })
        .eq('id', req.id)
        .eq('user_id', req.user_id)
        .eq('status', 'PROCESSING')
        .eq('attempts', nextAttempts)
        .select('id')
        .maybeSingle<{ id: string }>();
      if (doneRes.error) throw doneRes.error;
      if (!doneRes.data) {
        throw new Error('Account deletion claim was lost before completion.');
      }

      summary.completed += 1;
    } catch (err) {
      const failedAtIso = new Date().toISOString();
      const exhausted = nextAttempts >= MAX_DELETION_ATTEMPTS;
      // On the final attempt the request moves to the terminal FAILED
      // state (with failed_at and the sanitized error retained for
      // operator review/requeue) instead of staying PROCESSING forever.
      // Earlier attempts stay PROCESSING so the next cron run retries.
      await db
        .from('account_deletion_requests')
        .update(
          exhausted
            ? {
                status: 'FAILED',
                failed_at: failedAtIso,
                last_error: sanitizeDeletionError(err),
                processing_lease_expires_at: null,
                updated_at: failedAtIso,
              }
            : {
                last_error: sanitizeDeletionError(err),
                processing_lease_expires_at: null,
                updated_at: failedAtIso,
              }
        )
        .eq('id', req.id)
        .eq('user_id', req.user_id)
        .eq('status', 'PROCESSING')
        .eq('attempts', nextAttempts);
      summary.failed += 1;
      if (exhausted) {
        summary.exhausted += 1;
      }
    }
  }

  return summary;
}
