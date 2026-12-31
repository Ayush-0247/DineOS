import {
  calculateConfigurableOrderPricing,
  isDiscountRuleEligible,
  type ConfigurablePricingResult,
  type DiscountRule,
  type PricingLine,
} from '@/services/orders/pricing-rules';
import type { PromoCodeStatus, TaxConfig } from '@/types/database';

export const PROMO_CODE_REGEX = /^[A-Z0-9_-]{3,40}$/;

export type PromoEvaluationStatus = 'VALID' | 'INVALID' | 'EXPIRED' | 'EXHAUSTED' | 'INELIGIBLE';

export interface PromoCodeRecordForEvaluation {
  id: string;
  code: string;
  discountRuleId: string;
  status: PromoCodeStatus;
  globalUsageLimit: number | null;
  perCustomerUsageLimit: number | null;
  usageCount: number;
  startsAt: string | null;
  endsAt: string | null;
  minimumSubtotalPaise: number | null;
  requiresCustomer: boolean;
}

export interface PromoEvaluationResult {
  valid: boolean;
  status: PromoEvaluationStatus;
  code: string;
  message: string;
  httpStatus: 200 | 400 | 403 | 409;
  rule?: DiscountRule;
  pricing?: ConfigurablePricingResult;
}

export function normalizePromoCode(raw: string | null | undefined): string {
  return (raw ?? '').trim().toUpperCase();
}

export function isValidPromoCodeFormat(raw: string | null | undefined): boolean {
  return PROMO_CODE_REGEX.test(normalizePromoCode(raw));
}

export function calculateLinesSubtotalPaise(lines: PricingLine[]): number {
  return lines.reduce((sum, line) => {
    const customDelta = line.customizations.reduce((acc, opt) => acc + opt.priceDeltaPaise, 0);
    return sum + Math.max(0, line.basePricePaise + customDelta) * line.quantity;
  }, 0);
}

/**
 * Evaluates a promo code and its linked pricing rule without leaking internal
 * usage counts, remaining redemptions, or per-customer limit numbers.
 */
export function evaluatePromoCodeEligibility(params: {
  rawCode: string;
  promo: PromoCodeRecordForEvaluation | null;
  customerRedemptionCount: number;
  lines: PricingLine[];
  taxConfig: Pick<TaxConfig, 'taxRatePercent' | 'pricesIncludeTax'> & {
    serviceChargePercent: number;
    serviceChargeApplyAfterDiscount?: boolean;
    discountRules?: DiscountRule[];
  };
  customerId?: string | null;
  now?: Date;
}): PromoEvaluationResult {
  const code = normalizePromoCode(params.rawCode);
  const now = params.now ?? new Date();
  const nowMs = now.getTime();

  if (!PROMO_CODE_REGEX.test(code)) {
    return {
      valid: false,
      status: 'INVALID',
      code,
      message: 'Enter a valid promo code (3–40 letters, numbers, hyphens, or underscores).',
      httpStatus: 400,
    };
  }

  const { promo } = params;
  if (!promo) {
    return {
      valid: false,
      status: 'INVALID',
      code,
      message: 'Invalid promo code.',
      httpStatus: 400,
    };
  }

  if (promo.status === 'EXPIRED' || (promo.endsAt && nowMs > new Date(promo.endsAt).getTime())) {
    return {
      valid: false,
      status: 'EXPIRED',
      code: promo.code,
      message: 'This promo code has expired.',
      httpStatus: 409,
    };
  }

  if (promo.status !== 'ACTIVE') {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'This promo code is currently unavailable.',
      httpStatus: 409,
    };
  }

  if (promo.startsAt && nowMs < new Date(promo.startsAt).getTime()) {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'This promo code is not active yet.',
      httpStatus: 409,
    };
  }

  const linkedRule = (params.taxConfig.discountRules ?? []).find(
    (rule) => rule.id === promo.discountRuleId
  );
  if (!linkedRule || !linkedRule.enabled) {
    return {
      valid: false,
      status: 'INVALID',
      code: promo.code,
      message: 'This promo code is currently unavailable.',
      httpStatus: 409,
    };
  }

  if (linkedRule.endsAt && nowMs > new Date(linkedRule.endsAt).getTime()) {
    return {
      valid: false,
      status: 'EXPIRED',
      code: promo.code,
      message: 'This promo code has expired.',
      httpStatus: 409,
    };
  }

  if (linkedRule.startsAt && nowMs < new Date(linkedRule.startsAt).getTime()) {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'This promo code is not active yet.',
      httpStatus: 409,
    };
  }

  if ((promo.requiresCustomer || linkedRule.requiresCustomer) && !params.customerId) {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'Please sign in to use this promo code.',
      httpStatus: 403,
    };
  }

  const subtotalPaise = calculateLinesSubtotalPaise(params.lines);
  const effectiveMinSubtotal = Math.max(
    promo.minimumSubtotalPaise ?? 0,
    linkedRule.minimumSubtotalPaise ?? 0
  );
  if (effectiveMinSubtotal > 0 && subtotalPaise < effectiveMinSubtotal) {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'Your order does not meet the minimum spend for this promo code.',
      httpStatus: 409,
    };
  }

  if (
    !isDiscountRuleEligible(
      linkedRule,
      { lines: params.lines, customerId: params.customerId, now },
      subtotalPaise,
      { allowPromoOnly: true }
    )
  ) {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'This promo code does not apply to the items in your cart.',
      httpStatus: 409,
    };
  }

  if (promo.globalUsageLimit !== null && promo.usageCount >= promo.globalUsageLimit) {
    return {
      valid: false,
      status: 'EXHAUSTED',
      code: promo.code,
      message: 'This promo code has been fully redeemed.',
      httpStatus: 409,
    };
  }

  if (
    promo.perCustomerUsageLimit !== null &&
    params.customerRedemptionCount >= promo.perCustomerUsageLimit
  ) {
    return {
      valid: false,
      status: 'EXHAUSTED',
      code: promo.code,
      message: 'You have reached the usage limit for this promo code.',
      httpStatus: 409,
    };
  }

  const pricing = calculateConfigurableOrderPricing({
    lines: params.lines,
    taxConfig: params.taxConfig,
    customerId: params.customerId,
    now,
    promoSelection: {
      promoCodeId: promo.id,
      code: promo.code,
      rule: linkedRule,
      minimumSubtotalPaise: promo.minimumSubtotalPaise,
      requiresCustomer: promo.requiresCustomer,
    },
  });

  if (!pricing.pricingSnapshot.promo || pricing.discountAmountPaise <= 0) {
    return {
      valid: false,
      status: 'INELIGIBLE',
      code: promo.code,
      message: 'This promo code does not apply to the items in your cart.',
      httpStatus: 409,
    };
  }

  return {
    valid: true,
    status: 'VALID',
    code: promo.code,
    message: `Promo code ${promo.code} applied.`,
    httpStatus: 200,
    rule: linkedRule,
    pricing,
  };
}

/**
 * Strips promo-code-only discount rules before returning restaurant taxConfig
 * to customer clients so secret/private codes' underlying rules are not exposed.
 */
export function stripPromoOnlyRulesForCustomer<
  T extends { discountRules?: DiscountRule[] },
>(taxConfig: T): T {
  if (!taxConfig.discountRules?.length) return taxConfig;
  return {
    ...taxConfig,
    discountRules: taxConfig.discountRules.filter((rule) => !rule.requiresPromoCode),
  };
}

/**
 * Documented lifecycle policy for promo redemptions across payment & order transitions.
 * - Unpaid cancellation (customer, manager, or unpaid full-order void): releases redemption
 *   and decrements usage_count; order pricing_snapshot and receipts stay immutable.
 * - Split payments: one promo redemption per order; discountAmountPaise is distributed
 *   proportionally across participants by existing split calculators.
 * - Partial/full refunds on settled orders: redemption remains CONSUMED; historical order
 *   and receipt snapshots are never recalculated.
 * - Partial item voids: redemption remains CONSUMED; historical order/receipt snapshots stay
 *   immutable. Full-order void on an unpaid order transitions to CANCELLED and releases.
 */
export const PROMO_LIFECYCLE_POLICY = {
  unpaidCancellation: 'RELEASE_AND_DECREMENT',
  paidCancellationOrRefund: 'KEEP_CONSUMED_NO_RECALC',
  splitPayments: 'ONE_REDEMPTION_PER_ORDER_PROPORTIONAL_ALLOCATION',
  partialItemVoid: 'KEEP_CONSUMED_IMMUTABLE_SNAPSHOT',
  fullUnpaidItemVoid: 'RELEASE_ON_ORDER_CANCELLED',
} as const;
