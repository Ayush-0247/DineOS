import { describe, expect, it } from 'vitest';
import {
  countActiveMenuFilters,
  countExtraMenuFilters,
  DEFAULT_MENU_FILTERS,
  filterMenuItems,
  getCategoryItemCounts,
  isPricePresetActive,
  MENU_PRICE_PRESETS,
  resolvePriceRange,
  scopeMenuItemsToRestaurant,
  type MenuFilterableItem,
} from '@/components/customer/menu-filters';

const REST_A = 'rest-a';
const REST_B = 'rest-b';

const SAMPLE_ITEMS: MenuFilterableItem[] = [
  {
    id: 'item-1',
    restaurantId: REST_A,
    categoryId: 'cat-starters',
    name: 'Paneer Tikka',
    description: 'Char-grilled cottage cheese with smoky spices',
    pricePaise: 24000, // ₹240
    dietaryType: 'VEG',
    isAvailable: true,
    isPopular: true,
    isRecommended: false,
  },
  {
    id: 'item-2',
    restaurantId: REST_A,
    categoryId: 'cat-starters',
    name: 'Crispy Corn',
    description: null,
    pricePaise: 18000, // ₹180
    dietaryType: 'VEGAN',
    isAvailable: true,
    isPopular: false,
    isRecommended: true,
  },
  {
    id: 'item-3',
    restaurantId: REST_A,
    categoryId: 'cat-mains',
    name: 'Butter Chicken',
    description: 'Creamy tomato gravy with tender tandoori chicken',
    pricePaise: 42000, // ₹420
    dietaryType: 'NON_VEG',
    isAvailable: false,
    isPopular: true,
    isRecommended: true,
  },
  {
    id: 'item-4',
    restaurantId: REST_A,
    categoryId: 'cat-mains',
    name: 'Egg Curry',
    description: 'Spiced onion-tomato masala with boiled eggs',
    pricePaise: 20000, // ₹200
    dietaryType: 'EGG',
    isAvailable: true,
    isPopular: false,
    isRecommended: false,
  },
  {
    id: 'item-5',
    restaurantId: REST_A,
    categoryId: 'cat-drinks',
    name: 'Masala Chai',
    description: 'Fresh ginger and cardamom tea',
    pricePaise: 6000, // ₹60
    dietaryType: 'VEG',
    isAvailable: true,
    isPopular: false,
    isRecommended: false,
  },
  {
    id: 'item-6',
    restaurantId: REST_A,
    categoryId: 'cat-mains',
    name: 'Archived Dish',
    description: 'Should never appear to customers',
    pricePaise: 15000,
    dietaryType: 'VEG',
    isAvailable: true,
    isPopular: true,
    isRecommended: true,
    isArchived: true,
  },
  {
    id: 'item-b1',
    restaurantId: REST_B,
    categoryId: 'cat-starters',
    name: 'Paneer Pakora',
    description: 'Belongs to a different restaurant',
    pricePaise: 19000,
    dietaryType: 'VEG',
    isAvailable: true,
    isPopular: true,
    isRecommended: true,
  },
];

const ids = (items: MenuFilterableItem[]) => items.map((i) => i.id);

describe('restaurant scoping and visibility', () => {
  it('excludes archived items and items from other restaurants', () => {
    const scoped = scopeMenuItemsToRestaurant(SAMPLE_ITEMS, REST_A);
    expect(ids(scoped)).toEqual(['item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
  });

  it('never leaks items from another restaurant through filterMenuItems', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, search: 'paneer' },
      { restaurantId: REST_A }
    );
    expect(ids(res)).toEqual(['item-1']);
  });

  it('returns empty when no items belong to the active restaurant', () => {
    const res = filterMenuItems(SAMPLE_ITEMS, DEFAULT_MENU_FILTERS, {
      restaurantId: 'rest-empty',
    });
    expect(res).toEqual([]);
  });

  it('scopes items to restaurant B independently', () => {
    const res = filterMenuItems(SAMPLE_ITEMS, DEFAULT_MENU_FILTERS, {
      restaurantId: REST_B,
    });
    expect(ids(res)).toEqual(['item-b1']);
  });
});

describe('search', () => {
  it('matches name case-insensitively with surrounding whitespace trimmed', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, search: '  pAnEeR  ' },
      { restaurantId: REST_A }
    );
    expect(ids(res)).toEqual(['item-1']);
  });

  it('matches description when available and safely handles null descriptions', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, search: 'cardamom' },
      { restaurantId: REST_A }
    );
    expect(ids(res)).toEqual(['item-5']);

    const cornByName = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, search: 'corn' },
      { restaurantId: REST_A }
    );
    expect(ids(cornByName)).toEqual(['item-2']);
  });
});

describe('individual filters', () => {
  it('filters by category', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, categoryId: 'cat-starters' },
      { restaurantId: REST_A }
    );
    expect(ids(res)).toEqual(['item-1', 'item-2']);
  });

  it('filters by every supported dietary attribute', () => {
    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, dietaryType: 'VEG' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-1', 'item-5']);

    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, dietaryType: 'VEGAN' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-2']);

    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, dietaryType: 'NON_VEG' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-3']);

    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, dietaryType: 'EGG' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-4']);
  });

  it('filters by availability while keeping all items visible by default', () => {
    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, availability: 'ALL' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-1', 'item-2', 'item-3', 'item-4', 'item-5']);

    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, availability: 'AVAILABLE' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-1', 'item-2', 'item-4', 'item-5']);

    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, availability: 'UNAVAILABLE' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-3']);
  });

  it('filters by popular and recommended tags', () => {
    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, tag: 'POPULAR' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-1', 'item-3']);

    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          { ...DEFAULT_MENU_FILTERS, tag: 'RECOMMENDED' },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-2', 'item-3']);
  });
});

describe('price range parsing and filtering', () => {
  it('supports inclusive min and max rupee bounds and presets', () => {
    const exact200 = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, minPriceRupees: '200', maxPriceRupees: '200' },
      { restaurantId: REST_A }
    );
    expect(ids(exact200)).toEqual(['item-4']);

    const under200Preset = MENU_PRICE_PRESETS[0];
    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          {
            ...DEFAULT_MENU_FILTERS,
            minPriceRupees: under200Preset.minRupees,
            maxPriceRupees: under200Preset.maxRupees,
          },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-2', 'item-5']);

    const midPreset = MENU_PRICE_PRESETS[1];
    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          {
            ...DEFAULT_MENU_FILTERS,
            minPriceRupees: midPreset.minRupees,
            maxPriceRupees: midPreset.maxRupees,
          },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-1', 'item-4']);

    const highPreset = MENU_PRICE_PRESETS[2];
    expect(
      ids(
        filterMenuItems(
          SAMPLE_ITEMS,
          {
            ...DEFAULT_MENU_FILTERS,
            minPriceRupees: highPreset.minRupees,
            maxPriceRupees: highPreset.maxRupees,
          },
          { restaurantId: REST_A }
        )
      )
    ).toEqual(['item-3']);
  });

  it('keeps price presets mutually exclusive across exact boundary values', () => {
    const base = SAMPLE_ITEMS[0];
    const boundaryItems: MenuFilterableItem[] = [
      { ...base, id: 'p-19999', pricePaise: 19999 }, // ₹199.99
      { ...base, id: 'p-20000', pricePaise: 20000 }, // ₹200.00
      { ...base, id: 'p-39999', pricePaise: 39999 }, // ₹399.99
      { ...base, id: 'p-40000', pricePaise: 40000 }, // ₹400.00
    ];

    const buckets = MENU_PRICE_PRESETS.map((preset) =>
      ids(
        filterMenuItems(
          boundaryItems,
          {
            ...DEFAULT_MENU_FILTERS,
            minPriceRupees: preset.minRupees,
            maxPriceRupees: preset.maxRupees,
          },
          { restaurantId: REST_A }
        )
      )
    );

    expect(buckets).toEqual([
      ['p-19999'],
      ['p-20000', 'p-39999'],
      ['p-40000'],
    ]);

    // Every boundary item appears in exactly one preset bucket.
    const flattened = buckets.flat();
    expect(new Set(flattened).size).toBe(flattened.length);
    expect(flattened).toHaveLength(boundaryItems.length);
  });

  it('supports decimal rupee bounds', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, minPriceRupees: '199.50', maxPriceRupees: '240.00' },
      { restaurantId: REST_A }
    );
    expect(ids(res)).toEqual(['item-1', 'item-4']);
  });

  it('rejects negative, non-numeric, and inverted ranges and returns empty results', () => {
    expect(resolvePriceRange('-10', '').error).toMatch(/non-negative/i);
    expect(resolvePriceRange('abc', '').error).toMatch(/non-negative/i);
    expect(resolvePriceRange('0', 'xyz').error).toMatch(/non-negative/i);
    expect(resolvePriceRange('300', '100').error).toMatch(/minimum price/i);

    expect(
      filterMenuItems(
        SAMPLE_ITEMS,
        { ...DEFAULT_MENU_FILTERS, minPriceRupees: '300', maxPriceRupees: '100' },
        { restaurantId: REST_A }
      )
    ).toEqual([]);

    expect(
      filterMenuItems(
        SAMPLE_ITEMS,
        { ...DEFAULT_MENU_FILTERS, minPriceRupees: '-50', maxPriceRupees: '' },
        { restaurantId: REST_A }
      )
    ).toEqual([]);
  });

  it('allows zero as a valid minimum price', () => {
    expect(resolvePriceRange('0', '')).toEqual({
      minPaise: 0,
      maxPaise: null,
      error: null,
    });
  });

  it('detects active price presets accurately', () => {
    const mid = MENU_PRICE_PRESETS[1];
    expect(
      isPricePresetActive({ minPriceRupees: '200', maxPriceRupees: '399.99' }, mid)
    ).toBe(true);
    expect(
      isPricePresetActive({ minPriceRupees: ' 200 ', maxPriceRupees: '399.99' }, mid)
    ).toBe(true);
    expect(
      isPricePresetActive({ minPriceRupees: '200', maxPriceRupees: '400' }, mid)
    ).toBe(false);
  });
});

describe('combined filters, clearing, and empty results', () => {
  it('combines search, category, dietary, availability, tag, and price predictably', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      {
        search: 'smoky',
        categoryId: 'cat-starters',
        dietaryType: 'VEG',
        availability: 'AVAILABLE',
        tag: 'POPULAR',
        minPriceRupees: '200',
        maxPriceRupees: '300',
      },
      { restaurantId: REST_A }
    );
    expect(ids(res)).toEqual(['item-1']);
  });

  it('returns empty when any single active filter contradicts the rest', () => {
    const res = filterMenuItems(
      SAMPLE_ITEMS,
      {
        search: 'chicken',
        categoryId: 'cat-mains',
        dietaryType: 'NON_VEG',
        availability: 'AVAILABLE', // Butter Chicken is unavailable
        tag: 'ALL',
        minPriceRupees: '',
        maxPriceRupees: '',
      },
      { restaurantId: REST_A }
    );
    expect(res).toEqual([]);
  });

  it('returns full scoped menu after resetting to DEFAULT_MENU_FILTERS', () => {
    const filtered = filterMenuItems(
      SAMPLE_ITEMS,
      { ...DEFAULT_MENU_FILTERS, search: 'nonexistent dish' },
      { restaurantId: REST_A }
    );
    expect(filtered).toEqual([]);

    const reset = filterMenuItems(SAMPLE_ITEMS, DEFAULT_MENU_FILTERS, {
      restaurantId: REST_A,
    });
    expect(ids(reset)).toEqual(['item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
  });
});

describe('counts and filter metadata helpers', () => {
  it('counts active filters and extra (mobile-collapsible) filters', () => {
    expect(countActiveMenuFilters(DEFAULT_MENU_FILTERS)).toBe(0);
    expect(countExtraMenuFilters(DEFAULT_MENU_FILTERS)).toBe(0);

    const active = {
      search: ' chai ',
      categoryId: 'cat-drinks',
      dietaryType: 'VEG' as const,
      availability: 'AVAILABLE' as const,
      tag: 'RECOMMENDED' as const,
      minPriceRupees: '50',
      maxPriceRupees: '150',
    };
    expect(countActiveMenuFilters(active)).toBe(6);
    expect(countExtraMenuFilters(active)).toBe(2);

    // Whitespace-only inputs do not count as active filters
    expect(
      countActiveMenuFilters({
        ...DEFAULT_MENU_FILTERS,
        search: '   ',
        minPriceRupees: '  ',
        maxPriceRupees: ' ',
      })
    ).toBe(0);
  });

  it('computes category item counts from scoped items', () => {
    const scoped = scopeMenuItemsToRestaurant(SAMPLE_ITEMS, REST_A);
    const counts = getCategoryItemCounts(scoped);
    expect(counts.get('cat-starters')).toBe(2);
    expect(counts.get('cat-mains')).toBe(2);
    expect(counts.get('cat-drinks')).toBe(1);
    expect(counts.get('cat-desserts')).toBeUndefined();
  });
});
