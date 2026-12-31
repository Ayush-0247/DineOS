import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_CONFIRMATION_PHRASE,
  buildRedactedEmail,
  computeGracePeriodEnd,
  CUSTOMER_DATA_RETENTION_POLICY,
  isConfirmationValid,
  isRecentAuthentication,
  resolveGracePeriodDays,
  sanitizeDeletionError,
} from '@/services/account-deletion/logic';

const mocks = vi.hoisted(() => ({
  requireSupabaseDb: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  requireSupabaseDb: mocks.requireSupabaseDb,
}));

import {
  AccountDeletionError,
  cancelAccountDeletion,
  processDueAccountDeletions,
  requestAccountDeletion,
} from '@/services/account-deletion';

beforeEach(() => {
  mocks.requireSupabaseDb.mockReset();
});

// Chainable, thenable Supabase query-builder mock: any number of .eq() calls,
// optionally ending in .select().maybeSingle(), or awaited directly.
function eqChain(result: { data?: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {
    eq: () => chain,
    select: () => ({ maybeSingle: async () => result }),
    then: (resolve: (v: unknown) => void) => resolve(result),
  };
  return chain;
}

function dueRequestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'req-due',
    user_id: 'cust-1',
    status: 'PENDING',
    requested_at: '2026-12-01T00:00:00.000Z',
    grace_period_ends_at: '2026-12-15T00:00:00.000Z',
    reauthenticated_at: '2026-12-01T00:00:00.000Z',
    cancelled_at: null,
    completed_at: null,
    attempts: 0,
    last_error: null,
    ...overrides,
  };
}

// Worker DB mock. claimData=null simulates losing the atomic claim
// (cancelled after fetch, or a concurrent worker claimed first).
function workerDb(options: {
  dueRows: unknown[];
  claimData?: unknown;
  authError?: { message: string } | null;
  ops?: Array<{ table: string; op: string; payload?: unknown }>;
  reqUpdates?: Array<Record<string, unknown>>;
  authUpdates?: Array<{ uid: string; attrs: Record<string, unknown> }>;
  // Shared audit-event store enforcing the migration's partial unique index:
  // a second completion event for the same request returns 23505.
  auditStore?: Array<Record<string, unknown>>;
  auditError?: { code: string; message: string } | null;
  // Shared counter: fail this many COMPLETED updates before succeeding.
  completionFailures?: { remaining: number };
}) {
  const claimData = options.claimData === undefined ? { id: 'req-due' } : options.claimData;
  return {
    auth: {
      admin: {
        updateUserById: async (uid: string, attrs: Record<string, unknown>) => {
          options.authUpdates?.push({ uid, attrs });
          return { error: options.authError ?? null };
        },
        signOut: async () => ({ error: null }),
      },
    },
    from: (table: string) => {
      if (table === 'account_deletion_requests') {
        return {
          select: () => ({
            in: () => ({
              lte: () => ({
                lt: () => ({
                  order: () => ({
                    limit: () => ({
                      returns: async () => ({ data: options.dueRows, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            options.ops?.push({ table, op: 'update', payload });
            options.reqUpdates?.push(payload);
            if (
              payload.status === 'COMPLETED' &&
              options.completionFailures &&
              options.completionFailures.remaining > 0
            ) {
              options.completionFailures.remaining -= 1;
              return eqChain({
                data: null,
                error: { message: 'completion update failed' },
              });
            }
            const isClaim = payload.status === 'PROCESSING';
            return eqChain({ data: isClaim ? claimData : { id: 'req-due' }, error: null });
          },
        };
      }
      return {
        delete: () => {
          options.ops?.push({ table, op: 'delete' });
          return { eq: async () => ({ error: null }) };
        },
        update: (payload: unknown) => {
          options.ops?.push({ table, op: 'update', payload });
          return { eq: async () => ({ error: null }) };
        },
        insert: async (payload: unknown) => {
          options.ops?.push({ table, op: 'insert', payload });
          if (table === 'staff_audit_logs') {
            if (options.auditError) return { error: options.auditError };
            const row = payload as Record<string, unknown>;
            const duplicate = options.auditStore?.some(
              (existing) =>
                existing.action === row.action &&
                existing.entity_type === row.entity_type &&
                existing.entity_id === row.entity_id
            );
            if (duplicate) {
              return {
                error: {
                  code: '23505',
                  message:
                    'duplicate key value violates unique constraint "uq_staff_audit_logs_account_deletion_completed"',
                },
              };
            }
            options.auditStore?.push(row);
          }
          return { error: null };
        },
      };
    },
  };
}

describe('account deletion logic (#155)', () => {
  it('validates confirmation phrase, grace period bounds, and recent authentication', () => {
    expect(isConfirmationValid(ACCOUNT_DELETION_CONFIRMATION_PHRASE)).toBe(true);
    expect(isConfirmationValid(' delete my account ')).toBe(true);
    expect(isConfirmationValid('delete')).toBe(false);

    expect(resolveGracePeriodDays(undefined)).toBe(14);
    expect(resolveGracePeriodDays('0')).toBe(1);
    expect(resolveGracePeriodDays('120')).toBe(90);
    expect(resolveGracePeriodDays('7')).toBe(7);

    const base = new Date('2026-12-30T00:00:00.000Z');
    expect(computeGracePeriodEnd(base, 7)).toBe('2027-01-06T00:00:00.000Z');

    expect(isRecentAuthentication('2026-12-29T23:50:00.000Z', base, 15)).toBe(true);
    expect(isRecentAuthentication('2026-12-29T23:30:00.000Z', base, 15)).toBe(false);
    expect(isRecentAuthentication(null, base, 15)).toBe(false);
  });

  it('scrubs email and phone PII from error messages and builds redacted placeholders', () => {
    expect(buildRedactedEmail('u-123')).toBe('deleted-u-123@redacted.invalid');
    const scrubbed = sanitizeDeletionError(
      new Error('Failed for alice@example.com phone +91 98765 43210')
    );
    expect(scrubbed).not.toContain('alice@example.com');
    expect(scrubbed).not.toContain('98765');
    expect(scrubbed).toContain('[redacted-email]');
    expect(scrubbed).toContain('[redacted-phone]');
  });

  it('documents deletion, anonymisation, and minimal retention categories', () => {
    const actions = new Set(CUSTOMER_DATA_RETENTION_POLICY.map((c) => c.action));
    expect(actions.has('DELETE')).toBe(true);
    expect(actions.has('ANONYMISE')).toBe(true);
    expect(actions.has('RETAIN_MINIMAL')).toBe(true);
  });
});

describe('account deletion service workflow (#155)', () => {
  it('rejects missing confirmation phrase or stale authentication', async () => {
    const user = {
      id: 'cust-1',
      email: 'cust@example.com',
      phone: null,
      fullName: 'Cust',
      emailConfirmedAt: null,
    };

    await expect(
      requestAccountDeletion(user, {
        confirmationPhrase: 'wrong',
        reauthenticated: true,
      })
    ).rejects.toThrow(AccountDeletionError);

    await expect(
      requestAccountDeletion(user, {
        confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE,
        lastSignInAt: '2026-12-01T00:00:00.000Z',
        now: new Date('2026-12-30T00:00:00.000Z'),
      })
    ).rejects.toThrow(/Recent authentication/);
  });

  it('is idempotent when a PENDING deletion request already exists', async () => {
    const existingRow = {
      id: 'req-1',
      user_id: 'cust-1',
      status: 'PENDING',
      requested_at: '2026-12-29T00:00:00.000Z',
      grace_period_ends_at: '2027-01-12T00:00:00.000Z',
      reauthenticated_at: '2026-12-29T00:00:00.000Z',
      cancelled_at: null,
      completed_at: null,
      attempts: 0,
      last_error: null,
    };
    const insertSpy = vi.fn();

    mocks.requireSupabaseDb.mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            in: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: existingRow, error: null }),
              }),
            }),
          }),
        }),
        insert: insertSpy,
      }),
    });

    const res = await requestAccountDeletion(
      { id: 'cust-1', email: 'c@e.com', phone: null, fullName: 'C', emailConfirmedAt: null },
      { confirmationPhrase: ACCOUNT_DELETION_CONFIRMATION_PHRASE, reauthenticated: true }
    );

    expect(res.activeRequest?.id).toBe('req-1');
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it('cancels a pending deletion request only for the owning user', async () => {
    const eqCalls: Array<[string, unknown]> = [];
    mocks.requireSupabaseDb.mockReturnValue({
      from: () => ({
        select: () => ({
          eq: (col: string, val: unknown) => {
            eqCalls.push([col, val]);
            return {
              eq: (col2: string, val2: unknown) => {
                eqCalls.push([col2, val2]);
                return {
                  limit: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: 'req-1',
                        user_id: 'cust-1',
                        status: 'PENDING',
                        requested_at: '2026-12-29T00:00:00.000Z',
                        grace_period_ends_at: '2027-01-12T00:00:00.000Z',
                        reauthenticated_at: '2026-12-29T00:00:00.000Z',
                        cancelled_at: null,
                        completed_at: null,
                        attempts: 0,
                        last_error: null,
                      },
                      error: null,
                    }),
                  }),
                };
              },
            };
          },
        }),
        update: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                select: () => ({
                  single: async () => ({
                    data: {
                      id: 'req-1',
                      user_id: 'cust-1',
                      status: 'CANCELLED',
                      requested_at: '2026-12-29T00:00:00.000Z',
                      grace_period_ends_at: '2027-01-12T00:00:00.000Z',
                      reauthenticated_at: '2026-12-29T00:00:00.000Z',
                      cancelled_at: '2026-12-30T00:00:00.000Z',
                      completed_at: null,
                      attempts: 0,
                      last_error: null,
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    });

    const out = await cancelAccountDeletion('cust-1', new Date('2026-12-30T00:00:00.000Z'));
    expect(out.activeRequest?.status).toBe('CANCELLED');
    expect(eqCalls).toContainEqual(['user_id', 'cust-1']);
  });

  it('processes due deletions idempotently while anonymising PII and preserving financial rows', async () => {
    const ops: Array<{ table: string; op: string; payload?: unknown }> = [];
    const dueRows = [
      {
        id: 'req-due',
        user_id: 'cust-1',
        status: 'PENDING',
        requested_at: '2026-12-01T00:00:00.000Z',
        grace_period_ends_at: '2026-12-15T00:00:00.000Z',
        reauthenticated_at: '2026-12-01T00:00:00.000Z',
        cancelled_at: null,
        completed_at: null,
        attempts: 0,
        last_error: null,
      },
    ];

    const authUpdates: Array<{ uid: string; attrs: Record<string, unknown> }> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({ dueRows, ops, authUpdates })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 1, failed: 0, skipped: 0 });
    expect(ops.some((o) => o.table === 'customer_favourites' && o.op === 'delete')).toBe(true);
    expect(ops.some((o) => o.table === 'orders' && o.op === 'update')).toBe(true);
    expect(ops.some((o) => o.table === 'feedback' && o.op === 'update')).toBe(true);
    expect(ops.some((o) => o.table === 'profiles' && o.op === 'update')).toBe(true);
    expect(authUpdates).toHaveLength(1);
    expect(authUpdates[0]?.uid).toBe('cust-1');
    expect(authUpdates[0]?.attrs.email).toBe('deleted-cust-1@redacted.invalid');
    expect(authUpdates[0]?.attrs.ban_duration).toBe('876000h');
    expect(authUpdates[0]?.attrs.phone).toBe('');
    const auditOp = ops.find((o) => o.table === 'staff_audit_logs' && o.op === 'insert');
    expect(auditOp?.payload).toMatchObject({
      actor_user_id: 'cust-1',
      action: 'customer.account_deletion_completed',
      entity_type: 'account_deletion_request',
      entity_id: 'req-due',
    });
    // Payments and receipts are never deleted
    expect(ops.some((o) => o.table === 'payments' || o.table === 'receipts')).toBe(false);
  });

  it('records sanitized failure and does not mark COMPLETED if Supabase Auth deactivation fails', async () => {
    const reqUpdates: Array<Record<string, unknown>> = [];
    const dueRows = [
      {
        id: 'req-auth-fail',
        user_id: 'cust-auth-fail',
        status: 'PENDING',
        requested_at: '2026-12-01T00:00:00.000Z',
        grace_period_ends_at: '2026-12-15T00:00:00.000Z',
        reauthenticated_at: '2026-12-01T00:00:00.000Z',
        cancelled_at: null,
        completed_at: null,
        attempts: 0,
        last_error: null,
      },
    ];

    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows,
        reqUpdates,
        authError: { message: 'Auth update failed for cust@example.com' },
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0 });
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
    const errUpdate = reqUpdates.find((u) => typeof u.last_error === 'string');
    expect(errUpdate?.last_error).toContain('[redacted-email]');
    expect(String(errUpdate?.last_error)).not.toContain('cust@example.com');
  });

  it('skips a request cancelled after the worker fetched it (claim matches zero rows)', async () => {
    const ops: Array<{ table: string; op: string; payload?: unknown }> = [];
    const authUpdates: Array<{ uid: string; attrs: Record<string, unknown> }> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({ dueRows: [dueRequestRow()], claimData: null, ops, authUpdates })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 0, completed: 0, failed: 0, skipped: 1 });
    // Nothing was anonymised, deleted, or Auth-disabled for a cancelled request
    expect(ops.filter((o) => o.table !== 'account_deletion_requests')).toHaveLength(0);
    expect(authUpdates).toHaveLength(0);
  });

  it('skips a PROCESSING request already claimed by a concurrent worker', async () => {
    const ops: Array<{ table: string; op: string; payload?: unknown }> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [dueRequestRow({ status: 'PROCESSING', attempts: 1 })],
        claimData: null,
        ops,
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 0, completed: 0, failed: 0, skipped: 1 });
    expect(ops.filter((o) => o.table !== 'account_deletion_requests')).toHaveLength(0);
  });

  it('keeps exactly one completion audit event when completion fails after the audit insert and the request is retried', async () => {
    const auditStore: Array<Record<string, unknown>> = [];
    const completionFailures = { remaining: 1 };

    // First attempt: audit event is inserted, then the COMPLETED update fails.
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({ dueRows: [dueRequestRow()], auditStore, completionFailures })
    );
    const first = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(first).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0 });
    expect(auditStore).toHaveLength(1);

    // Retry: the audit insert now hits the unique index (23505) and must be
    // treated as already recorded, so the request still completes and no
    // second audit event is written.
    const reqUpdates: Array<Record<string, unknown>> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [dueRequestRow({ status: 'PROCESSING', attempts: 1 })],
        auditStore,
        completionFailures,
        reqUpdates,
      })
    );
    const retry = await processDueAccountDeletions(new Date('2026-12-30T01:00:00.000Z'));
    expect(retry).toEqual({ processed: 1, completed: 1, failed: 0, skipped: 0 });
    expect(auditStore).toHaveLength(1);
    expect(auditStore[0]).toMatchObject({
      action: 'customer.account_deletion_completed',
      entity_type: 'account_deletion_request',
      entity_id: 'req-due',
    });
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(true);
  });

  it('still fails the attempt when the audit insert fails for a reason other than a duplicate event', async () => {
    const reqUpdates: Array<Record<string, unknown>> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [dueRequestRow()],
        auditError: { code: '42501', message: 'permission denied for table staff_audit_logs' },
        reqUpdates,
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0 });
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
  });
});
