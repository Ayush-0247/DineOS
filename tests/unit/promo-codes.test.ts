import { describe, expect, it } from 'vitest';
import { hasPermission, PERMISSIONS } from '@/lib/permissions/rbac';
import {
  placeOrderSchema,
  promoCodeCreateSchema,
  promoCodeUpdateSchema,
} from '@/lib/validations/schemas';
import { sanitizeAuditLogMetadata } from '@/services/audit/logic';
import { serializeCanonicalOrderPayload } from '@/services/orders/logic';
import {
  calculateConfigurableOrderPricing,
  type DiscountRule,
} from '@/services/orders/pricing-rules';
import {
  evaluatePromoCodeEligibility,
  normalizePromoCode,
  stripPromoOnlyRulesForCustomer,
  type PromoCodeRecordForEvaluation,
} from '@/services/orders/promo-codes';

const ITEM_1 = '00000000-0000-4000-8000-000000000001';
const CAT_1 = '00000000-0000-4000-8000-000000000002';
const ITEM_2 = '00000000-0000-4000-8000-000000000003';
const NOW = new Date('2026-12-30T12:00:00.000Z');

const baseLines = [
  { basePricePaise: 20000, customizations: [], quantity: 1, menuItemId: ITEM_1, categoryId: CAT_1 },
];

function makeRule(overrides: Partial<DiscountRule> = {}): DiscountRule {
  return {
    id: 'rule-welcome',
    label: 'Welcome 10% off',
    enabled: true,
    type: 'PERCENTAGE',
    value: 10,
    priority: 10,
    requiresPromoCode: true,
    ...overrides,
  };
}

function makePromo(
  overrides: Partial<PromoCodeRecordForEvaluation> = {}
): PromoCodeRecordForEvaluation {
  return {
    id: 'promo-uuid-1',
    code: 'WELCOME10',
    discountRuleId: 'rule-welcome',
    status: 'ACTIVE',
    globalUsageLimit: 100,
    perCustomerUsageLimit: 1,
    usageCount: 42,
    startsAt: '2026-12-01T00:00:00.000Z',
    endsAt: '2027-01-31T23:59:59.000Z',
    minimumSubtotalPaise: 10000,
    requiresCustomer: false,
    ...overrides,
  };
}

describe('promo code eligibility & pricing integration', () => {
  it('normalizes promo codes to trimmed uppercase', () => {
    expect(normalizePromoCode('  welcome10 ')).toBe('WELCOME10');
    expect(normalizePromoCode(null)).toBe('');
  });

  it('keeps promo-only rules out of automatic selection and customer context', () => {
    const promoOnlyRule = makeRule({ priority: 999 });
    const autoRule = makeRule({ id: 'auto', label: 'Auto 5%', value: 5, priority: 1, requiresPromoCode: false });

    const autoPricing = calculateConfigurableOrderPricing({
      lines: baseLines,
      taxConfig: { taxRatePercent: 5, serviceChargePercent: 0, discountRules: [promoOnlyRule, autoRule] },
      now: NOW,
    });
    expect(autoPricing.pricingSnapshot.discount?.id).toBe('auto');

    const stripped = stripPromoOnlyRulesForCustomer({ discountRules: [promoOnlyRule, autoRule] });
    expect(stripped.discountRules?.map((r) => r.id)).toEqual(['auto']);
  });

  it('reuses the existing pricing pipeline and never stacks with automatic rules', () => {
    const promoRule = makeRule({ id: 'rule-welcome', value: 10, priority: 1 });
    const autoRule = makeRule({ id: 'auto', label: 'Auto 20%', value: 20, priority: 99, requiresPromoCode: false });

    const result = evaluatePromoCodeEligibility({
      rawCode: 'welcome10',
      promo: makePromo(),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig: {
        taxRatePercent: 5,
        serviceChargePercent: 10,
        pricesIncludeTax: false,
        serviceChargeApplyAfterDiscount: true,
        discountRules: [promoRule, autoRule],
      },
      now: NOW,
    });

    expect(result.valid).toBe(true);
    expect(result.status).toBe('VALID');
    expect(result.pricing?.discountAmountPaise).toBe(2000);
    expect(result.pricing?.taxAmountPaise).toBe(900);
    expect(result.pricing?.serviceChargePaise).toBe(1800);
    expect(result.pricing?.totalAmountPaise).toBe(20700);
    expect(result.pricing?.pricingSnapshot.promo).toMatchObject({
      promoCodeId: 'promo-uuid-1',
      code: 'WELCOME10',
      discountRuleId: 'rule-welcome',
      discountAmountPaise: 2000,
    });
  });

  it('returns clear non-leaking feedback for invalid, expired, exhausted, and ineligible states', () => {
    const taxConfig = { taxRatePercent: 5, serviceChargePercent: 0, discountRules: [makeRule()] };

    const badFormat = evaluatePromoCodeEligibility({
      rawCode: '!!',
      promo: null,
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(badFormat.status).toBe('INVALID');

    const missing = evaluatePromoCodeEligibility({
      rawCode: 'NOPE99',
      promo: null,
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(missing.status).toBe('INVALID');

    const expired = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo({ endsAt: '2026-12-29T00:00:00.000Z' }),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(expired.status).toBe('EXPIRED');

    const globalExhausted = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo({ globalUsageLimit: 50, usageCount: 50 }),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(globalExhausted.status).toBe('EXHAUSTED');
    expect(globalExhausted.message).not.toMatch(/50/);

    const customerExhausted = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo({ perCustomerUsageLimit: 2, usageCount: 10 }),
      customerRedemptionCount: 2,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(customerExhausted.status).toBe('EXHAUSTED');
    expect(customerExhausted.message).not.toMatch(/2|10/);

    const paused = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo({ status: 'PAUSED' }),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(paused.status).toBe('INELIGIBLE');

    const minSpend = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo({ minimumSubtotalPaise: 50000 }),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      now: NOW,
    });
    expect(minSpend.status).toBe('INELIGIBLE');

    const signedInOnly = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo({ requiresCustomer: true }),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig,
      customerId: null,
      now: NOW,
    });
    expect(signedInOnly.status).toBe('INELIGIBLE');
    expect(signedInOnly.httpStatus).toBe(403);

    const wrongItem = evaluatePromoCodeEligibility({
      rawCode: 'WELCOME10',
      promo: makePromo(),
      customerRedemptionCount: 0,
      lines: baseLines,
      taxConfig: { taxRatePercent: 5, serviceChargePercent: 0, discountRules: [makeRule({ menuItemIds: [ITEM_2] })] },
      now: NOW,
    });
    expect(wrongItem.status).toBe('INELIGIBLE');
  });

  it('includes promoCode in idempotency payload hashing and validates promo schemas', () => {
    const basePayload = {
      items: [{ menuItemId: ITEM_1, quantity: 1, customizationIds: [] }],
      paymentMethod: 'CASH' as const,
    };
    const withoutPromo = serializeCanonicalOrderPayload(basePayload);
    const withPromoA = serializeCanonicalOrderPayload({ ...basePayload, promoCode: 'welcome10' });
    const withPromoB = serializeCanonicalOrderPayload({ ...basePayload, promoCode: 'SAVE20' });
    expect(withoutPromo).not.toBe(withPromoA);
    expect(withPromoA).not.toBe(withPromoB);

    expect(promoCodeCreateSchema.safeParse({
      code: 'save_15',
      discountRuleId: 'rule-1',
      globalUsageLimit: 10,
      perCustomerUsageLimit: 1,
    }).success).toBe(true);
    expect(promoCodeCreateSchema.safeParse({
      code: 'bad code!',
      discountRuleId: 'rule-1',
    }).success).toBe(false);
    expect(promoCodeUpdateSchema.safeParse({
      startsAt: '2026-12-30T10:00:00.000Z',
      endsAt: '2026-12-29T10:00:00.000Z',
    }).success).toBe(false);
    expect(placeOrderSchema.safeParse({
      ...basePayload,
      promoCode: 'WELCOME10',
    }).success).toBe(true);
  });

  it('enforces RBAC and safe audit metadata allowlisting', () => {
    expect(hasPermission('OWNER', [], PERMISSIONS.PRICING_MANAGE)).toBe(true);
    expect(hasPermission('MANAGER', [], PERMISSIONS.PRICING_MANAGE)).toBe(true);
    expect(hasPermission('WAITER', [], PERMISSIONS.PRICING_MANAGE)).toBe(false);
    expect(hasPermission('KITCHEN', [], PERMISSIONS.PRICING_MANAGE)).toBe(false);
    expect(hasPermission('CUSTOMER', [], PERMISSIONS.PRICING_MANAGE)).toBe(false);

    const sanitized = sanitizeAuditLogMetadata({
      promoCode: 'WELCOME10',
      discountRuleId: 'rule-welcome',
      previousStatus: 'ACTIVE',
      status: 'PAUSED',
      globalUsageLimit: 50,
      secret: 'should-be-dropped',
    });
    expect(sanitized).toEqual({
      promoCode: 'WELCOME10',
      discountRuleId: 'rule-welcome',
      previousStatus: 'ACTIVE',
      status: 'PAUSED',
      globalUsageLimit: 50,
    });
  });
});
