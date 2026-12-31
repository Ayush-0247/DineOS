import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapOrderItem } from '@/lib/supabase/mappers';
import {
  ItemVoidError,
  orderItemVoidRequestSchema,
  planOrderItemVoid,
  resolveParentOrderStatusAfterVoid,
} from '@/services/orders/item-voids';
import { calculateOrderPricing, projectOrderForKitchen } from '@/services/orders/logic';
import type { DbOrderItemRow, DbOrderItemVoidRow, DbOrderRow } from '@/types/database';

const TAX_CONFIG = {
  taxRatePercent: 5,
  serviceChargePercent: 10,
  pricesIncludeTax: false,
};

function makeOrder(overrides: Partial<DbOrderRow> = {}): DbOrderRow {
  return {
    id: 'ord-1',
    restaurant_id: 'rest-1',
    table_id: 'tbl-1',
    table_session_id: 'sess-1',
    customer_id: 'cust-1',
    guest_session_id: null,
    order_number: 42,
    status: 'PLACED',
    subtotal_paise: 50000,
    tax_amount_paise: 2500,
    service_charge_paise: 5000,
    discount_amount_paise: 0,
    total_amount_paise: 57500,
    payment_status: 'PENDING',
    preferred_payment_method: null,
    special_instructions: null,
    inventory_deducted_at: '2026-12-27T10:00:00Z',
    inventory_restored_at: null,
    created_at: '2026-12-27T10:00:00Z',
    updated_at: '2026-12-27T10:00:00Z',
    ...overrides,
  };
}

function makeItem(overrides: Partial<DbOrderItemRow> = {}): DbOrderItemRow {
  return {
    id: 'item-1',
    restaurant_id: 'rest-1',
    order_id: 'ord-1',
    menu_item_id: 'dish-1',
    item_name_snapshot: 'Paneer Tikka',
    quantity: 3,
    unit_price_snapshot_paise: 10000,
    customization_snapshot: [],
    special_instructions: null,
    total_price_paise: 30000,
    voided_quantity: 0,
    void_status: 'ACTIVE',
    created_at: '2026-12-27T10:00:00Z',
    ...overrides,
  };
}

const VALID_REQ = {
  quantity: 1,
  reason: 'Guest changed mind before cooking',
  idempotencyKey: 'void-key-0001',
  managerOverride: false,
};

describe('order item void workflow (#119)', () => {
  it('handles partial quantity voids, recalculates pricing, and plans proportional inventory restore', () => {
    const itemA = makeItem({ id: 'item-1', quantity: 3, unit_price_snapshot_paise: 10000 });
    const itemB = makeItem({ id: 'item-2', quantity: 2, unit_price_snapshot_paise: 10000, total_price_paise: 20000 });

    const plan = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'MANAGER',
      order: makeOrder(),
      targetItem: itemA,
      allOrderItems: [itemA, itemB],
      existingVoids: [],
      taxConfig: TAX_CONFIG,
      settledPaidPaise: 0,
      hasSplitPayments: false,
      recipeIngredients: [{ ingredientId: 'ing-paneer', quantityPerUnit: 0.25 }],
      request: VALID_REQ,
    });

    expect(plan.duplicate).toBe(false);
    expect(plan.nextVoidedQuantity).toBe(1);
    expect(plan.remainingQuantity).toBe(2);
    expect(plan.nextItemStatus).toBe('PARTIALLY_VOIDED');
    expect(plan.allItemsVoided).toBe(false);
    // 4 remaining units * 10000 = 40000; tax 5% = 2000; service 10% = 4000; total = 46000
    expect(plan.pricing).toEqual({
      subtotalPaise: 40000,
      discountAmountPaise: 0,
      taxAmountPaise: 2000,
      serviceChargePaise: 4000,
      totalAmountPaise: 46000,
    });
    expect(plan.inventoryRestorations).toEqual([
      {
        ingredientId: 'ing-paneer',
        quantityDelta: 0.25,
        idempotencyKey: 'void-restore:item-1:void-key-0001:ing-paneer',
      },
    ]);
    expect(plan.paymentReconciliation.refundStatus).toBe('NONE');
    expect(plan.paymentReconciliation.autoRefundIssued).toBe(false);
  });

  it('prevents double-voiding and blocks double inventory restoration on idempotent retries', () => {
    const item = makeItem({ quantity: 2, voided_quantity: 1, void_status: 'PARTIALLY_VOIDED' });
    const existingVoid: DbOrderItemVoidRow = {
      id: 'void-1',
      restaurant_id: 'rest-1',
      order_id: 'ord-1',
      order_item_id: 'item-1',
      quantity_voided: 1,
      reason: 'Guest changed mind',
      voided_by: 'mgr-1',
      voided_by_role: 'MANAGER',
      manager_override: false,
      idempotency_key: 'void-key-0001',
      inventory_restored: true,
      created_at: '2026-12-27T10:05:00Z',
    };

    const retry = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'MANAGER',
      order: makeOrder(),
      targetItem: item,
      allOrderItems: [item],
      existingVoids: [existingVoid],
      taxConfig: TAX_CONFIG,
      settledPaidPaise: 0,
      hasSplitPayments: false,
      recipeIngredients: [{ ingredientId: 'ing-paneer', quantityPerUnit: 0.25 }],
      request: VALID_REQ,
    });
    expect(retry.duplicate).toBe(true);
    expect(retry.inventoryRestorations).toEqual([]);

    // Concurrent void exceeding remaining active quantity fails with 409
    expect(() =>
      planOrderItemVoid({
        actorRestaurantId: 'rest-1',
        actorRole: 'MANAGER',
        order: makeOrder(),
        targetItem: item,
        allOrderItems: [item],
        existingVoids: [existingVoid],
        taxConfig: TAX_CONFIG,
        settledPaidPaise: 0,
        hasSplitPayments: false,
        recipeIngredients: [],
        request: { ...VALID_REQ, quantity: 2, idempotencyKey: 'void-key-0002' },
      })
    ).toThrowError(ItemVoidError);
  });

  it('requires elevated manager override once preparation has started and rejects terminal orders', () => {
    const item = makeItem();
    expect(() =>
      planOrderItemVoid({
        actorRestaurantId: 'rest-1',
        actorRole: 'MANAGER',
        order: makeOrder({ status: 'PREPARING' }),
        targetItem: item,
        allOrderItems: [item],
        existingVoids: [],
        taxConfig: TAX_CONFIG,
        settledPaidPaise: 0,
        hasSplitPayments: false,
        recipeIngredients: [],
        request: { ...VALID_REQ, managerOverride: false },
      })
    ).toThrow(/manager override/i);

    const allowedWithOverride = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'OWNER',
      order: makeOrder({ status: 'PREPARING' }),
      targetItem: item,
      allOrderItems: [item],
      existingVoids: [],
      taxConfig: TAX_CONFIG,
      settledPaidPaise: 0,
      hasSplitPayments: false,
      recipeIngredients: [],
      request: { ...VALID_REQ, managerOverride: true },
    });
    expect(allowedWithOverride.nextVoidedQuantity).toBe(1);

    expect(() =>
      planOrderItemVoid({
        actorRestaurantId: 'rest-1',
        actorRole: 'OWNER',
        order: makeOrder({ status: 'COMPLETED' }),
        targetItem: item,
        allOrderItems: [item],
        existingVoids: [],
        taxConfig: TAX_CONFIG,
        settledPaidPaise: 0,
        hasSplitPayments: false,
        recipeIngredients: [],
        request: { ...VALID_REQ, managerOverride: true },
      })
    ).toThrow(/COMPLETED/i);
  });

  it('enforces RBAC permissions, non-empty reason, and cross-tenant isolation', () => {
    const item = makeItem();
    expect(orderItemVoidRequestSchema.safeParse({ ...VALID_REQ, reason: '  ' }).success).toBe(false);

    for (const role of ['WAITER', 'KITCHEN', 'CUSTOMER'] as const) {
      expect(() =>
        planOrderItemVoid({
          actorRestaurantId: 'rest-1',
          actorRole: role,
          order: makeOrder(),
          targetItem: item,
          allOrderItems: [item],
          existingVoids: [],
          taxConfig: TAX_CONFIG,
          settledPaidPaise: 0,
          hasSplitPayments: false,
          recipeIngredients: [],
          request: VALID_REQ,
        })
      ).toThrow(/not permitted/i);
    }

    expect(() =>
      planOrderItemVoid({
        actorRestaurantId: 'rest-other',
        actorRole: 'OWNER',
        order: makeOrder(),
        targetItem: item,
        allOrderItems: [item],
        existingVoids: [],
        taxConfig: TAX_CONFIG,
        settledPaidPaise: 0,
        hasSplitPayments: false,
        recipeIngredients: [],
        request: VALID_REQ,
      })
    ).toThrow(/restaurant/i);
  });

  it('flags paid and split-payment reconciliation explicitly without auto-refunding', () => {
    const item = makeItem({ quantity: 2, unit_price_snapshot_paise: 10000 });
    const paidPlan = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'MANAGER',
      order: makeOrder({ payment_status: 'SUCCESS' }),
      targetItem: item,
      allOrderItems: [item],
      existingVoids: [],
      taxConfig: { taxRatePercent: 0, serviceChargePercent: 0, pricesIncludeTax: false },
      settledPaidPaise: 20000,
      hasSplitPayments: false,
      recipeIngredients: [],
      request: VALID_REQ,
    });
    expect(paidPlan.paymentReconciliation).toEqual({
      settledPaidPaise: 20000,
      newTotalPaise: 10000,
      outstandingPaise: 0,
      overpaidPaise: 10000,
      refundStatus: 'MANUAL_REFUND_REQUIRED',
      autoRefundIssued: false,
    });

    const splitPlan = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'MANAGER',
      order: makeOrder({ payment_status: 'SUCCESS' }),
      targetItem: item,
      allOrderItems: [item],
      existingVoids: [],
      taxConfig: { taxRatePercent: 0, serviceChargePercent: 0, pricesIncludeTax: false },
      settledPaidPaise: 20000,
      hasSplitPayments: true,
      recipeIngredients: [],
      request: VALID_REQ,
    });
    expect(splitPlan.paymentReconciliation.refundStatus).toBe('SPLIT_RECONCILIATION_REQUIRED');
    expect(splitPlan.paymentReconciliation.autoRefundIssued).toBe(false);
  });

  it('hides voided quantities from kitchen tickets while preserving remaining active units', () => {
    const ticket = projectOrderForKitchen({
      id: 'ord-1',
      orderNumber: 42,
      tableNumber: 'T4',
      tableSection: 'Main',
      status: 'ACCEPTED',
      specialInstructions: null,
      createdAt: '2026-12-27T10:00:00Z',
      updatedAt: '2026-12-27T10:05:00Z',
      items: [
        {
          id: 'i-partial',
          itemNameSnapshot: 'Paneer Tikka',
          quantity: 3,
          voidedQuantity: 1,
          customizationSnapshot: [],
          specialInstructions: null,
        },
        {
          id: 'i-full',
          itemNameSnapshot: 'Cold Coffee',
          quantity: 2,
          voidedQuantity: 2,
          customizationSnapshot: [],
          specialInstructions: null,
        },
      ],
    });

    expect(ticket.items).toHaveLength(1);
    expect(ticket.items[0]).toMatchObject({ id: 'i-partial', quantity: 2 });
  });

  it('preserves customization_snapshot price deltas consistently with calculateOrderPricing', () => {
    const customizations = [
      {
        customizationId: 'opt-cheese',
        groupName: 'Extras',
        optionType: 'ADDON' as const,
        name: 'Extra Cheese',
        priceDeltaPaise: 5000,
      },
    ];
    const item = makeItem({
      quantity: 3,
      unit_price_snapshot_paise: 25000,
      customization_snapshot: customizations,
      total_price_paise: 90000,
    });

    const plan = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'MANAGER',
      order: makeOrder({ subtotal_paise: 90000 }),
      targetItem: item,
      allOrderItems: [item],
      existingVoids: [],
      taxConfig: TAX_CONFIG,
      settledPaidPaise: 0,
      hasSplitPayments: false,
      recipeIngredients: [],
      request: VALID_REQ,
    });

    const expected = calculateOrderPricing(
      [{ basePricePaise: 25000, customizations, quantity: 2 }],
      TAX_CONFIG,
      0
    );
    expect(plan.pricing).toEqual(expected);
    // 2 remaining * (25000 base + 5000 extra cheese) = 60000
    expect(plan.pricing.subtotalPaise).toBe(60000);
  });

  it('reconciles parent order lifecycle when all items are voided', () => {
    expect(resolveParentOrderStatusAfterVoid('ACCEPTED', true)).toMatchObject({
      nextStatus: 'CANCELLED',
      transitioned: true,
      requiresManualClose: false,
    });
    expect(resolveParentOrderStatusAfterVoid('READY', true)).toMatchObject({
      nextStatus: 'READY',
      transitioned: false,
      requiresManualClose: true,
    });
    expect(resolveParentOrderStatusAfterVoid('ACCEPTED', false)).toMatchObject({
      nextStatus: 'ACCEPTED',
      transitioned: false,
      requiresManualClose: false,
    });

    const item = makeItem({ quantity: 1 });
    const fullVoid = planOrderItemVoid({
      actorRestaurantId: 'rest-1',
      actorRole: 'OWNER',
      order: makeOrder({ status: 'ACCEPTED' }),
      targetItem: item,
      allOrderItems: [item],
      existingVoids: [],
      taxConfig: TAX_CONFIG,
      settledPaidPaise: 0,
      hasSplitPayments: false,
      recipeIngredients: [],
      request: VALID_REQ,
    });
    expect(fullVoid.allItemsVoided).toBe(true);
    expect(fullVoid.parentOrderStatus).toBe('CANCELLED');
    expect(fullVoid.parentOrderStatusTransitioned).toBe(true);
  });

  it('maps persisted voided_quantity and void_status in mapOrderItem with safe defaults', () => {
    const active = mapOrderItem(makeItem({ voided_quantity: undefined, void_status: undefined }));
    expect(active.voidedQuantity).toBe(0);
    expect(active.voidStatus).toBe('ACTIVE');

    const partial = mapOrderItem(
      makeItem({ quantity: 3, voided_quantity: 1, void_status: 'PARTIALLY_VOIDED' })
    );
    expect(partial.voidedQuantity).toBe(1);
    expect(partial.voidStatus).toBe('PARTIALLY_VOIDED');

    const voided = mapOrderItem(
      makeItem({ quantity: 2, voided_quantity: 2, void_status: 'VOIDED' })
    );
    expect(voided.voidedQuantity).toBe(2);
    expect(voided.voidStatus).toBe('VOIDED');
  });

  it('defines atomic row-locked RPC and idempotent stock restoration in docs/pending-migrations/order_item_voids.sql', () => {
    const sql = readFileSync(
      join(process.cwd(), 'docs', 'pending-migrations', 'order_item_voids.sql'),
      'utf8'
    );
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.rpc_void_order_item');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('ORDER_CANCEL_RESTORE');
    expect(sql).toContain('ON CONFLICT (idempotency_key) DO NOTHING');
    expect(sql).toContain('INSERT INTO public.order_status_history');
    expect(sql).toContain("SET status = 'FAILED'");
  });
});
