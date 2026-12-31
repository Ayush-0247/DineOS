import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_CONFIRMATION_PHRASE,
  buildRedactedEmail,
  computeGracePeriodEnd,
  CUSTOMER_DATA_RETENTION_POLICY,
  isConfirmationValid,
  isGracePeriodActive,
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
function eqChain(
  result: { data?: unknown; error: unknown },
  calls?: Array<[string, string, unknown]>
) {
  const chain: Record<string, unknown> = {
    eq: (col: string, val: unknown) => {
      calls?.push(['eq', col, val]);
      return chain;
    },
    gt: (col: string, val: unknown) => {
      calls?.push(['gt', col, val]);
      return chain;
    },
    gte: (col: string, val: unknown) => {
      calls?.push(['gte', col, val]);
      return chain;
    },
    lt: (col: string, val: unknown) => {
      calls?.push(['lt', col, val]);
      return chain;
    },
    is: (col: string, val: unknown) => {
      calls?.push(['is', col, val]);
      return chain;
    },
    select: () => chain,
    maybeSingle: async () => result,
    single: async () => result,
    returns: async () => result,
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
    processing_lease_expires_at: null,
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
  rpcCalls?: Array<{ fn: string; args: unknown }>;
  rpcError?: { message: string } | null;
  sweptRows?: unknown[];
  filterCalls?: Array<[string, string, unknown]>;
}) {
  const claimData = options.claimData === undefined ? { id: 'req-due' } : options.claimData;
  return {
    auth: {
      admin: {
        updateUserById: async (uid: string, attrs: Record<string, unknown>) => {
          options.authUpdates?.push({ uid, attrs });
          return { error: options.authError ?? null };
        },
      },
    },
    rpc: async (fn: string, args: unknown) => {
      options.rpcCalls?.push({ fn, args });
      return { data: options.rpcError ? null : 1, error: options.rpcError ?? null };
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
            // Sweep update carries no last_error (preserves the original
            // failure cause); the final-attempt FAILED update does.
            const isSweep = payload.status === 'FAILED' && payload.last_error === undefined;
            return eqChain(
              {
                data: isSweep ? (options.sweptRows ?? []) : isClaim ? claimData : { id: 'req-due' },
                error: null,
              },
              options.filterCalls
            );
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

    // Cancellation deadline: strictly before grace_period_ends_at only.
    expect(isGracePeriodActive('2026-12-30T00:00:01.000Z', base)).toBe(true);
    expect(isGracePeriodActive('2026-12-30T00:00:00.000Z', base)).toBe(false);
    expect(isGracePeriodActive('2026-12-29T23:59:59.000Z', base)).toBe(false);
    expect(isGracePeriodActive(null, base)).toBe(false);
    expect(isGracePeriodActive('not-a-date', base)).toBe(false);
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
    const filterCalls: Array<[string, string, unknown]> = [];
    const pendingRow = {
      id: 'req-1',
      user_id: 'cust-1',
      status: 'PENDING',
      requested_at: '2026-12-29T00:00:00.000Z',
      grace_period_ends_at: '2027-01-12T00:00:00.000Z',
      reauthenticated_at: '2026-12-29T00:00:00.000Z',
      cancelled_at: null,
      completed_at: null,
      failed_at: null,
      attempts: 0,
      last_error: null,
    };
    mocks.requireSupabaseDb.mockReturnValue({
      from: () => ({
        select: () => ({
          eq: (col: string, val: unknown) => {
            filterCalls.push(['eq', col, val]);
            return {
              eq: (col2: string, val2: unknown) => {
                filterCalls.push(['eq', col2, val2]);
                return {
                  limit: () => ({
                    maybeSingle: async () => ({ data: pendingRow, error: null }),
                  }),
                };
              },
            };
          },
        }),
        update: () =>
          eqChain(
            {
              data: {
                ...pendingRow,
                status: 'CANCELLED',
                cancelled_at: '2026-12-30T00:00:00.000Z',
              },
              error: null,
            },
            filterCalls
          ),
      }),
    });

    const out = await cancelAccountDeletion('cust-1', new Date('2026-12-30T00:00:00.000Z'));
    expect(out.activeRequest?.status).toBe('CANCELLED');
    expect(filterCalls).toContainEqual(['eq', 'user_id', 'cust-1']);
    // Deadline enforced atomically in the update itself, not just in code.
    expect(filterCalls).toContainEqual([
      'gt',
      'grace_period_ends_at',
      '2026-12-30T00:00:00.000Z',
    ]);
  });

  it('rejects cancellation after the grace period has expired', async () => {
    const updateSpy = vi.fn();
    mocks.requireSupabaseDb.mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: 'req-expired',
                    user_id: 'cust-1',
                    status: 'PENDING',
                    requested_at: '2026-12-01T00:00:00.000Z',
                    grace_period_ends_at: '2026-12-15T00:00:00.000Z',
                    reauthenticated_at: '2026-12-01T00:00:00.000Z',
                    cancelled_at: null,
                    completed_at: null,
                    failed_at: null,
                    attempts: 0,
                    last_error: null,
                  },
                  error: null,
                }),
              }),
            }),
          }),
        }),
        update: updateSpy,
      }),
    });

    await expect(
      cancelAccountDeletion('cust-1', new Date('2026-12-30T00:00:00.000Z'))
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      cancelAccountDeletion('cust-1', new Date('2026-12-15T00:00:00.000Z'))
    ).rejects.toThrow(/grace period.*expired/i);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects cancellation when the atomic deadline guard matches zero rows', async () => {
    // Lookup still shows an active grace period, but by update time the
    // deadline has passed (or the worker claimed it), so the guarded
    // update matches nothing and cancellation must not succeed.
    mocks.requireSupabaseDb.mockReturnValue({
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: 'req-race',
                    user_id: 'cust-1',
                    status: 'PENDING',
                    requested_at: '2026-12-29T00:00:00.000Z',
                    grace_period_ends_at: '2027-01-12T00:00:00.000Z',
                    reauthenticated_at: '2026-12-29T00:00:00.000Z',
                    cancelled_at: null,
                    completed_at: null,
                    failed_at: null,
                    attempts: 0,
                    last_error: null,
                  },
                  error: null,
                }),
              }),
            }),
          }),
        }),
        update: () => eqChain({ data: null, error: null }),
      }),
    });

    await expect(
      cancelAccountDeletion('cust-1', new Date('2026-12-30T00:00:00.000Z'))
    ).rejects.toMatchObject({ statusCode: 409 });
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
    const rpcCalls: Array<{ fn: string; args: unknown }> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({ dueRows, ops, authUpdates, rpcCalls })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 1, failed: 0, skipped: 0, exhausted: 0 });
    expect(ops.some((o) => o.table === 'customer_favourites' && o.op === 'delete')).toBe(true);
    expect(ops.some((o) => o.table === 'orders' && o.op === 'update')).toBe(true);
    expect(ops.some((o) => o.table === 'feedback' && o.op === 'update')).toBe(true);
    expect(ops.some((o) => o.table === 'profiles' && o.op === 'update')).toBe(true);
    expect(authUpdates).toHaveLength(1);
    expect(authUpdates[0]?.uid).toBe('cust-1');
    expect(authUpdates[0]?.attrs.email).toBe('deleted-cust-1@redacted.invalid');
    expect(authUpdates[0]?.attrs.ban_duration).toBe('876000h');
    expect(authUpdates[0]?.attrs.phone).toBe('');
    // Sessions are revoked by user id via the service-role RPC (the worker
    // has no user JWT for auth.admin.signOut).
    expect(rpcCalls).toEqual([
      { fn: 'rpc_revoke_user_auth_sessions', args: { p_user_id: 'cust-1' } },
    ]);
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
    expect(summary).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0, exhausted: 0 });
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
    const errUpdate = [...reqUpdates].reverse().find((u) => typeof u.last_error === 'string');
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
    expect(summary).toEqual({ processed: 0, completed: 0, failed: 0, skipped: 1, exhausted: 0 });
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
    expect(summary).toEqual({ processed: 0, completed: 0, failed: 0, skipped: 1, exhausted: 0 });
    expect(ops.filter((o) => o.table !== 'account_deletion_requests')).toHaveLength(0);
  });

  it('does not reclaim a PROCESSING request while the first worker lease is active', async () => {
    // Second cron invocation starts after the first worker successfully
    // claimed the request (attempts already incremented, lease set 30
    // minutes out) but before it finishes. The claim update must carry
    // the lease-expiry condition so it matches zero rows in the database
    // (simulated here by claimData: null) and nothing is processed twice.
    const ops: Array<{ table: string; op: string; payload?: unknown }> = [];
    const filterCalls: Array<[string, string, unknown]> = [];
    const reqUpdates: Array<Record<string, unknown>> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [
          dueRequestRow({
            status: 'PROCESSING',
            attempts: 1,
            processing_lease_expires_at: '2026-12-30T00:20:00.000Z',
          }),
        ],
        claimData: null,
        ops,
        filterCalls,
        reqUpdates,
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:05:00.000Z'));
    expect(summary).toEqual({ processed: 0, completed: 0, failed: 0, skipped: 1, exhausted: 0 });
    // Lease expiry is enforced atomically in the claim update itself.
    expect(filterCalls).toContainEqual([
      'lt',
      'processing_lease_expires_at',
      '2026-12-30T00:05:00.000Z',
    ]);
    expect(ops.filter((o) => o.table !== 'account_deletion_requests')).toHaveLength(0);
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
  });

  it('retries a PROCESSING request once its processing lease has expired', async () => {
    const filterCalls: Array<[string, string, unknown]> = [];
    const reqUpdates: Array<Record<string, unknown>> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [
          dueRequestRow({
            status: 'PROCESSING',
            attempts: 1,
            processing_lease_expires_at: '2026-12-29T23:30:00.000Z',
          }),
        ],
        filterCalls,
        reqUpdates,
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 1, failed: 0, skipped: 0, exhausted: 0 });
    expect(filterCalls).toContainEqual([
      'lt',
      'processing_lease_expires_at',
      '2026-12-30T00:00:00.000Z',
    ]);
    // The new claim takes a fresh 30-minute lease, cleared on completion.
    const claim = reqUpdates.find((u) => u.status === 'PROCESSING');
    expect(claim?.processing_lease_expires_at).toBe('2026-12-30T00:30:00.000Z');
    const completed = reqUpdates.find((u) => u.status === 'COMPLETED');
    expect(completed?.processing_lease_expires_at).toBeNull();
  });

  it('keeps exactly one completion audit event when completion fails after the audit insert and the request is retried', async () => {
    const auditStore: Array<Record<string, unknown>> = [];
    const completionFailures = { remaining: 1 };

    // First attempt: audit event is inserted, then the COMPLETED update fails.
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({ dueRows: [dueRequestRow()], auditStore, completionFailures })
    );
    const first = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(first).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0, exhausted: 0 });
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
    expect(retry).toEqual({ processed: 1, completed: 1, failed: 0, skipped: 0, exhausted: 0 });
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
    expect(summary).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0, exhausted: 0 });
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
  });

  it('fails the attempt instead of completing when session revocation fails', async () => {
    const reqUpdates: Array<Record<string, unknown>> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [dueRequestRow()],
        reqUpdates,
        rpcError: { message: 'permission denied for function rpc_revoke_user_auth_sessions' },
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0, exhausted: 0 });
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
    const errUpdate = [...reqUpdates].reverse().find((u) => typeof u.last_error === 'string');
    expect(String(errUpdate?.last_error)).toContain('rpc_revoke_user_auth_sessions');
    // Not the final attempt, so it stays PROCESSING for retry (no status change).
    expect(errUpdate?.status).toBeUndefined();
  });

  it('moves a request to terminal FAILED when the final attempt fails', async () => {
    const reqUpdates: Array<Record<string, unknown>> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        // attempts 4 -> this claim is attempt 5 = MAX_DELETION_ATTEMPTS.
        dueRows: [dueRequestRow({ status: 'PROCESSING', attempts: 4 })],
        reqUpdates,
        authError: { message: 'Auth update failed' },
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 1, completed: 0, failed: 1, skipped: 0, exhausted: 1 });
    const terminal = [...reqUpdates].reverse().find((u) => u.status === 'FAILED');
    expect(terminal).toBeDefined();
    expect(typeof terminal?.failed_at).toBe('string');
    expect(String(terminal?.last_error)).toContain('Auth update failed');
    expect(reqUpdates.some((u) => u.status === 'COMPLETED')).toBe(false);
  });

  it('sweeps stale exhausted PROCESSING requests to FAILED', async () => {
    const reqUpdates: Array<Record<string, unknown>> = [];
    const filterCalls: Array<[string, string, unknown]> = [];
    mocks.requireSupabaseDb.mockReturnValue(
      workerDb({
        dueRows: [],
        reqUpdates,
        filterCalls,
        sweptRows: [{ id: 'req-stale' }],
      })
    );

    const summary = await processDueAccountDeletions(new Date('2026-12-30T00:00:00.000Z'));
    expect(summary).toEqual({ processed: 0, completed: 0, failed: 0, skipped: 0, exhausted: 1 });
    expect(reqUpdates[0]?.status).toBe('FAILED');
    expect(typeof reqUpdates[0]?.failed_at).toBe('string');
    // Only exhausted, stale PROCESSING rows are swept.
    expect(filterCalls).toContainEqual(['eq', 'status', 'PROCESSING']);
    expect(filterCalls).toContainEqual(['gte', 'attempts', 5]);
    expect(filterCalls).toContainEqual(['lt', 'updated_at', '2026-12-29T23:00:00.000Z']);
  });
});
