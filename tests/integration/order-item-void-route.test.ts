import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  requireSupabaseDb: vi.fn(),
}));

vi.mock('@/lib/auth/session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/session')>('@/lib/auth/session');
  return {
    ...actual,
    requireRestaurantAccess: mocks.requireRestaurantAccess,
  };
});
vi.mock('@/lib/db', async () => {
  const actual = await vi.importActual<typeof import('@/lib/db')>('@/lib/db');
  return {
    ...actual,
    requireSupabaseDb: mocks.requireSupabaseDb,
  };
});

import { AuthError } from '@/lib/auth/session';
import { POST } from '@/app/api/admin/orders/[orderId]/items/[itemId]/void/route';
import { calculateConfigurableOrderPricing } from '@/services/orders/pricing-rules';
import type {
  DbOrderItemRow,
  DbOrderItemVoidRow,
  DbOrderRow,
  TaxConfig,
} from '@/types/database';

function createLockedDbHarness(options?: {
  failRpc?: boolean;
  initialOrderStatus?: DbOrderRow['status'];
  includeSecondItem?: boolean;
  memberRoles?: Record<string, string>;
  taxConfig?: TaxConfig;
  customerId?: string | null;
}) {
  const taxConfig: TaxConfig = options?.taxConfig ?? {
    taxRatePercent: 5,
    serviceChargePercent: 0,
    pricesIncludeTax: false,
  };
  const categoryByMenuItem: Record<string, string> = {
    'dish-1': 'cat-pizza',
    'dish-2': 'cat-sides',
  };
  const items: DbOrderItemRow[] = [
    {
      id: 'item-1',
      restaurant_id: 'rest-1',
      order_id: 'ord-1',
      menu_item_id: 'dish-1',
      item_name_snapshot: 'Margherita Pizza',
      quantity: 2,
      unit_price_snapshot_paise: 20000,
      customization_snapshot: [
        {
          customizationId: 'opt-cheese',
          groupName: 'Extras',
          optionType: 'ADDON',
          name: 'Extra Cheese',
          priceDeltaPaise: 5000,
        },
      ],
      special_instructions: null,
      total_price_paise: 50000,
      voided_quantity: 0,
      void_status: 'ACTIVE',
      created_at: '2026-12-28T10:00:00Z',
    },
  ];
  if (options?.includeSecondItem) {
    items.push({
      id: 'item-2',
      restaurant_id: 'rest-1',
      order_id: 'ord-1',
      menu_item_id: 'dish-2',
      item_name_snapshot: 'Garlic Bread',
      quantity: 2,
      unit_price_snapshot_paise: 10000,
      customization_snapshot: [],
      special_instructions: null,
      total_price_paise: 20000,
      voided_quantity: 0,
      void_status: 'ACTIVE',
      created_at: '2026-12-28T10:00:00Z',
    });
  }

  const initialPricing = calculateConfigurableOrderPricing({
    lines: items.map((it) => ({
      quantity: it.quantity,
      basePricePaise: it.unit_price_snapshot_paise,
      customizations: it.customization_snapshot,
      menuItemId: it.menu_item_id ?? undefined,
      categoryId: it.menu_item_id ? categoryByMenuItem[it.menu_item_id] ?? null : null,
    })),
    taxConfig,
    customerId: options?.customerId !== undefined ? options.customerId : 'cust-1',
    now: new Date('2026-12-28T10:00:00Z'),
  });

  const order: DbOrderRow = {
    id: 'ord-1',
    restaurant_id: 'rest-1',
    table_id: 'tbl-1',
    table_session_id: 'sess-1',
    customer_id: options?.customerId !== undefined ? options.customerId : 'cust-1',
    guest_session_id: null,
    order_number: 101,
    status: options?.initialOrderStatus ?? 'ACCEPTED',
    subtotal_paise: initialPricing.subtotalPaise,
    tax_amount_paise: initialPricing.taxAmountPaise,
    service_charge_paise: initialPricing.serviceChargePaise,
    discount_amount_paise: initialPricing.discountAmountPaise,
    total_amount_paise: initialPricing.totalAmountPaise,
    payment_status: 'PENDING',
    preferred_payment_method: null,
    special_instructions: null,
    inventory_deducted_at: '2026-12-28T10:00:00Z',
    inventory_restored_at: null,
    created_at: '2026-12-28T10:00:00Z',
    updated_at: '2026-12-28T10:00:00Z',
  };

  const memberRoles: Record<string, string> = options?.memberRoles ?? { 'mgr-1': 'MANAGER' };
  const voids: DbOrderItemVoidRow[] = [];
  const stockMovements = new Map<string, { ingredientId: string; delta: number }>();
  const inventory = new Map<string, number>([['ing-cheese', 10]]);
  const statusHistory: Array<{ from: string; to: string }> = [];
  const rpcCalls: Array<Record<string, unknown>> = [];
  let lockChain: Promise<void> = Promise.resolve();

  const withOrderLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = lockChain;
    let release!: () => void;
    lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const makeQuery = (table: string) => {
    const filters: Record<string, unknown> = {};
    const chain = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      },
      maybeSingle: async () => {
        if (table === 'orders') {
          const match = filters.id === order.id && filters.restaurant_id === order.restaurant_id;
          return { data: match ? { ...order } : null, error: null };
        }
        if (table === 'restaurants') {
          return { data: { id: 'rest-1', tax_config: taxConfig }, error: null };
        }
        if (table === 'recipes') {
          return { data: { id: 'recipe-1' }, error: null };
        }
        return { data: null, error: null };
      },
      then: (resolve: (val: { data: unknown; error: null }) => unknown) => {
        if (table === 'order_items') {
          return Promise.resolve({ data: items.map((it) => ({ ...it })), error: null }).then(
            resolve
          );
        }
        if (table === 'order_item_voids') {
          return Promise.resolve({ data: [...voids], error: null }).then(resolve);
        }
        if (table === 'payments') {
          return Promise.resolve({ data: [], error: null }).then(resolve);
        }
        if (table === 'recipe_ingredients') {
          return Promise.resolve({
            data: [{ ingredient_id: 'ing-cheese', quantity_required: 0.25 }],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      },
    };
    return chain;
  };

  const db = {
    from: (table: string) => makeQuery(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name !== 'rpc_void_order_item') {
        return { data: null, error: { message: `Unexpected RPC ${name}` } };
      }
      rpcCalls.push({ ...args });
      // Yield so concurrent callers overlap before acquiring the simulated row lock.
      await Promise.resolve();
      return withOrderLock(async () => {
        if (options?.failRpc) {
          return {
            data: null,
            error: { message: 'simulated database transaction failure', code: 'P0001' },
          };
        }
        // Assert caller never passes client-controlled role or precomputed pricing totals.
        expect(args).not.toHaveProperty('p_actor_role');
        expect(args).not.toHaveProperty('p_subtotal_paise');
        expect(args).not.toHaveProperty('p_tax_amount_paise');
        expect(args).not.toHaveProperty('p_service_charge_paise');
        expect(args).not.toHaveProperty('p_discount_amount_paise');
        expect(args).not.toHaveProperty('p_total_amount_paise');

        const actorId = String(args.p_actor_user_id);
        const actorRole = memberRoles[actorId];
        if (!actorRole || !['OWNER', 'MANAGER'].includes(actorRole)) {
          return {
            data: null,
            error: {
              message:
                'RESTRO_ERR:403:Active OWNER or MANAGER membership is required to void order items.',
              code: 'P0001',
            },
          };
        }

        const targetItem = items.find((it) => it.id === String(args.p_order_item_id));
        if (!targetItem) {
          return { data: null, error: { message: 'RESTRO_ERR:404:Order item not found.', code: 'P0001' } };
        }

        const qty = Number(args.p_quantity_voided);
        const key = String(args.p_idempotency_key);
        // Idempotency replay check runs BEFORE terminal-order rejection so retrying a void
        // that cancelled the parent order still returns 200 (duplicate: true).
        const existing = voids.find(
          (v) => v.order_item_id === targetItem.id && v.idempotency_key === key
        );
        if (existing) {
          return {
            data: {
              duplicate: true,
              voidId: existing.id,
              orderItemId: targetItem.id,
              actorRole: existing.voided_by_role,
              quantityVoided: 0,
              nextVoidedQuantity: targetItem.voided_quantity ?? 0,
              nextItemStatus: targetItem.void_status ?? 'ACTIVE',
              inventoryRestored: existing.inventory_restored,
              restoredIngredientCount: 0,
              subtotalPaise: order.subtotal_paise,
              discountAmountPaise: order.discount_amount_paise,
              taxAmountPaise: order.tax_amount_paise,
              serviceChargePaise: order.service_charge_paise,
              totalAmountPaise: order.total_amount_paise,
              parentOrderStatus: order.status,
              parentOrderStatusTransitioned: false,
            },
            error: null,
          };
        }

        if (order.status === 'COMPLETED' || order.status === 'CANCELLED') {
          return {
            data: null,
            error: {
              message: `RESTRO_ERR:409:Cannot void items on a ${order.status} order.`,
              code: 'P0001',
            },
          };
        }

        const prevVoided = targetItem.voided_quantity ?? 0;
        if (prevVoided + qty > targetItem.quantity) {
          return {
            data: null,
            error: {
              message: `RESTRO_ERR:409:Cannot void ${qty} units; only ${targetItem.quantity - prevVoided} active unit(s) remain.`,
              code: 'P0001',
            },
          };
        }
        targetItem.voided_quantity = prevVoided + qty;
        targetItem.void_status =
          targetItem.voided_quantity >= targetItem.quantity ? 'VOIDED' : 'PARTIALLY_VOIDED';

        const mvKey = `void_restore:${targetItem.id}:${key}:ing-cheese`;
        let restoredCount = 0;
        if (!stockMovements.has(mvKey)) {
          const delta = 0.25 * qty;
          stockMovements.set(mvKey, { ingredientId: 'ing-cheese', delta });
          inventory.set('ing-cheese', (inventory.get('ing-cheese') ?? 0) + delta);
          restoredCount += 1;
        }
        const voidRow: DbOrderItemVoidRow = {
          id: `void-${voids.length + 1}`,
          restaurant_id: order.restaurant_id,
          order_id: order.id,
          order_item_id: targetItem.id,
          quantity_voided: qty,
          reason: String(args.p_reason),
          voided_by: actorId,
          voided_by_role: actorRole as 'OWNER' | 'MANAGER',
          manager_override: Boolean(args.p_manager_override),
          idempotency_key: key,
          inventory_restored: restoredCount > 0,
          created_at: new Date().toISOString(),
        };
        voids.push(voidRow);

        // Recalculate totals transactionally inside the lock using configurable pricing parity.
        const nextPricing = calculateConfigurableOrderPricing({
          lines: items.map((it) => ({
            quantity: Math.max(0, it.quantity - (it.voided_quantity ?? 0)),
            basePricePaise: it.unit_price_snapshot_paise,
            customizations: it.customization_snapshot,
            menuItemId: it.menu_item_id ?? undefined,
            categoryId: it.menu_item_id ? categoryByMenuItem[it.menu_item_id] ?? null : null,
          })),
          taxConfig,
          customerId: order.customer_id,
          now: new Date(order.created_at),
        });

        const allVoided = items.every((it) => (it.voided_quantity ?? 0) >= it.quantity);
        let transitioned = false;
        if (allVoided && ['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status)) {
          statusHistory.push({ from: order.status, to: 'CANCELLED' });
          order.status = 'CANCELLED';
          transitioned = true;
        }
        order.subtotal_paise = nextPricing.subtotalPaise;
        order.discount_amount_paise = nextPricing.discountAmountPaise;
        order.tax_amount_paise = nextPricing.taxAmountPaise;
        order.service_charge_paise = nextPricing.serviceChargePaise;
        order.total_amount_paise = nextPricing.totalAmountPaise;

        return {
          data: {
            duplicate: false,
            voidId: voidRow.id,
            orderItemId: targetItem.id,
            actorRole,
            quantityVoided: qty,
            nextVoidedQuantity: targetItem.voided_quantity,
            nextItemStatus: targetItem.void_status,
            allItemsVoided: allVoided,
            inventoryRestored: restoredCount > 0,
            restoredIngredientCount: restoredCount,
            subtotalPaise: nextPricing.subtotalPaise,
            discountAmountPaise: nextPricing.discountAmountPaise,
            taxAmountPaise: nextPricing.taxAmountPaise,
            serviceChargePaise: nextPricing.serviceChargePaise,
            totalAmountPaise: nextPricing.totalAmountPaise,
            parentOrderStatus: order.status,
            parentOrderStatusTransitioned: transitioned,
          },
          error: null,
        };
      });
    },
  };

  return { db, order, items, item: items[0], voids, stockMovements, inventory, statusHistory, rpcCalls };
}

beforeEach(() => {
  mocks.requireRestaurantAccess.mockReset();
  mocks.requireSupabaseDb.mockReset();
});

describe('POST /api/admin/orders/[orderId]/items/[itemId]/void (#119)', () => {
  it('returns 403 when caller lacks ORDERS_CANCEL permission', async () => {
    mocks.requireRestaurantAccess.mockRejectedValue(new AuthError('Forbidden', 403));

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 1,
          reason: 'Out of stock',
          idempotencyKey: 'key-12345678',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBe(403);
    expect(mocks.requireSupabaseDb).not.toHaveBeenCalled();
  });

  it('returns 400 when void reason is missing or quantity is invalid', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 0,
          reason: 'x',
          idempotencyKey: 'short',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBe(400);
    expect(mocks.requireSupabaseDb).not.toHaveBeenCalled();
  });

  it('serializes concurrent voids with distinct idempotency keys, restores inventory once, and preserves customizations', async () => {
    const harness = createLockedDbHarness();
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const makeReq = (key: string) =>
      POST(
        new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            quantity: 2,
            reason: 'Guest cancelled pizza',
            idempotencyKey: key,
          }),
        }),
        { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
      );

    const [resA, resB] = await Promise.all([
      makeReq('concurrent-void-key-001'),
      makeReq('concurrent-void-key-002'),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);

    const okBody = await (resA.status === 200 ? resA : resB).json();
    expect(okBody.voided.inventoryRestored).toBe(true);
    expect(okBody.voided.allItemsVoided).toBe(true);
    expect(okBody.voided.parentOrderStatus).toBe('CANCELLED');
    expect(okBody.voided.parentOrderStatusTransitioned).toBe(true);

    // Exactly one void record, one stock movement (0.5 kg restored), and parent order CANCELLED.
    expect(harness.voids).toHaveLength(1);
    expect(harness.stockMovements.size).toBe(1);
    expect(harness.inventory.get('ing-cheese')).toBe(10.5);
    expect(harness.order.status).toBe('CANCELLED');
    expect(harness.statusHistory).toEqual([{ from: 'ACCEPTED', to: 'CANCELLED' }]);
  });

  it('leaves order, item, and inventory untouched when the atomic RPC fails', async () => {
    const harness = createLockedDbHarness({ failRpc: true });
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 1,
          reason: 'Out of stock',
          idempotencyKey: 'failing-rpc-key-001',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(harness.voids).toHaveLength(0);
    expect(harness.item.voided_quantity).toBe(0);
    expect(harness.item.void_status).toBe('ACTIVE');
    expect(harness.inventory.get('ing-cheese')).toBe(10);
    expect(harness.order.status).toBe('ACCEPTED');
  });

  it('recalculates authoritative totals inside the lock when two different items are voided concurrently', async () => {
    const harness = createLockedDbHarness({ includeSecondItem: true });
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const makeReq = (itemId: string, quantity: number, key: string) =>
      POST(
        new Request(`http://localhost/api/admin/orders/ord-1/items/${itemId}/void`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            quantity,
            reason: 'Guest updated order',
            idempotencyKey: key,
          }),
        }),
        { params: Promise.resolve({ orderId: 'ord-1', itemId }) }
      );

    // Both requests read the original order state (2 pizzas @ 25000 + 2 garlic bread @ 10000 = 70000 subtotal).
    // Voiding 1 pizza and 2 garlic bread concurrently must leave EXACTLY 1 pizza (25000 subtotal, 1250 tax, 26250 total).
    const [resItem1, resItem2] = await Promise.all([
      makeReq('item-1', 1, 'concurrent-diff-item-001'),
      makeReq('item-2', 2, 'concurrent-diff-item-002'),
    ]);

    expect([resItem1.status, resItem2.status]).toEqual([200, 200]);
    expect(harness.items[0].voided_quantity).toBe(1);
    expect(harness.items[0].void_status).toBe('PARTIALLY_VOIDED');
    expect(harness.items[1].voided_quantity).toBe(2);
    expect(harness.items[1].void_status).toBe('VOIDED');

    // Final persisted order totals MUST reflect BOTH voids (no stale overwrite).
    expect(harness.order.subtotal_paise).toBe(25000);
    expect(harness.order.tax_amount_paise).toBe(1250);
    expect(harness.order.total_amount_paise).toBe(26250);
    expect(harness.order.status).toBe('ACCEPTED');
    expect(harness.voids).toHaveLength(2);
    expect(harness.stockMovements.size).toBe(2);
    expect(harness.inventory.get('ing-cheese')).toBe(10.75);
  });

  it('rejects void attempts when RPC membership verification fails even if route access passed', async () => {
    const harness = createLockedDbHarness({ memberRoles: { 'mgr-1': 'WAITER' } });
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 1,
          reason: 'Out of stock',
          idempotencyKey: 'unauth-rpc-key-001',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBe(403);
    expect(harness.voids).toHaveLength(0);
    expect(harness.inventory.get('ing-cheese')).toBe(10);
  });

  it('allows idempotent retry after the final void cancels the parent order', async () => {
    const harness = createLockedDbHarness();
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const makeReq = (key: string) =>
      POST(
        new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            quantity: 2,
            reason: 'Guest cancelled entire order',
            idempotencyKey: key,
          }),
        }),
        { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
      );

    const first = await makeReq('cancel-retry-key-001');
    expect(first.status).toBe(200);
    expect(harness.order.status).toBe('CANCELLED');
    expect(harness.voids).toHaveLength(1);
    expect(harness.inventory.get('ing-cheese')).toBe(10.5);

    // Retry with the exact same idempotency key AFTER parent order is CANCELLED.
    const retry = await makeReq('cancel-retry-key-001');
    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody.duplicate).toBe(true);
    expect(harness.voids).toHaveLength(1);
    expect(harness.inventory.get('ing-cheese')).toBe(10.5);
  });

  it('preserves configurable discount rules and serviceChargeApplyAfterDiscount parity on void', async () => {
    const harness = createLockedDbHarness({
      includeSecondItem: true,
      taxConfig: {
        taxRatePercent: 5,
        serviceChargePercent: 10,
        pricesIncludeTax: false,
        serviceChargeApplyAfterDiscount: false,
        discountRules: [
          {
            id: 'rule-pizza-10',
            label: '10% off pizza orders >= 40000',
            enabled: true,
            type: 'PERCENTAGE',
            value: 10,
            priority: 10,
            minimumSubtotalPaise: 40000,
            menuItemIds: ['dish-1'],
            requiresCustomer: true,
          },
        ],
      },
    });
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    // Initially: 2 pizzas (50000) + 2 garlic bread (20000) = 70000 subtotal >= 40000 -> 5000 discount on pizza.
    expect(harness.order.discount_amount_paise).toBe(5000);

    // Void 1 pizza -> remaining subtotal = 25000 + 20000 = 45000 >= 40000 -> 10% off eligible pizza (2500).
    // serviceChargeApplyAfterDiscount=false -> 10% of 45000 = 4500; tax = 5% of (45000 - 2500) = 2125.
    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 1,
          reason: 'Adjusted pizza count',
          idempotencyKey: 'cfg-pricing-key-001',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.voided.pricing).toEqual({
      subtotalPaise: 45000,
      discountAmountPaise: 2500,
      taxAmountPaise: 2125,
      serviceChargePaise: 4500,
      totalAmountPaise: 49125,
    });
    expect(harness.order.subtotal_paise).toBe(45000);
    expect(harness.order.discount_amount_paise).toBe(2500);
    expect(harness.order.tax_amount_paise).toBe(2125);
    expect(harness.order.service_charge_paise).toBe(4500);
    expect(harness.order.total_amount_paise).toBe(49125);
  });
});
