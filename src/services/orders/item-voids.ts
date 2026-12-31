import { z } from 'zod';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS, type MemberRole } from '@/lib/permissions/rbac';
import type {
  DbOrderItemRow,
  DbOrderItemVoidRow,
  DbOrderRow,
  OrderItemVoidStatus,
  TaxConfig,
} from '@/types/database';
import { calculateOrderPricing, type OrderPricingBreakdown, type OrderStatus } from './logic';

export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'COMPLETED',
  'CANCELLED',
]);

export const PREP_STARTED_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'PREPARING',
  'READY',
  'SERVED',
]);

export const ELEVATED_VOID_OVERRIDE_ROLES: ReadonlySet<MemberRole> = new Set([
  'OWNER',
  'MANAGER',
]);

export const orderItemVoidRequestSchema = z.object({
  quantity: z.number().int().positive('Void quantity must be at least 1.'),
  reason: z
    .string()
    .trim()
    .min(3, 'A clear void reason (at least 3 characters) is required.')
    .max(500, 'Void reason must be 500 characters or fewer.'),
  idempotencyKey: z
    .string()
    .trim()
    .min(8, 'Idempotency key must be at least 8 characters.')
    .max(128, 'Idempotency key must be 128 characters or fewer.'),
  managerOverride: z.boolean().optional().default(false),
});

export type OrderItemVoidRequest = z.infer<typeof orderItemVoidRequestSchema>;

export interface VoidAuthorizationResult {
  allowed: boolean;
  code?: 'FORBIDDEN' | 'TERMINAL_ORDER' | 'OVERRIDE_REQUIRED';
  reason?: string;
}

export function authorizeOrderItemVoid(
  role: MemberRole,
  orderStatus: OrderStatus,
  managerOverride = false
): VoidAuthorizationResult {
  const perms = ROLE_DEFAULT_PERMISSIONS[role] ?? [];
  if (!perms.includes(PERMISSIONS.ORDERS_CANCEL)) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason: `Role ${role} is not permitted to void order items.`,
    };
  }

  if (TERMINAL_ORDER_STATUSES.has(orderStatus)) {
    return {
      allowed: false,
      code: 'TERMINAL_ORDER',
      reason: `Cannot void items on a ${orderStatus} order.`,
    };
  }

  if (PREP_STARTED_ORDER_STATUSES.has(orderStatus)) {
    if (!managerOverride || !ELEVATED_VOID_OVERRIDE_ROLES.has(role)) {
      return {
        allowed: false,
        code: 'OVERRIDE_REQUIRED',
        reason: `Order is already ${orderStatus}. An elevated manager override is required to void an item after preparation has started.`,
      };
    }
  }

  return { allowed: true };
}

export interface RecipeIngredientShare {
  ingredientId: string;
  quantityPerUnit: number;
}

export interface InventoryRestorationItem {
  ingredientId: string;
  quantityDelta: number;
  idempotencyKey: string;
}

export type RefundReconciliationStatus =
  | 'NONE'
  | 'MANUAL_REFUND_REQUIRED'
  | 'SPLIT_RECONCILIATION_REQUIRED';

export interface PaymentReconciliationSummary {
  settledPaidPaise: number;
  newTotalPaise: number;
  outstandingPaise: number;
  overpaidPaise: number;
  refundStatus: RefundReconciliationStatus;
  autoRefundIssued: false;
}

export interface ComputedItemVoidPlan {
  duplicate: boolean;
  existingVoid?: DbOrderItemVoidRow;
  orderItemId: string;
  originalQuantity: number;
  previouslyVoidedQuantity: number;
  quantityVoided: number;
  nextVoidedQuantity: number;
  remainingQuantity: number;
  nextItemStatus: OrderItemVoidStatus;
  allItemsVoided: boolean;
  parentOrderStatus: OrderStatus;
  parentOrderStatusTransitioned: boolean;
  allItemsVoidedRequiresManualClose: boolean;
  lifecycleNote?: string;
  pricing: OrderPricingBreakdown;
  paymentReconciliation: PaymentReconciliationSummary;
  inventoryRestorations: InventoryRestorationItem[];
}

export interface PlanOrderItemVoidInput {
  actorRestaurantId: string;
  actorRole: MemberRole;
  order: Pick<
    DbOrderRow,
    'id' | 'restaurant_id' | 'status' | 'discount_amount_paise' | 'inventory_deducted_at'
  >;
  targetItem: DbOrderItemRow;
  allOrderItems: DbOrderItemRow[];
  existingVoids: DbOrderItemVoidRow[];
  taxConfig: Pick<TaxConfig, 'taxRatePercent' | 'serviceChargePercent' | 'pricesIncludeTax'>;
  settledPaidPaise: number;
  hasSplitPayments: boolean;
  recipeIngredients: RecipeIngredientShare[];
  request: OrderItemVoidRequest;
}

export class ItemVoidError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 403 | 404 | 409
  ) {
    super(message);
    this.name = 'ItemVoidError';
  }
}

export function deriveItemVoidStatus(
  originalQuantity: number,
  voidedQuantity: number
): OrderItemVoidStatus {
  if (voidedQuantity <= 0) return 'ACTIVE';
  if (voidedQuantity >= originalQuantity) return 'VOIDED';
  return 'PARTIALLY_VOIDED';
}

export function reconcilePaymentsAfterVoid(params: {
  settledPaidPaise: number;
  newTotalPaise: number;
  hasSplitPayments: boolean;
}): PaymentReconciliationSummary {
  const settled = Math.max(0, Math.round(params.settledPaidPaise));
  const nextTotal = Math.max(0, Math.round(params.newTotalPaise));
  const outstandingPaise = Math.max(0, nextTotal - settled);
  const overpaidPaise = Math.max(0, settled - nextTotal);

  let refundStatus: RefundReconciliationStatus = 'NONE';
  if (overpaidPaise > 0) {
    refundStatus = params.hasSplitPayments
      ? 'SPLIT_RECONCILIATION_REQUIRED'
      : 'MANUAL_REFUND_REQUIRED';
  }

  return {
    settledPaidPaise: settled,
    newTotalPaise: nextTotal,
    outstandingPaise,
    overpaidPaise,
    refundStatus,
    // Automatic refunds are explicitly disallowed; refund settlement stays in the refund workflow.
    autoRefundIssued: false,
  };
}

export function buildInventoryRestorationPlan(params: {
  orderItemId: string;
  idempotencyKey: string;
  quantityVoided: number;
  inventoryWasDeducted: boolean;
  recipeIngredients: RecipeIngredientShare[];
}): InventoryRestorationItem[] {
  if (!params.inventoryWasDeducted || params.quantityVoided <= 0) {
    return [];
  }

  return params.recipeIngredients
    .filter((share) => share.quantityPerUnit > 0)
    .map((share) => ({
      ingredientId: share.ingredientId,
      quantityDelta: Number((share.quantityPerUnit * params.quantityVoided).toFixed(4)),
      idempotencyKey: `void-restore:${params.orderItemId}:${params.idempotencyKey}:${share.ingredientId}`,
    }));
}

export function resolveParentOrderStatusAfterVoid(
  currentStatus: OrderStatus,
  allItemsVoided: boolean
): {
  nextStatus: OrderStatus;
  transitioned: boolean;
  requiresManualClose: boolean;
  lifecycleNote?: string;
} {
  if (!allItemsVoided) {
    return {
      nextStatus: currentStatus,
      transitioned: false,
      requiresManualClose: false,
    };
  }
  if (currentStatus === 'PLACED' || currentStatus === 'ACCEPTED' || currentStatus === 'PREPARING') {
    return {
      nextStatus: 'CANCELLED',
      transitioned: true,
      requiresManualClose: false,
      lifecycleNote: 'All order items were voided; parent order transitioned to CANCELLED.',
    };
  }
  return {
    nextStatus: currentStatus,
    transitioned: false,
    requiresManualClose: true,
    lifecycleNote: `All order items were voided while the order is ${currentStatus}; manual reconciliation is required because ${currentStatus} cannot auto-transition to CANCELLED.`,
  };
}

function sumVoidedForItem(item: DbOrderItemRow, voids: DbOrderItemVoidRow[]): number {
  const fromHistory = voids
    .filter((v) => v.order_item_id === item.id)
    .reduce((sum, v) => sum + v.quantity_voided, 0);
  return Math.max(item.voided_quantity ?? 0, fromHistory);
}

/**
 * Computes a complete, validated, idempotent item-level void plan including
 * recalculating order totals from active remaining quantities, reconciling
 * settled/split payments without issuing automatic refunds, and deriving
 * atomic idempotent inventory restoration deltas.
 */
export function planOrderItemVoid(input: PlanOrderItemVoidInput): ComputedItemVoidPlan {
  const {
    actorRestaurantId,
    actorRole,
    order,
    targetItem,
    allOrderItems,
    existingVoids,
    taxConfig,
    settledPaidPaise,
    hasSplitPayments,
    recipeIngredients,
    request,
  } = input;

  // Enforce strict restaurant & order tenant boundaries.
  if (order.restaurant_id !== actorRestaurantId) {
    throw new ItemVoidError('Order not found for this restaurant.', 404);
  }
  if (targetItem.restaurant_id !== actorRestaurantId || targetItem.order_id !== order.id) {
    throw new ItemVoidError('Order item does not belong to this order and restaurant.', 404);
  }

  // Always enforce ORDERS_CANCEL RBAC before checking idempotency keys.
  const rolePerms = ROLE_DEFAULT_PERMISSIONS[actorRole] ?? [];
  if (!rolePerms.includes(PERMISSIONS.ORDERS_CANCEL)) {
    throw new ItemVoidError(`Role ${actorRole} is not permitted to void order items.`, 403);
  }

  // Idempotent retry runs BEFORE terminal-order/override rejection so retrying a void that
  // transitioned the parent order to CANCELLED returns 200 (duplicate: true) with ZERO
  // duplicate stock restoration.
  const existing = existingVoids.find(
    (v) => v.order_item_id === targetItem.id && v.idempotency_key === request.idempotencyKey
  );
  if (existing) {
    const previouslyVoided = sumVoidedForItem(targetItem, existingVoids);
    const activeLines = allOrderItems
      .map((item) => {
        const voided = sumVoidedForItem(item, existingVoids);
        const remaining = Math.max(0, item.quantity - voided);
        return {
          basePricePaise: item.unit_price_snapshot_paise,
          customizations: Array.isArray(item.customization_snapshot)
            ? item.customization_snapshot
            : [],
          quantity: remaining,
        };
      })
      .filter((line) => line.quantity > 0);
    const pricing = calculateOrderPricing(activeLines, taxConfig, order.discount_amount_paise);
    const allItemsVoided = activeLines.length === 0;

    return {
      duplicate: true,
      existingVoid: existing,
      orderItemId: targetItem.id,
      originalQuantity: targetItem.quantity,
      previouslyVoidedQuantity: previouslyVoided,
      quantityVoided: 0,
      nextVoidedQuantity: previouslyVoided,
      remainingQuantity: Math.max(0, targetItem.quantity - previouslyVoided),
      nextItemStatus: deriveItemVoidStatus(targetItem.quantity, previouslyVoided),
      allItemsVoided,
      parentOrderStatus: order.status,
      parentOrderStatusTransitioned: false,
      allItemsVoidedRequiresManualClose:
        allItemsVoided && (order.status === 'READY' || order.status === 'SERVED'),
      pricing,
      paymentReconciliation: reconcilePaymentsAfterVoid({
        settledPaidPaise,
        newTotalPaise: pricing.totalAmountPaise,
        hasSplitPayments,
      }),
      inventoryRestorations: [],
    };
  }

  const auth = authorizeOrderItemVoid(actorRole, order.status, request.managerOverride);
  if (!auth.allowed) {
    throw new ItemVoidError(auth.reason ?? 'Void not permitted.', auth.code === 'TERMINAL_ORDER' ? 409 : 403);
  }

  const previouslyVoided = sumVoidedForItem(targetItem, existingVoids);
  const availableToVoid = targetItem.quantity - previouslyVoided;

  if (availableToVoid <= 0) {
    throw new ItemVoidError('This order item has already been completely voided.', 409);
  }
  if (request.quantity > availableToVoid) {
    throw new ItemVoidError(
      `Cannot void ${request.quantity} units; only ${availableToVoid} active unit(s) remain.`,
      409
    );
  }

  const nextVoidedQuantity = previouslyVoided + request.quantity;
  const remainingQuantity = targetItem.quantity - nextVoidedQuantity;
  const nextItemStatus = deriveItemVoidStatus(targetItem.quantity, nextVoidedQuantity);

  // Recalculate order pricing using existing server-side pricing rules over active quantities only.
  // Order creation stores the base menu price in unit_price_snapshot_paise and option deltas in
  // customization_snapshot, so both MUST be included here to match calculateConfigurableOrderPricing.
  const activeLines = allOrderItems
    .map((item) => {
      const voided =
        item.id === targetItem.id ? nextVoidedQuantity : sumVoidedForItem(item, existingVoids);
      const remaining = Math.max(0, item.quantity - voided);
      return {
        basePricePaise: item.unit_price_snapshot_paise,
        customizations: Array.isArray(item.customization_snapshot)
          ? item.customization_snapshot
          : [],
        quantity: remaining,
      };
    })
    .filter((line) => line.quantity > 0);

  const allItemsVoided = activeLines.length === 0;
  const lifecycle = resolveParentOrderStatusAfterVoid(order.status, allItemsVoided);
  const pricing = calculateOrderPricing(activeLines, taxConfig, order.discount_amount_paise);

  return {
    duplicate: false,
    orderItemId: targetItem.id,
    originalQuantity: targetItem.quantity,
    previouslyVoidedQuantity: previouslyVoided,
    quantityVoided: request.quantity,
    nextVoidedQuantity,
    remainingQuantity,
    nextItemStatus,
    allItemsVoided,
    parentOrderStatus: lifecycle.nextStatus,
    parentOrderStatusTransitioned: lifecycle.transitioned,
    allItemsVoidedRequiresManualClose: lifecycle.requiresManualClose,
    lifecycleNote: lifecycle.lifecycleNote,
    pricing,
    paymentReconciliation: reconcilePaymentsAfterVoid({
      settledPaidPaise,
      newTotalPaise: pricing.totalAmountPaise,
      hasSplitPayments,
    }),
    inventoryRestorations: buildInventoryRestorationPlan({
      orderItemId: targetItem.id,
      idempotencyKey: request.idempotencyKey,
      quantityVoided: request.quantity,
      inventoryWasDeducted: Boolean(order.inventory_deducted_at),
      recipeIngredients,
    }),
  };
}
