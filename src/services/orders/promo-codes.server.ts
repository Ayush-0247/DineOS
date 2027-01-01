import 'server-only';
import { z } from 'zod';
import type { ActiveMembershipContext } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapData, unwrapList, unwrapMaybe, unwrapVoid } from '@/lib/db';
import { DomainError } from '@/lib/errors';
import { PERMISSIONS, hasPermission } from '@/lib/permissions/rbac';
import { checkRateLimit, RATE_LIMIT_POLICIES } from '@/lib/security/rate-limit';
import { mapCustomization, mapMenuItem, mapRestaurant } from '@/lib/supabase/mappers';
import {
  promoCodeCreateSchema,
  promoCodeUpdateSchema,
  promoCodeValidateSchema,
} from '@/lib/validations/schemas';
import { getMenuAvailability } from '@/services/menu/availability';
import { buildOrderActorKey, validateCustomizationSelections } from '@/services/orders/logic';
import type { PricingLine } from '@/services/orders/pricing-rules';
import {
  evaluatePromoCodeEligibility,
  normalizePromoCode,
  type PromoEvaluationResult,
} from '@/services/orders/promo-codes';
import type {
  DbMenuItemCustomizationRow,
  DbMenuItemRow,
  DbPromoCodeRedemptionRow,
  DbPromoCodeRow,
  DbRestaurantRow,
  PromoCodeModel,
  PromoCodeRedemptionModel,
  TaxConfig,
} from '@/types/database';

function mapPromoCode(row: DbPromoCodeRow): PromoCodeModel {
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    code: row.code,
    discountRuleId: row.discount_rule_id,
    status: row.status,
    globalUsageLimit: row.global_usage_limit,
    perCustomerUsageLimit: row.per_customer_usage_limit,
    usageCount: Number(row.usage_count ?? 0),
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    minimumSubtotalPaise: row.minimum_subtotal_paise,
    requiresCustomer: Boolean(row.requires_customer),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPromoRedemption(row: DbPromoCodeRedemptionRow): PromoCodeRedemptionModel {
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    promoCodeId: row.promo_code_id,
    orderId: row.order_id,
    codeSnapshot: row.code_snapshot,
    discountRuleIdSnapshot: row.discount_rule_id_snapshot,
    customerId: row.customer_id,
    guestSessionId: row.guest_session_id,
    status: row.status,
    discountAmountPaise: Number(row.discount_amount_paise ?? 0),
    redemptionSnapshot: row.redemption_snapshot ?? {},
    createdAt: row.created_at,
    releasedAt: row.released_at,
    releaseReason: row.release_reason,
  };
}

function assertPricingManagePermission(actor: ActiveMembershipContext) {
  if (!hasPermission(actor.role, actor.permissions, PERMISSIONS.PRICING_MANAGE)) {
    throw new DomainError('You do not have permission to manage promo codes.', 403);
  }
}

async function getRestaurantTaxConfig(restaurantId: string): Promise<TaxConfig> {
  const db = requireSupabaseDb();
  const row = unwrapMaybe(
    await db
      .from('restaurants')
      .select('tax_config')
      .eq('id', restaurantId)
      .maybeSingle<Pick<DbRestaurantRow, 'tax_config'>>(),
    'getRestaurantTaxConfigForPromo'
  );
  if (!row) {
    throw new DomainError('Restaurant not found.', 404);
  }
  return row.tax_config;
}

export async function listPromoCodesForAdmin(actor: ActiveMembershipContext) {
  assertPricingManagePermission(actor);
  const db = requireSupabaseDb();
  const [promoRows, taxConfig] = await Promise.all([
    unwrapList(
      await db
        .from('promo_codes')
        .select('*')
        .eq('restaurant_id', actor.restaurantId)
        .order('created_at', { ascending: false })
        .returns<DbPromoCodeRow[]>(),
      'listPromoCodesForAdmin'
    ),
    getRestaurantTaxConfig(actor.restaurantId),
  ]);

  const rules = taxConfig.discountRules ?? [];
  const ruleMap = new Map(rules.map((r) => [r.id, r]));

  return {
    promoCodes: promoRows.map((row) => {
      const model = mapPromoCode(row);
      const linked = ruleMap.get(model.discountRuleId);
      return {
        ...model,
        discountRuleLabel: linked?.label ?? null,
        discountRuleType: linked?.type ?? null,
        discountRuleValue: linked?.value ?? null,
        discountRuleEnabled: linked?.enabled ?? false,
        discountRuleRequiresPromoCode: Boolean(linked?.requiresPromoCode),
      };
    }),
    discountRules: rules.map((r) => ({
      id: r.id,
      label: r.label,
      enabled: r.enabled,
      type: r.type,
      value: r.value,
      requiresPromoCode: Boolean(r.requiresPromoCode),
      minimumSubtotalPaise: r.minimumSubtotalPaise ?? null,
      startsAt: r.startsAt ?? null,
      endsAt: r.endsAt ?? null,
      requiresCustomer: Boolean(r.requiresCustomer),
    })),
  };
}

export async function getPromoCodeDetailForAdmin(actor: ActiveMembershipContext, promoId: string) {
  assertPricingManagePermission(actor);
  if (!z.string().uuid().safeParse(promoId).success) {
    throw new DomainError('Invalid promo code ID.', 400);
  }
  const db = requireSupabaseDb();

  const promoRow = unwrapMaybe(
    await db
      .from('promo_codes')
      .select('*')
      .eq('id', promoId)
      .eq('restaurant_id', actor.restaurantId)
      .maybeSingle<DbPromoCodeRow>(),
    'getPromoCodeDetail'
  );
  if (!promoRow) {
    throw new DomainError('Promo code not found.', 404);
  }

  const redemptionRows = unwrapList(
    await db
      .from('promo_code_redemptions')
      .select('*')
      .eq('restaurant_id', actor.restaurantId)
      .eq('promo_code_id', promoRow.id)
      .order('created_at', { ascending: false })
      .limit(100)
      .returns<DbPromoCodeRedemptionRow[]>(),
    'listPromoRedemptions'
  );

  return {
    promoCode: mapPromoCode(promoRow),
    redemptions: redemptionRows.map(mapPromoRedemption),
  };
}

export async function createPromoCode(
  actor: ActiveMembershipContext,
  rawInput: unknown,
  ipAddress?: string | null
) {
  assertPricingManagePermission(actor);
  const parsed = promoCodeCreateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(parsed.error.issues[0]?.message || 'Invalid promo code details.', 400);
  }
  const input = parsed.data;
  const taxConfig = await getRestaurantTaxConfig(actor.restaurantId);
  const linkedRule = (taxConfig.discountRules ?? []).find((r) => r.id === input.discountRuleId);
  if (!linkedRule) {
    throw new DomainError('Linked discount rule was not found for this restaurant.', 400);
  }

  const db = requireSupabaseDb();
  const existing = unwrapMaybe(
    await db
      .from('promo_codes')
      .select('id')
      .eq('restaurant_id', actor.restaurantId)
      .eq('code', input.code)
      .maybeSingle<{ id: string }>(),
    'checkDuplicatePromoCode'
  );
  if (existing) {
    throw new DomainError(`Promo code "${input.code}" already exists for this restaurant.`, 409);
  }

  const insertResult = await db
    .from('promo_codes')
    .insert({
      restaurant_id: actor.restaurantId,
      code: input.code,
      discount_rule_id: input.discountRuleId,
      status: input.status,
      global_usage_limit: input.globalUsageLimit ?? null,
      per_customer_usage_limit: input.perCustomerUsageLimit ?? null,
      starts_at: input.startsAt ?? null,
      ends_at: input.endsAt ?? null,
      minimum_subtotal_paise: input.minimumSubtotalPaise ?? null,
      requires_customer: input.requiresCustomer,
      created_by: actor.userId,
      updated_by: actor.userId,
    })
    .select('*')
    .single<DbPromoCodeRow>();

  if (insertResult.error?.code === '23505') {
    throw new DomainError(`Promo code "${input.code}" already exists for this restaurant.`, 409);
  }
  const created = unwrapData<DbPromoCodeRow>(insertResult, 'createPromoCode');

  unwrapVoid(
    await db.from('staff_audit_logs').insert({
      restaurant_id: actor.restaurantId,
      actor_user_id: actor.userId,
      actor_member_id: actor.memberId,
      action: 'PROMO_CODE_CREATED',
      entity_type: 'promo_code',
      entity_id: created.id,
      metadata: {
        promoCode: created.code,
        discountRuleId: created.discount_rule_id,
        status: created.status,
        globalUsageLimit: created.global_usage_limit,
        perCustomerUsageLimit: created.per_customer_usage_limit,
        minimumSubtotalPaise: created.minimum_subtotal_paise,
      },
      ip_address: ipAddress ?? null,
    }),
    'auditPromoCodeCreated'
  );

  return mapPromoCode(created);
}

export async function updatePromoCode(
  actor: ActiveMembershipContext,
  promoId: string,
  rawInput: unknown,
  ipAddress?: string | null
) {
  assertPricingManagePermission(actor);
  if (!z.string().uuid().safeParse(promoId).success) {
    throw new DomainError('Invalid promo code ID.', 400);
  }
  const parsed = promoCodeUpdateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(parsed.error.issues[0]?.message || 'Invalid promo code update.', 400);
  }
  const input = parsed.data;
  const db = requireSupabaseDb();

  const existing = unwrapMaybe(
    await db
      .from('promo_codes')
      .select('*')
      .eq('id', promoId)
      .eq('restaurant_id', actor.restaurantId)
      .maybeSingle<DbPromoCodeRow>(),
    'getPromoCodeForUpdate'
  );
  if (!existing) {
    throw new DomainError('Promo code not found.', 404);
  }

  if (input.discountRuleId !== undefined) {
    const taxConfig = await getRestaurantTaxConfig(actor.restaurantId);
    const linkedRule = (taxConfig.discountRules ?? []).find((r) => r.id === input.discountRuleId);
    if (!linkedRule) {
      throw new DomainError('Linked discount rule was not found for this restaurant.', 400);
    }
  }

  const nextStartsAt = input.startsAt !== undefined ? input.startsAt : existing.starts_at;
  const nextEndsAt = input.endsAt !== undefined ? input.endsAt : existing.ends_at;
  if (nextStartsAt && nextEndsAt && new Date(nextEndsAt) <= new Date(nextStartsAt)) {
    throw new DomainError('Promo end time must be after its start time.', 400);
  }

  if (
    input.globalUsageLimit !== undefined &&
    input.globalUsageLimit !== null &&
    input.globalUsageLimit < existing.usage_count
  ) {
    throw new DomainError(
      `Global usage limit cannot be lower than current redemptions (${existing.usage_count}).`,
      409
    );
  }

  const updated = unwrapData<DbPromoCodeRow>(
    await db
      .from('promo_codes')
      .update({
        discount_rule_id: input.discountRuleId ?? existing.discount_rule_id,
        status: input.status ?? existing.status,
        global_usage_limit:
          input.globalUsageLimit !== undefined ? input.globalUsageLimit : existing.global_usage_limit,
        per_customer_usage_limit:
          input.perCustomerUsageLimit !== undefined
            ? input.perCustomerUsageLimit
            : existing.per_customer_usage_limit,
        starts_at: nextStartsAt,
        ends_at: nextEndsAt,
        minimum_subtotal_paise:
          input.minimumSubtotalPaise !== undefined
            ? input.minimumSubtotalPaise
            : existing.minimum_subtotal_paise,
        requires_customer:
          input.requiresCustomer !== undefined ? input.requiresCustomer : existing.requires_customer,
        updated_by: actor.userId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.id)
      .eq('restaurant_id', actor.restaurantId)
      .select('*')
      .single<DbPromoCodeRow>(),
    'updatePromoCode'
  );

  const action =
    input.status && input.status !== existing.status
      ? input.status === 'PAUSED'
        ? 'PROMO_CODE_PAUSED'
        : input.status === 'EXPIRED'
        ? 'PROMO_CODE_EXPIRED'
        : 'PROMO_CODE_UPDATED'
      : 'PROMO_CODE_UPDATED';

  unwrapVoid(
    await db.from('staff_audit_logs').insert({
      restaurant_id: actor.restaurantId,
      actor_user_id: actor.userId,
      actor_member_id: actor.memberId,
      action,
      entity_type: 'promo_code',
      entity_id: updated.id,
      metadata: {
        promoCode: updated.code,
        discountRuleId: updated.discount_rule_id,
        previousStatus: existing.status,
        status: updated.status,
        globalUsageLimit: updated.global_usage_limit,
        perCustomerUsageLimit: updated.per_customer_usage_limit,
        minimumSubtotalPaise: updated.minimum_subtotal_paise,
      },
      ip_address: ipAddress ?? null,
    }),
    'auditPromoCodeUpdated'
  );

  return mapPromoCode(updated);
}

/**
 * Loads and evaluates a promo code against authoritative DB menu/pricing records
 * for the given restaurant and customer/guest actor.
 */
export async function evaluatePromoCodeForRestaurant(params: {
  restaurantId: string;
  tableSessionId: string;
  customerId: string | null;
  guestSessionId: string | null;
  rawCode: string;
  lines: PricingLine[];
  taxConfig: TaxConfig;
  now?: Date;
}): Promise<PromoEvaluationResult> {
  const normalizedCode = normalizePromoCode(params.rawCode);
  const db = requireSupabaseDb();

  const promoRow = unwrapMaybe(
    await db
      .from('promo_codes')
      .select('*')
      .eq('restaurant_id', params.restaurantId)
      .eq('code', normalizedCode)
      .maybeSingle<DbPromoCodeRow>(),
    'findPromoCodeForEvaluation'
  );

  let customerRedemptionCount = 0;
  if (promoRow && promoRow.per_customer_usage_limit !== null) {
    const actorKey = buildOrderActorKey(
      params.customerId,
      params.guestSessionId,
      params.tableSessionId
    );
    const { count, error } = await db
      .from('promo_code_redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', params.restaurantId)
      .eq('promo_code_id', promoRow.id)
      .eq('actor_key', actorKey)
      .eq('status', 'CONSUMED');
    if (error) {
      throw new DomainError('Could not verify promo code eligibility.', 500);
    }
    customerRedemptionCount = count ?? 0;
  }

  return evaluatePromoCodeEligibility({
    rawCode: params.rawCode,
    promo: promoRow ? mapPromoCode(promoRow) : null,
    customerRedemptionCount,
    lines: params.lines,
    taxConfig: params.taxConfig,
    customerId: params.customerId,
    now: params.now,
  });
}

/**
 * Customer-facing promo validation endpoint logic.
 * Strictly tenant-scoped to the validated dining session, rate-limited,
 * recomputes item prices from the database, and never exposes internal usage counts.
 */
export async function validatePromoCodeForCustomer(
  dining: {
    restaurantId: string;
    tableSessionId: string;
    customerId: string | null;
    guestSessionId: string | null;
  },
  rawInput: unknown,
  ipAddress?: string | null
) {
  const rl = await checkRateLimit(
    `promo-validate:${dining.tableSessionId}:${ipAddress || 'local'}`,
    RATE_LIMIT_POLICIES.promoValidate
  );
  if (!rl.allowed) {
    throw new DomainError(
      rl.unavailable
        ? 'Promo code service is temporarily unavailable. Please try again shortly.'
        : 'Too many promo code attempts. Please wait a moment and try again.',
      rl.unavailable ? 503 : 429
    );
  }

  const parsed = promoCodeValidateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(parsed.error.issues[0]?.message || 'Invalid promo code request.', 400);
  }

  const db = requireSupabaseDb();
  const itemIds = Array.from(new Set(parsed.data.items.map((item) => item.menuItemId)));

  const [restaurantRow, dbMenuRows, dbCustRows] = await Promise.all([
    unwrapMaybe(
      await db
        .from('restaurants')
        .select('*')
        .eq('id', dining.restaurantId)
        .maybeSingle<DbRestaurantRow>(),
      'promoValidateRestaurant'
    ),
    unwrapList(
      await db
        .from('menu_items')
        .select('*')
        .eq('restaurant_id', dining.restaurantId)
        .in('id', itemIds)
        .returns<DbMenuItemRow[]>(),
      'promoValidateMenuItems'
    ),
    unwrapList(
      await db
        .from('menu_item_customizations')
        .select('*')
        .eq('restaurant_id', dining.restaurantId)
        .in('menu_item_id', itemIds)
        .returns<DbMenuItemCustomizationRow[]>(),
      'promoValidateCustomizations'
    ),
  ]);

  if (!restaurantRow || !restaurantRow.is_active) {
    throw new DomainError('Your table session is no longer active.', 409);
  }

  const restaurant = mapRestaurant(restaurantRow);
  const menuMap = new Map(dbMenuRows.map((m) => [m.id, mapMenuItem(m)]));
  const custByItem = new Map<string, ReturnType<typeof mapCustomization>[]>();
  for (const c of dbCustRows) {
    const mapped = mapCustomization(c);
    const list = custByItem.get(mapped.menuItemId) ?? [];
    list.push(mapped);
    custByItem.set(mapped.menuItemId, list);
  }

  const lines: PricingLine[] = parsed.data.items.map((reqItem) => {
    const dish = menuMap.get(reqItem.menuItemId);
    if (!dish || dish.isArchived || !dish.isAvailable) {
      throw new DomainError('One or more items in your cart are unavailable.', 409);
    }
    const availability = getMenuAvailability({
      isArchived: dish.isArchived,
      isAvailable: dish.isAvailable,
      schedule: dish.availabilityWindows,
      timeZone: restaurant.timezone,
    });
    if (!availability.available) {
      throw new DomainError(`"${dish.name}" is outside its serving hours.`, 409);
    }
    const availableCusts = custByItem.get(dish.id) ?? [];
    const custResult = validateCustomizationSelections(
      availableCusts.map((c) => ({
        id: c.id,
        groupName: c.groupName,
        optionType: c.optionType,
        name: c.name,
        priceDeltaPaise: c.priceDeltaPaise,
        isRequired: c.isRequired,
        maxSelections: c.maxSelections,
        isAvailable: c.isAvailable,
      })),
      reqItem.customizationIds
    );
    if (!custResult.valid) {
      throw new DomainError(`${dish.name}: ${custResult.reason}`, 400);
    }
    return {
      basePricePaise: dish.pricePaise,
      customizations: custResult.snapshots.map((s) => ({ priceDeltaPaise: s.priceDeltaPaise })),
      quantity: reqItem.quantity,
      menuItemId: dish.id,
      categoryId: dish.categoryId,
    };
  });

  const evaluation = await evaluatePromoCodeForRestaurant({
    restaurantId: dining.restaurantId,
    tableSessionId: dining.tableSessionId,
    customerId: dining.customerId,
    guestSessionId: dining.guestSessionId,
    rawCode: parsed.data.code,
    lines,
    taxConfig: restaurant.taxConfig,
  });

  // Never expose internal usageCount, globalUsageLimit, perCustomerUsageLimit, or IDs.
  return {
    httpStatus: evaluation.httpStatus,
    payload: evaluation.valid && evaluation.pricing
      ? {
          valid: true,
          status: evaluation.status,
          code: evaluation.code,
          label: evaluation.rule?.label ?? evaluation.code,
          message: evaluation.message,
          discountAmountPaise: evaluation.pricing.discountAmountPaise,
          pricing: {
            subtotalPaise: evaluation.pricing.subtotalPaise,
            discountAmountPaise: evaluation.pricing.discountAmountPaise,
            taxAmountPaise: evaluation.pricing.taxAmountPaise,
            serviceChargePaise: evaluation.pricing.serviceChargePaise,
            totalAmountPaise: evaluation.pricing.totalAmountPaise,
          },
        }
      : {
          valid: false,
          status: evaluation.status,
          code: evaluation.code,
          message: evaluation.message,
        },
  };
}
