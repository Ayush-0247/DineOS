import { expect, it, vi } from 'vitest';
import { notifyOrderCustomer } from '@/services/notifications';

const upsert = vi.hoisted(() => vi.fn().mockResolvedValue({ error: null }));
vi.mock('@/lib/db', () => ({
  requireSupabaseDb: () => ({ from: () => ({ upsert }) }),
  unwrapVoid: vi.fn(),
}));

const order = {
  id: 'order-1', restaurant_id: 'restaurant-1', customer_id: 'customer-1',
  order_number: 12, special_instructions: 'Private kitchen note',
};

it.each([
  ['ACCEPTED', 'Accepted'], ['PREPARING', 'Preparing'], ['READY', 'Ready to Serve'],
  ['SERVED', 'Served'], ['CANCELLED', 'Cancelled'],
] as const)('notifies only the order owner for %s', async (status, body) => {
  await notifyOrderCustomer({ ...order, status });
  expect(upsert).toHaveBeenCalledWith({
    id: expect.any(String), user_id: order.customer_id, restaurant_id: order.restaurant_id,
    type: 'CUSTOMER_ORDER_STATUS', title: 'Order #12', body, link: '/customer/orders/order-1',
  }, { onConflict: 'id', ignoreDuplicates: true });
});

it('reuses the conflict key only for the same order and status', async () => {
  await notifyOrderCustomer({ ...order, status: 'READY' });
  await notifyOrderCustomer({ ...order, status: 'READY' });
  await notifyOrderCustomer({ ...order, status: 'SERVED' });
  await notifyOrderCustomer({ ...order, id: 'order-2', status: 'READY' });
  const [first, replay, served, other] = upsert.mock.calls.map(([row]) => row.id);
  expect(first).toBe(replay);
  expect(new Set([first, served, other]).size).toBe(3);
});

it('skips guests and statuses without customer updates', async () => {
  await notifyOrderCustomer({ ...order, status: 'READY', customer_id: null });
  await notifyOrderCustomer({ ...order, status: 'PLACED' });
  await notifyOrderCustomer({ ...order, status: 'COMPLETED' });
  expect(upsert).not.toHaveBeenCalled();
});
