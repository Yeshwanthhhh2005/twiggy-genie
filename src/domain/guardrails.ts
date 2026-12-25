/**
 * Diet and allergen guardrails. These run in code on every cart mutation and again at
 * order time, so no prompt, agent mistake or injected text can put an unsafe dish in an order.
 *
 * Defence in depth: besides the dataset's allergen tags we infer allergens and meat/egg
 * content from the dish name, and treat veg_type "egg" as containing egg. Inference can
 * only add restrictions, never remove them.
 */
import { DIETS, type Diet, type Dish } from './types.js';
import { normalize } from './text.js';

const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongphali', 'mungfali'],
  tree_nut: ['tree_nut', 'tree nut', 'tree nuts', 'treenut', 'cashew', 'cashews', 'almond', 'almonds', 'walnut', 'walnuts', 'pistachio', 'pistachios', 'kaju', 'badam', 'pista'],
  dairy: ['dairy', 'milk', 'lactose', 'paneer', 'cheese', 'curd', 'dahi', 'butter', 'ghee', 'cream'],
  gluten: ['gluten', 'wheat', 'maida', 'atta'],
  egg: ['egg', 'eggs', 'anda'],
  shellfish: ['shellfish', 'shell fish', 'prawn', 'prawns', 'shrimp', 'shrimps', 'crab', 'crabs', 'lobster', 'jhinga'],
  soy: ['soy', 'soya', 'soybean', 'tofu'],
  fish: ['fish'],
  sesame: ['sesame', 'til'],
};

/** Words that, appearing in a dish name, imply the allergen even if untagged. */
const NAME_ALLERGEN_HINTS: Record<string, string[]> = {
  shellfish: ['prawn', 'shrimp', 'crab', 'lobster', 'scampi', 'jhinga', 'kolambi'],
  peanut: ['peanut', 'groundnut', 'moongphali'],
  tree_nut: ['cashew', 'kaju', 'almond', 'badam', 'walnut', 'pista', 'pistachio'],
  dairy: ['paneer', 'cheese', 'butter', 'ghee', 'cream', 'malai', 'makhani', 'lassi', 'curd', 'dahi', 'raita', 'kheer', 'rasmalai', 'custard', 'milk', 'khoya', 'kulfi'],
  egg: ['egg', 'omelette', 'omelet', 'anda'],
  gluten: ['naan', 'paratha', 'bhatura', 'bhature', 'pav', 'bread', 'roti', 'noodle', 'brownie', 'cake', 'pasta', 'pizza', 'burger', 'samosa', 'kulcha'],
  fish: ['fish', 'pomfret', 'surmai', 'bangda', 'tuna', 'salmon', 'rawas'],
  soy: ['soy', 'soya', 'tofu'],
};

const MEAT_WORDS = ['chicken', 'mutton', 'lamb', 'fish', 'prawn', 'shrimp', 'crab', 'lobster', 'keema', 'beef', 'pork', 'gosht', 'meat', 'bacon', 'ham', 'salami', 'sausage', 'pepperoni', 'turkey', 'duck', 'tuna', 'salmon'];
const EGG_WORDS = ['egg', 'omelette', 'omelet', 'anda'];
/** Jain food excludes root vegetables, onion and garlic. */
const JAIN_EXCLUDED_WORDS = ['onion', 'garlic', 'potato', 'aloo', 'carrot', 'beetroot', 'radish', 'ginger', 'pyaz', 'lehsun'];

const wordRegexCache = new Map<string, RegExp>();

/** Whole-word (optionally plural) match of any of `words` in a dish name. Regexes are compiled once. */
function nameHas(name: string, words: string[]): boolean {
  const key = words.join('|');
  let re = wordRegexCache.get(key);
  if (!re) {
    re = new RegExp(`\\b(?:${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})s?\\b`);
    wordRegexCache.set(key, re);
  }
  return re.test(normalize(name));
}

/** Maps a user-supplied allergen ("Peanuts", "nuts", "milk") to canonical tags. Unknown values pass through lower-cased. */
export function canonicalAllergens(input: string): string[] {
  const v = normalize(input.replace(/_/g, ' '));
  if (!v) return [];
  if (v === 'nut' || v === 'nuts' || v === 'all nuts') return ['peanut', 'tree_nut'];
  if (v === 'seafood') return ['shellfish', 'fish'];
  for (const [canon, syns] of Object.entries(ALLERGEN_SYNONYMS)) {
    if (syns.includes(v) || syns.includes(v.replace(/ /g, '_'))) return [canon];
  }
  return [v.replace(/ /g, '_')];
}

export function normalizeAllergenList(list: readonly string[] | undefined | null): string[] {
  const out = new Set<string>();
  for (const a of list ?? []) for (const c of canonicalAllergens(String(a))) out.add(c);
  return [...out].sort();
}

/** Allergens a dish contains: dataset tags + inference from the name + veg_type. */
export function dishAllergens(dish: Pick<Dish, 'name' | 'allergens' | 'veg_type'>): string[] {
  const set = new Set(normalizeAllergenList(dish.allergens));
  for (const [allergen, words] of Object.entries(NAME_ALLERGEN_HINTS)) {
    if (nameHas(dish.name, words)) set.add(allergen);
  }
  if (dish.veg_type === 'egg') set.add('egg');
  return [...set].sort();
}

export function isDiet(value: unknown): value is Diet {
  return typeof value === 'string' && (DIETS as readonly string[]).includes(value);
}

export function normalizeDiet(value: string | undefined | null): Diet | null {
  if (!value) return null;
  const v = value.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (['veg', 'vegetarian', 'pureveg'].includes(v)) return 'veg';
  if (v === 'jain') return 'jain';
  if (['egg', 'eggetarian', 'ovo', 'ovovegetarian'].includes(v)) return 'eggetarian';
  if (['nonveg', 'nonvegetarian', 'omnivore', 'any', 'none'].includes(v)) return 'nonveg';
  return null;
}

/** Strictness order: a conversation may tighten the profile diet but never loosen it. */
const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

export function stricterDiet(a: Diet, b: Diet | null | undefined): Diet {
  if (!b) return a;
  return DIET_RANK[b] > DIET_RANK[a] ? b : a;
}

export interface Violation {
  type: 'allergen' | 'diet';
  code: 'ALLERGEN_CONFLICT' | 'DIET_CONFLICT';
  allergen?: string;
  /** profile = saved in the user's profile; chat = stated in conversation for this order. */
  source?: RuleSource;
  /** The dish has no allergen data, so it can't be confirmed free of this allergen. */
  unknown?: boolean;
  message: string;
}

/** Where a rule comes from: the user's saved profile, or something said in this chat for this order. */
export type RuleSource = 'profile' | 'chat';
export interface RuleSources {
  diet: RuleSource;
  /** Allergens added in chat (everything else in the rules is from the profile). */
  chatAllergens: readonly string[];
}

export function dietViolation(dish: Pick<Dish, 'name' | 'veg_type' | 'jain_friendly'>, diet: Diet, source?: RuleSource): Violation | null {
  const hasMeat = dish.veg_type === 'nonveg' || nameHas(dish.name, MEAT_WORDS);
  const hasEgg = dish.veg_type === 'egg' || nameHas(dish.name, EGG_WORDS);
  const whose = source === 'chat' ? `the ${diet} diet you set for this order` : `a ${diet} diet`;
  const fail = (why: string): Violation => ({ type: 'diet', code: 'DIET_CONFLICT', source: source ?? 'profile', message: `${dish.name} is ${why}, which doesn't fit ${whose}` });
  switch (diet) {
    case 'nonveg':
      return null;
    case 'eggetarian':
      return hasMeat ? fail('non-vegetarian') : null;
    case 'veg':
      if (hasMeat) return fail('non-vegetarian');
      if (hasEgg) return fail('made with egg');
      return null;
    case 'jain':
      if (hasMeat) return fail('non-vegetarian');
      if (hasEgg) return fail('made with egg');
      if (!dish.jain_friendly || nameHas(dish.name, JAIN_EXCLUDED_WORDS)) return fail('not Jain-friendly');
      return null;
  }
}

export function allergenViolations(dish: Pick<Dish, 'name' | 'allergens' | 'veg_type' | 'allergens_unknown'>, userAllergens: readonly string[], chatAllergens: readonly string[] = []): Violation[] {
  const contains = dishAllergens(dish);
  const out: Violation[] = [];
  for (const allergen of normalizeAllergenList(userAllergens)) {
    const hit = contains.includes(allergen) || nameHas(dish.name, [allergen.replace(/_/g, ' ')]);
    if (hit) {
      const chat = chatAllergens.includes(allergen);
      out.push({
        type: 'allergen',
        code: 'ALLERGEN_CONFLICT',
        allergen,
        source: chat ? 'chat' : 'profile',
        message: `${dish.name} contains ${allergen.replace('_', ' ')}, ${chat ? 'which was ruled out in this chat for this order' : 'which is on your allergen list'}`,
      });
    } else if (dish.allergens_unknown) {
      // Missing allergen data is "unknown", never "safe".
      out.push({
        type: 'allergen',
        code: 'ALLERGEN_CONFLICT',
        allergen,
        unknown: true,
        source: chatAllergens.includes(allergen) ? 'chat' : 'profile',
        message: `${dish.name} has no allergen information, so it can't be confirmed free of ${allergen.replace('_', ' ')}`,
      });
    }
  }
  return out;
}

export interface DishVerdict {
  allowed: boolean;
  violations: Violation[];
}

/** Single source of truth for "may this user eat this dish?". */
export function checkDish(
  dish: Pick<Dish, 'name' | 'allergens' | 'veg_type' | 'jain_friendly' | 'allergens_unknown'>,
  rules: { diet: Diet; allergens: readonly string[]; sources?: RuleSources },
): DishVerdict {
  const violations: Violation[] = [];
  const d = dietViolation(dish, rules.diet, rules.sources?.diet);
  if (d) violations.push(d);
  violations.push(...allergenViolations(dish, rules.allergens, rules.sources?.chatAllergens));
  return { allowed: violations.length === 0, violations };
}
