import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '@/lib/errors';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  getAuthenticatedUser: vi.fn(),
  getValidatedDiningContext: vi.fn(),
  listPromoCodesForAdmin: vi.fn(),
  createPromoCode: vi.fn(),
  getPromoCodeDetailForAdmin: vi.fn(),
  updatePromoCode: vi.fn(),
  validatePromoCodeForCustomer: vi.fn(),
}));

vi.mock('@/lib/auth/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/session')>();
  return {
    ...actual,
    requireRestaurantAccess: mocks.requireRestaurantAccess,
    getAuthenticatedUser: mocks.getAuthenticatedUser,
  };
});

vi.mock('@/services/tables', () => ({
  getValidatedDiningContext: mocks.getValidatedDiningContext,
}));

vi.mock('@/services/orders/promo-codes.server', () => ({
  listPromoCodesForAdmin: mocks.listPromoCodesForAdmin,
  createPromoCode: mocks.createPromoCode,
  getPromoCodeDetailForAdmin: mocks.getPromoCodeDetailForAdmin,
  updatePromoCode: mocks.updatePromoCode,
  validatePromoCodeForCustomer: mocks.validatePromoCodeForCustomer,
}));

import { GET as listAdminPromos, POST as createAdminPromo } from '@/app/api/admin/promo-codes/route';
import { GET as getAdminPromo, PATCH as patchAdminPromo } from '@/app/api/admin/promo-codes/[promoId]/route';
import { POST as validateCustomerPromo } from '@/app/api/customer/promo-codes/validate/route';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import { calculateEqualSplit } from '@/services/payments/logic';
import { calculateConfigurableOrderPricing } from '@/services/orders/pricing-rules';

const RESTAURANT_A = '11111111-1111-4111-8111-111111111111';
const PROMO_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';

describe('promo code API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requires OWNER or MANAGER with PRICING_MANAGE for admin routes', async () => {
    mocks.requireRestaurantAccess.mockRejectedValueOnce(new DomainError('Forbidden', 403));
    const res = await listAdminPromos();
    expect(res.status).toBe(403);
    expect(mocks.requireRestaurantAccess).toHaveBeenCalledWith(
      ['OWNER', 'MANAGER'],
      PERMISSIONS.PRICING_MANAGE
    );
  });

  it('creates, pauses, and isolates admin promo codes by tenant', async () => {
    const actor = { userId: 'u1', memberId: 'm1', restaurantId: RESTAURANT_A, role: 'MANAGER', permissions: [] };
    mocks.requireRestaurantAccess.mockResolvedValue(actor);
    mocks.createPromoCode.mockResolvedValueOnce({ id: PROMO_ID, code: 'WELCOME10', status: 'ACTIVE' });

    const createRes = await createAdminPromo(
      new Request('http://localhost/api/admin/promo-codes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'WELCOME10', discountRuleId: 'rule-1' }),
      })
    );
    expect(createRes.status).toBe(201);
    expect((await createRes.json()).promoCode.code).toBe('WELCOME10');

    mocks.getPromoCodeDetailForAdmin.mockRejectedValueOnce(new DomainError('Promo code not found.', 404));
    const crossTenantRes = await getAdminPromo(
      new Request(`http://localhost/api/admin/promo-codes/${PROMO_ID}`),
      { params: Promise.resolve({ promoId: PROMO_ID }) }
    );
    expect(crossTenantRes.status).toBe(404);

    mocks.updatePromoCode.mockResolvedValueOnce({ id: PROMO_ID, code: 'WELCOME10', status: 'PAUSED' });
    const patchRes = await patchAdminPromo(
      new Request(`http://localhost/api/admin/promo-codes/${PROMO_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'PAUSED' }),
      }),
      { params: Promise.resolve({ promoId: PROMO_ID }) }
    );
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).promoCode.status).toBe('PAUSED');
  });

  it('rejects customer validation without active dining session and returns non-leaking quote', async () => {
    mocks.getAuthenticatedUser.mockResolvedValueOnce(null);
    mocks.getValidatedDiningContext.mockResolvedValueOnce(null);
    const unauthRes = await validateCustomerPromo(
      new Request('http://localhost/api/customer/promo-codes/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'WELCOME10', items: [{ menuItemId: ITEM_ID, quantity: 1 }] }),
      })
    );
    expect(unauthRes.status).toBe(401);

    mocks.getAuthenticatedUser.mockResolvedValueOnce({ id: 'cust-1' });
    mocks.getValidatedDiningContext.mockResolvedValueOnce({
      restaurant: { id: RESTAURANT_A },
      session: { id: 'sess-1' },
      customerId: 'cust-1',
      guestSessionId: null,
    });
    mocks.validatePromoCodeForCustomer.mockResolvedValueOnce({
      httpStatus: 409,
      payload: {
        valid: false,
        status: 'EXHAUSTED',
        code: 'WELCOME10',
        message: 'This promo code has been fully redeemed.',
      },
    });
    const exhaustedRes = await validateCustomerPromo(
      new Request('http://localhost/api/customer/promo-codes/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'WELCOME10', items: [{ menuItemId: ITEM_ID, quantity: 1 }] }),
      })
    );
    expect(exhaustedRes.status).toBe(409);
    const body = await exhaustedRes.json();
    expect(body).toEqual({
      valid: false,
      status: 'EXHAUSTED',
      code: 'WELCOME10',
      message: 'This promo code has been fully redeemed.',
    });
    expect(body).not.toHaveProperty('usageCount');
    expect(body).not.toHaveProperty('globalUsageLimit');
  });

  it('allocates promo-derived discounts proportionally across equal split participants', () => {
    const pricing = calculateConfigurableOrderPricing({
      lines: [{ basePricePaise: 30000, customizations: [], quantity: 1, menuItemId: ITEM_ID }],
      taxConfig: { taxRatePercent: 0, serviceChargePercent: 0, pricesIncludeTax: false },
      promoSelection: {
        promoCodeId: PROMO_ID,
        code: 'SPLIT10',
        rule: {
          id: 'rule-split',
          label: 'Split 10%',
          enabled: true,
          type: 'PERCENTAGE',
          value: 10,
          priority: 1,
          requiresPromoCode: true,
        },
      },
    });
    const shares = calculateEqualSplit(pricing, ['A', 'B', 'C']);
    expect(shares.reduce((sum, s) => sum + s.discountPaise, 0)).toBe(3000);
    expect(shares.reduce((sum, s) => sum + s.amountDuePaise, 0)).toBe(pricing.totalAmountPaise);
  });
});
