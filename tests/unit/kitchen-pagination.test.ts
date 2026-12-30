import { createClient } from '@supabase/supabase-js';
import { afterEach, expect, it, vi } from 'vitest';
import type { DbOrderRow } from '@/types/database';
import { listKitchenOrders } from '@/services/orders';
import { buildOrder, buildOrderItem, buildStaffMember, fixtureId, FIXTURE_TIME } from '../fixtures/factories';

const member = buildStaffMember({ role: 'KITCHEN' });
const restaurantId = member.restaurant_id;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function orders(count: number, status: DbOrderRow['status'] = 'PLACED') {
  return Array.from({ length: count }, (_, i) =>
    buildOrder({ id: fixtureId('order', 1, i + 1), order_number: i + 1, status })
  );
}

function mockKitchen(rows: DbOrderRow[], tables: Record<string, unknown[]> = {}) {
  const queries: URLSearchParams[] = [];
  const http: typeof fetch = async input => {
    const { pathname, searchParams } = new URL(String(input));
    const table = pathname.split('/').at(-1)!;
    if (table !== 'orders') {
      const orderIds = searchParams.get('order_id');
      const records = tables[table] ?? [];
      return Response.json(orderIds ? records.filter(row =>
        orderIds.includes((row as { order_id: string }).order_id)
      ) : records);
    }
    queries.push(searchParams);
    const after = searchParams.get('or')?.match(/id\.gt\.([\w-]+)/)?.[1] ?? '';
    return Response.json(rows.filter(row => row.id > after).slice(0, Number(searchParams.get('limit'))));
  };
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test');
  vi.stubGlobal('__restroSupabaseAdmin', createClient('https://example.test', 'test', {
    global: { fetch: http }, auth: { persistSession: false, autoRefreshToken: false },
  }));
  return queries;
}

it.each([
  ['active', 100, 'PLACED', 'created_at', 'asc', 'gt'],
  ['history', 60, 'SERVED', 'updated_at', 'desc', 'lt'],
] as const)('pages through %s orders sharing a timestamp', async (view, size, status, column, direction, op) => {
  const rows = orders(size + 2, status);
  const queue = [...rows];
  const queries = mockKitchen(queue);
  const first = await listKitchenOrders(restaurantId, view);
  expect(first.nextCursor).toBeTruthy();
  // A removal before the cursor would skip a ticket with offset pagination.
  queue.shift();
  const second = await listKitchenOrders(restaurantId, view, { cursor: first.nextCursor! });
  expect(second.nextCursor).toBeNull();
  expect([...first.tickets, ...second.tickets].map(t => t.id)).toEqual(rows.map(row => row.id));
  expect(queries[0].get('order')).toBe(`${column}.${direction},id.asc`);
  expect(queries[1].get('or')).toBe(
    `(${column}.${op}.${FIXTURE_TIME},and(${column}.eq.${FIXTURE_TIME},id.gt.${rows[size - 1].id}))`
  );
});

it('keeps a cursor through empty filtered pages and searches only permitted station items', async () => {
  const actor = {
    restaurantId, memberId: member.id, userId: member.user_id, role: member.role, status: member.status,
    restaurantSlug: 'test', restaurantName: 'Test', fullName: null, email: null,
    permissions: [], authMethod: 'PIN' as const,
  };
  const rows = orders(102);
  const ticket = {
    id: 'allowed', order_id: rows[100].id, station_id: 'grill', status: 'PREPARING',
    created_at: FIXTURE_TIME, updated_at: FIXTURE_TIME,
  };
  mockKitchen(rows, {
    preparation_stations: [{ id: 'grill', name: 'Grill' }, { id: 'bar', name: 'Bar' }],
    preparation_station_members: [{ station_id: 'grill' }],
    preparation_station_tickets: [
      ticket,
      { ...ticket, id: 'hidden', station_id: 'bar' },
      { ...ticket, id: 'bar-only', station_id: 'bar', order_id: rows[101].id },
    ],
    preparation_station_ticket_items: [{ ticket_id: ticket.id, order_item_id: fixtureId('orderItem') }],
    order_items: [
      buildOrderItem({ order_id: ticket.order_id, item_name_snapshot: 'Grilled corn' }),
      buildOrderItem({ id: fixtureId('orderItem', 1, 2), order_id: ticket.order_id, item_name_snapshot: 'Tea' }),
    ],
  });
  const filters = { status: 'PREPARING', search: 'CORN' };
  const first = await listKitchenOrders(restaurantId, 'active', filters, actor);
  expect(first.tickets).toEqual([]);
  expect(first.nextCursor).toBeTruthy();

  const cursor = first.nextCursor!;
  const second = await listKitchenOrders(restaurantId, 'active', { cursor }, actor);
  expect(second.tickets.map(t => t.id)).toEqual([ticket.id]);
  expect(second.tickets[0].items.map(i => i.itemNameSnapshot)).toEqual(['Grilled corn']);
  const matching = await listKitchenOrders(restaurantId, 'active', { cursor, ...filters }, actor);
  expect(matching.tickets).toEqual(second.tickets);
  for (const filter of [{ search: 'tea' }, { status: 'PLACED' }, { stationId: 'bar' }]) {
    const page = await listKitchenOrders(restaurantId, 'active', { cursor, ...filter }, actor);
    expect(page.tickets).toEqual([]);
  }
});

it.each([
  'invalid',
  `active|invalid|${fixtureId('order')}`,
  `active|${FIXTURE_TIME}|invalid`,
  `history|${FIXTURE_TIME}|${fixtureId('order')}`,
])('rejects an invalid active queue cursor %s', async cursor => {
  await expect(listKitchenOrders(restaurantId, 'active', { cursor })).rejects.toMatchObject({ statusCode: 400 });
});
