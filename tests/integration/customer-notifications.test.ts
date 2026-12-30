import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET, PATCH } from '@/app/api/notifications/route';
import { cancelCustomerOrder, transitionOrderStatus } from '@/services/orders';
import { transitionStationTicket } from '@/services/stations';
import type { ActiveMembershipContext } from '@/lib/auth/session';

const auth = vi.hoisted(() => ({ getAuthenticatedUser: vi.fn(), resolveActorContext: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ ...auth, AuthError: class extends Error {} }));

const staff: ActiveMembershipContext = {
  role: 'OWNER', restaurantId: 'restaurant', userId: 'staff', memberId: 'member',
  restaurantSlug: 'cafe', restaurantName: 'Cafe', fullName: null, email: null,
  status: 'ACTIVE', permissions: [], authMethod: 'SUPABASE',
};
const order = { id: 'order', restaurant_id: 'restaurant', customer_id: 'customer', order_number: 5 };
const endpoint = 'https://example.org/api/notifications?scope=customer';
const http = vi.fn<typeof fetch>();
const reply = (data: unknown) => Response.json(data);

beforeEach(() => {
  http.mockReset();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.org');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test');
  vi.stubGlobal('__restroSupabaseAdmin', createClient('https://example.org', 'test', {
    global: { fetch: http }, auth: { persistSession: false, autoRefreshToken: false },
  }));
  auth.getAuthenticatedUser.mockResolvedValue({ id: 'customer' });
  auth.resolveActorContext.mockResolvedValue(staff);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('never falls back to a staff session for a signed-out customer', async () => {
  auth.getAuthenticatedUser.mockResolvedValue(null);
  expect(await (await GET(new Request(endpoint))).json()).toEqual({ notifications: [] });
  expect((await PATCH(new Request(endpoint, { method: 'PATCH', body: '{}' }))).status).toBe(401);
  expect(http).not.toHaveBeenCalled();
});

it('scopes list, single read and bulk read to the authenticated customer and order updates', async () => {
  http.mockImplementation(async () => reply([]));
  expect((await GET(new Request(endpoint))).status).toBe(200);
  for (const body of [{ notificationId: 'someone-elses-id', userId: 'other' }, {}]) {
    expect((await PATCH(new Request(endpoint, { method: 'PATCH', body: JSON.stringify(body) }))).status).toBe(200);
  }
  expect(http).toHaveBeenCalledTimes(3);
  for (const [url] of http.mock.calls) {
    const params = new URL(String(url)).searchParams;
    expect(params.get('user_id')).toBe('eq.customer');
    expect(params.get('type')).toBe('eq.CUSTOMER_ORDER_STATUS');
  }
  expect(String(http.mock.calls[1][0])).toContain('id=eq.someone-elses-id');
});

it('keeps the staff inbox scoped to the restaurant and separate from customer updates', async () => {
  http.mockResolvedValueOnce(reply([]));
  await GET(new Request('https://example.org/api/notifications'));
  const params = new URL(String(http.mock.calls[0][0])).searchParams;
  expect(params.get('restaurant_id')).toBe('eq.restaurant');
  expect(params.get('user_id')).toBe('eq.staff');
  expect(params.get('type')).toBe('neq.CUSTOMER_ORDER_STATUS');
});

it('uses the committed order owner even when the cancellation request names another user', async () => {
  http.mockResolvedValueOnce(reply({ ...order, status: 'CANCELLED' })).mockResolvedValueOnce(reply(null));
  await cancelCustomerOrder(order.id, { customerId: 'other' });
  expect(String(http.mock.calls[0][0])).toContain('/rpc/rpc_cancel_customer_order');
  expect(String(http.mock.calls[1][0])).toContain('/notifications');
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toMatchObject({ user_id: 'customer', body: 'Cancelled' });
});

it('does not notify on a no-op or failed transition', async () => {
  http.mockResolvedValueOnce(reply([{ ...order, status: 'SERVED' }]))
    .mockResolvedValueOnce(reply([{ ...order, status: 'READY' }]))
    .mockResolvedValueOnce(Response.json({ message: 'Concurrent change' }, { status: 409 }));
  await expect(transitionOrderStatus(staff, order.id, { status: 'SERVED' })).rejects.toThrow(/already/);
  await expect(transitionOrderStatus(staff, order.id, { status: 'SERVED' })).rejects.toThrow();
  expect(http.mock.calls.some(([url]) => String(url).includes('/notifications'))).toBe(false);
});

it('notifies after the staff transition commits without copying staff notes', async () => {
  http.mockResolvedValueOnce(reply([{ ...order, status: 'READY' }]))
    .mockResolvedValueOnce(reply({ order: { ...order, status: 'SERVED' } }))
    .mockResolvedValueOnce(reply(null));
  await transitionOrderStatus(staff, order.id, { status: 'SERVED', notes: 'Private note', userId: 'staff' });
  expect(String(http.mock.calls[1][0])).toContain('/rpc/rpc_transition_order_status');
  const [url, init] = http.mock.calls[2];
  expect(String(url)).toContain('/notifications');
  expect(String(init?.body)).not.toContain('Private note');
  expect(JSON.parse(String(init?.body))).toMatchObject({ user_id: 'customer', body: 'Served' });
});

it('does not announce a ready station ticket while the order is still preparing', async () => {
  const ticket = { id: '11111111-1111-4111-8111-111111111111', status: 'READY' };
  http.mockResolvedValueOnce(reply({ ticket, order: { ...order, status: 'PREPARING' }, orderBecameReady: false }));
  await transitionStationTicket(staff, ticket.id, { expectedStatus: 'PREPARING', status: 'READY' });
  expect(http).toHaveBeenCalledTimes(1);
});
