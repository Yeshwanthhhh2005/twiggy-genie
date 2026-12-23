import type { Category } from './types.js';

/** Base dish name: "Paneer Biryani (Combo)" -> "Paneer Biryani"; "Veg Thali (Coastal) (Large)" -> "Veg Thali (Coastal)". */
export function baseDishName(name: string): string {
  return name.replace(/\s*\((Regular|Large|Combo|Special|Half|Full)\)\s*$/i, '').trim();
}

const CATEGORY_BY_BASE: Record<string, Category> = {
  'Idli Sambar': 'breakfast',
  'Medu Vada': 'breakfast',
  'Rava Upma': 'breakfast',
  'Masala Dosa': 'breakfast',
  'Mysore Masala Dosa': 'breakfast',
  'Aloo Paratha': 'breakfast',
  'Bhel Puri': 'snack',
  'Pani Puri': 'snack',
  Dabeli: 'snack',
  'Vada Pav': 'snack',
  'Sprouts Chaat': 'snack',
  'Pav Bhaji': 'snack',
  'Chicken Kathi Roll': 'snack',
  'Veg Manchurian': 'snack',
  'Chilli Paneer': 'snack',
  'Gulab Jamun': 'dessert',
  Rasmalai: 'dessert',
  'Fruit Custard': 'dessert',
  'Chocolate Brownie': 'dessert',
  'Peanut Chikki': 'dessert',
  'Paneer Biryani': 'rice',
  'Egg Biryani': 'rice',
  'Veg Dum Biryani': 'rice',
  'Mutton Biryani': 'rice',
  'Hyderabadi Chicken Biryani': 'rice',
  'Egg Fried Rice': 'rice',
  'Schezwan Fried Rice': 'rice',
  'Veg Hakka Noodles': 'rice',
  'Jeera Rice': 'rice',
  'Lemon Rice': 'rice',
};

/** Dishes that make a light meal. */
const LIGHT = new Set(['Idli Sambar', 'Millet Khichdi', 'Quinoa Salad', 'Sprouts Chaat', 'Paneer Tikka Salad', 'Grilled Chicken Bowl', 'Fruit Custard', 'Lemon Rice', 'Jeera Rice', 'Rava Upma']);

export function dishCategory(name: string): Category {
  const base = baseDishName(name);
  if (CATEGORY_BY_BASE[base]) return CATEGORY_BY_BASE[base];
  const n = base.toLowerCase();
  if (/biryani|fried rice|pulao|noodle|rice/.test(n)) return 'rice';
  if (/jamun|halwa|kheer|brownie|cake|ice cream|kulfi|custard|ladoo|barfi|dessert/.test(n)) return 'dessert';
  if (/dosa|idli|upma|poha|paratha/.test(n)) return 'breakfast';
  if (/chaat|puri|roll|pav|samosa|pakora|tikki/.test(n)) return 'snack';
  return 'main';
}

export function isLightDish(name: string, spiceLevel: number): boolean {
  return LIGHT.has(baseDishName(name)) && spiceLevel <= 2;
}
