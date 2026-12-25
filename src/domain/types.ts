export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

/** Allergen tags used in the dataset. Users may also list free-text allergens (e.g. "fish", "sesame"). */
export const KNOWN_ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;

export const CUISINES = [
  'South Indian',
  'North Indian',
  'Chinese',
  'Biryani',
  'Street Food',
  'Healthy',
  'Seafood',
  'Desserts',
] as const;

export const CATEGORIES = ['breakfast', 'snack', 'main', 'rice', 'dessert'] as const;
export type Category = (typeof CATEGORIES)[number];

export type VegType = 'veg' | 'egg' | 'nonveg';

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  /** True when the source data had no allergen list: such a dish is never called safe for an allergy. */
  allergens_unknown?: boolean;
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface User {
  id: string;
  email: string | null;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  default_budget: number | null;
  is_eval: boolean;
  created_at: string;
}

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Per-cart constraints stated by the user during a conversation. They can only tighten the profile. */
export interface OrderConstraints {
  max_total: number | null;
  extra_allergens: string[];
  diet: Diet | null;
}
