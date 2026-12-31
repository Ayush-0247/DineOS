import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  getAccountDeletionStatus: vi.fn(),
  requestAccountDeletion: vi.fn(),
  cancelAccountDeletion: vi.fn(),
  processDueAccountDeletions: vi.fn(),
  createServerClient: vi.fn(),
}));

vi.mock('@/lib/auth/session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/session')>('@/lib/auth/session');
  return {
    ...actual,
    requireAuth: mocks.requireAuth,
  };
});

vi.mock('@/lib/supabase/server', () => ({
  createServerClient: mocks.createServerClient,
}));

vi.mock('@/services/account-deletion', async () => {
  const actual = await vi.importActual<typeof import('@/services/account-deletion')>(
    '@/services/account-deletion'
  );
  return {
    ...actual,
    getAccountDeletionStatus: mocks.getAccountDeletionStatus,
    requestAccountDeletion: mocks.requestAccountDeletion,
    cancelAccountDeletion: mocks.cancelAccountDeletion,
    processDueAccountDeletions: mocks.processDueAccountDeletions,
  };
});

import { AuthError } from '@/lib/auth/session';
import { DELETE, GET, POST } from '@/app/api/customer/account-deletion/route';
import { GET as CRON_GET } from '@/app/api/cron/account-deletions/route';

beforeEach(() => {
  mocks.requireAuth.mockReset();
  mocks.getAccountDeletionStatus.mockReset();
  mocks.requestAccountDeletion.mockReset();
  mocks.cancelAccountDeletion.mockReset();
  mocks.processDueAccountDeletions.mockReset();
  mocks.createServerClient.mockReset();
  mocks.createServerClient.mockResolvedValue({
    auth: {
      getUser: async () => ({
        data: { user: { last_sign_in_at: '2026-12-30T00:00:00.000Z' } },
      }),
    },
  });
});

describe('/api/customer/account-deletion (#155)', () => {
  it('returns 401 when unauthenticated on GET', async () => {
    mocks.requireAuth.mockRejectedValue(new AuthError('Unauthorized', 401));
    const res = await GET(new Request('http://localhost/api/customer/account-deletion'));
    expect(res.status).toBe(401);
  });

  it('rejects cross-account GET and POST requests with 403', async () => {
    mocks.requireAuth.mockResolvedValue({ id: 'cust-1', email: 'c1@example.com' });

    const getRes = await GET(
      new Request('http://localhost/api/customer/account-deletion?customerId=cust-2')
    );
    expect(getRes.status).toBe(403);

    const postRes = await POST(
      new Request('http://localhost/api/customer/account-deletion', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost',
          Host: 'localhost',
        },
        body: JSON.stringify({ customerId: 'cust-2', confirmationPhrase: 'DELETE MY ACCOUNT' }),
      })
    );
    expect(postRes.status).toBe(403);
    expect(mocks.requestAccountDeletion).not.toHaveBeenCalled();
  });

  it('blocks cross-origin CSRF POST and DELETE requests with 403', async () => {
    const postRes = await POST(
      new Request('http://localhost/api/customer/account-deletion', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          Host: 'localhost',
        },
        body: JSON.stringify({ confirmationPhrase: 'DELETE MY ACCOUNT' }),
      })
    );
    expect(postRes.status).toBe(403);

    const delRes = await DELETE(
      new Request('http://localhost/api/customer/account-deletion', {
        method: 'DELETE',
        headers: {
          Origin: 'https://evil.example',
          Host: 'localhost',
        },
      })
    );
    expect(delRes.status).toBe(403);
  });

  it('creates and cancels an authenticated same-origin deletion request', async () => {
    mocks.requireAuth.mockResolvedValue({ id: 'cust-1', email: 'c1@example.com' });
    mocks.requestAccountDeletion.mockResolvedValue({
      gracePeriodDays: 14,
      retentionPolicy: [],
      activeRequest: { id: 'req-1', status: 'PENDING' },
    });
    mocks.cancelAccountDeletion.mockResolvedValue({
      gracePeriodDays: 14,
      retentionPolicy: [],
      activeRequest: { id: 'req-1', status: 'CANCELLED' },
    });

    const postRes = await POST(
      new Request('http://localhost/api/customer/account-deletion', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost',
          Host: 'localhost',
        },
        body: JSON.stringify({ confirmationPhrase: 'DELETE MY ACCOUNT' }),
      })
    );
    expect(postRes.status).toBe(201);

    const delRes = await DELETE(
      new Request('http://localhost/api/customer/account-deletion', {
        method: 'DELETE',
        headers: {
          Origin: 'http://localhost',
          Host: 'localhost',
        },
      })
    );
    expect(delRes.status).toBe(200);
  });
});

describe('GET /api/cron/account-deletions (#155)', () => {
  it('requires CRON_SECRET bearer auth', async () => {
    process.env.CRON_SECRET = 'top-secret';
    const unauth = await CRON_GET(new Request('http://localhost/api/cron/account-deletions'));
    expect(unauth.status).toBe(401);

    mocks.processDueAccountDeletions.mockResolvedValue({
      processed: 1,
      completed: 1,
      failed: 0,
      skipped: 0,
      exhausted: 0,
    });
    const ok = await CRON_GET(
      new Request('http://localhost/api/cron/account-deletions', {
        headers: { Authorization: 'Bearer top-secret' },
      })
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ processed: 1, completed: 1, failed: 0, skipped: 0, exhausted: 0 });
  });
});
