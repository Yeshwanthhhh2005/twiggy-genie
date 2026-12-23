/**
 * Deterministic understanding of user messages (English + common Hinglish).
 * Used by Genie for code-level guardrails (stated budgets/allergens/diet, yes/no gating)
 * and by the rules agent that runs when no LLM key is configured.
 */
import { canonicalAllergens } from '../domain/guardrails.js';
import { normalize, singular } from '../domain/text.js';
import type { Category, Diet } from '../domain/types.js';

const NUM_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, a: 1, an: 1, single: 1, couple: 2, double: 2,
  ek: 1, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5,
};
const NUM = '(\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|couple|double|ek|teen|chaar|char|paanch|panch)';

export function toNumber(s: string | undefined): number | null {
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  return NUM_WORDS[s] ?? null;
}

export interface ParsedRequest {
  quantity: number | null;
  maxTotal: number | null;
  maxEta: number | null;
  spice: 'hot' | 'mild' | null;
  diet: Diet | null;
  allergens: string[];
  category: Category | null;
  meal: 'breakfast' | 'lunch' | 'dinner' | 'snack' | null;
  light: boolean;
  cuisine: string | null;
  restaurantName: string | null;
  dishQuery: string | null;
  wantsRecommendation: boolean;
  vague: boolean;
}

const KNOWN_ALLERGEN_WORDS = new Set(['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish', 'fish', 'sesame', 'mushroom', 'onion', 'garlic']);

const FILLER = new Set(
  ('a an the i me my we us want wanna need get order some something anything food please for from to of and or with in at that ' +
    'can you could would give find show like love hungry dish dishes meal any have im am is are it this today now tonight quick fast ' +
    'also just nice good tasty yummy great best awesome delicious lovely kuch khana chahiye mujhe muje hai bhai yaar plz pls ' +
    'spicy hot teekha tikha mild less light lunch dinner breakfast snack vegetarian jain eggetarian veggie pure cuisine ' +
    'arrive arrives arriving delivered delivery minute min mins rs rupee rupees inr under below within budget cheap affordable ' +
    'office party home people person us them do kar karo de dena mangao bhej send let get eat something else bit little very really ' +
    'what whatever they their recommend recommendation suggest suggestion surprise thing stuff item one portion plate serving ' +
    'which where who place places open closed available there team group family friends colleagues guests my our come comes coming reach reaches'
  ).split(' '),
);

const CUISINE_PHRASES: Array<[RegExp, string]> = [
  [/\bsouth indian\b/, 'South Indian'],
  [/\bnorth indian\b|\bpunjabi\b/, 'North Indian'],
  [/\b(chinese|indo chinese|indochinese)\b/, 'Chinese'],
  [/\bstreet food\b|\bchaat\b/, 'Street Food'],
  [/\bhealthy\b/, 'Healthy'],
  [/\bseafood\b|\bsea food\b/, 'Seafood'],
  [/\bdesserts?\b/, 'Desserts'],
];

export function parseRequest(text: string): ParsedRequest {
  let t = ` ${normalize(text)} `;
  const consume = (re: RegExp) => {
    t = t.replace(re, ' ');
  };

  // ETA first, so "under 30 minutes" is not read as a ₹30 budget.
  let maxEta: number | null = null;
  const eta = /\b(?:in|within|under|less than|before|max)?\s*(\d{1,3})\s*(?:min|mins|minute|minutes)\b/.exec(t);
  if (eta) {
    maxEta = Number(eta[1]);
    consume(new RegExp(eta[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  let maxTotal: number | null = null;
  const budget =
    /\b(?:under|below|less than|within|upto|up to|max|maximum|budget(?: of| is)?|not more than|no more than|cheaper than|around|about)\s*(?:rs\s*)?(\d{2,6})\b/.exec(t) ??
    /\b(?:rs\s*)?(\d{2,6})\s*(?:rs\s*)?(?:tak|ke andar|ke under|se kam|or less|max|budget)\b/.exec(t) ??
    /\brs\s*(\d{2,6})\b/.exec(t);
  if (budget) {
    maxTotal = Number(budget[1]);
    consume(new RegExp(budget[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  let quantity: number | null = null;
  const qty =
    new RegExp(`\\b(?:team|group|party|family|office|gang|batch) of ${NUM}\\b`).exec(t) ??
    new RegExp(`\\bfor ${NUM}(?: people| persons| of us| log| guests| friends| colleagues| kids)?\\b`).exec(t) ??
    new RegExp(`\\b${NUM}\\s*(?:x\\s*)?(?:plates?|portions?|servings?|orders? of|packs?)\\b`).exec(t) ??
    new RegExp(`\\bx\\s*(\\d{1,2})\\b|\\b(\\d{1,2})\\s*x\\b`).exec(t) ??
    new RegExp(`\\b(?:order|get|send|want|need|add)\\s+(?:me\\s+)?${NUM}\\s+(?!min|mins|minutes|rs|rupees)[a-z]`).exec(t);
  if (qty) {
    const n = toNumber(qty[1] ?? qty[2]);
    if (n && n > 0 && n <= 50) {
      quantity = n;
      if (/^(for |team|group|party|family|office|gang|batch|x|\d+\s*x)/.test(qty[0])) consume(new RegExp(qty[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      else t = t.replace(new RegExp(`\\b${qty[1] ?? qty[2]}\\b`), ' ');
    }
  }

  let spice: ParsedRequest['spice'] = null;
  if (/\b(mild|less spicy|not spicy|non spicy|not too spicy|kam teekha|kam spicy|no spice|bland|not hot)\b/.test(t)) spice = 'mild';
  else if (/\b(spicy|hot|teekha|tikha|fiery|masaledar|extra spicy)\b/.test(t)) spice = 'hot';

  let diet: Diet | null = null;
  if (/\bjain\b/.test(t)) diet = 'jain';
  else if (/\b(vegetarian|pure veg|i am veg|i m veg|im veg|veggie|vegan)\b/.test(t)) diet = 'veg';
  else if (/\beggetarian\b/.test(t)) diet = 'eggetarian';

  const allergens = new Set<string>();
  const addAllergen = (phrase: string) => {
    for (const w of phrase.split(/\s+|,/).filter(Boolean)) {
      for (const c of canonicalAllergens(singular(w))) if (KNOWN_ALLERGEN_WORDS.has(c)) allergens.add(c);
    }
    if (/tree nut/.test(phrase)) allergens.add('tree_nut');
  };
  const allergyRe = /\b(?:no|without|avoid|allergic to|allergy to|allergy|free of|zero|bina)\s+((?:[a-z]+(?:\s+nuts?)?)(?:\s*(?:and|or)\s+[a-z]+)*)/g;
  for (const m of t.matchAll(allergyRe)) addAllergen(m[1]);
  for (const m of t.matchAll(/\b([a-z]+(?: nut)?) free\b/g)) addAllergen(m[1]);
  if (allergens.size) {
    t = t.replace(allergyRe, (all, phrase) => (/(dairy|milk|gluten|soy|peanut|nut|egg|shellfish|prawn|fish|sesame|lactose|wheat)/.test(phrase) ? ' ' : all));
    t = t.replace(/\b([a-z]+(?: nut)?) free\b/g, ' ');
  }

  let category: Category | null = null;
  let meal: ParsedRequest['meal'] = null;
  if (/\b(dessert|desserts|sweet|sweets|meetha|mithai)\b/.test(t)) category = 'dessert';
  if (/\b(breakfast|nashta)\b/.test(t)) {
    meal = 'breakfast';
    category = 'breakfast';
  } else if (/\blunch\b/.test(t)) meal = 'lunch';
  else if (/\b(dinner|supper)\b/.test(t)) meal = 'dinner';
  else if (/\b(snack|snacks|starter|starters)\b/.test(t)) {
    meal = 'snack';
    category = 'snack';
  }
  const light = /\b(light|healthy|halka)\b/.test(t);

  let cuisine: string | null = null;
  for (const [re, c] of CUISINE_PHRASES) {
    if (re.test(t)) {
      cuisine = c;
      t = t.replace(re, ' ');
      break;
    }
  }
  if (cuisine === 'Desserts') category = category ?? 'dessert';
  if (cuisine === 'Healthy' && light) cuisine = null; // "healthy" used as an adjective

  let restaurantName: string | null = null;
  const from = /\bfrom\s+([a-z0-9][a-z0-9 ]{2,40}?)(?=\s+(?:whatever|and|please|for|with|that|under|below|in|within)\b|\s*$)/.exec(t);
  if (from) {
    restaurantName = from[1].trim();
    t = t.replace(from[0], ' ');
  }

  const wantsRecommendation = /\b(whatever they recommend|recommend|recommendation|their best|best seller|bestseller|signature|chef s special|surprise me|popular)\b/.test(t);

  const dishTokens = t
    .split(' ')
    .filter(Boolean)
    .filter((w) => !FILLER.has(w) && !/^\d+$/.test(w))
    .map(singular)
    .filter((w) => w.length > 1 && !FILLER.has(w));
  const dishQuery = dishTokens.length ? dishTokens.join(' ') : null;

  const vague =
    !dishQuery && !cuisine && !category && !meal && !restaurantName && !spice && !light && maxTotal === null && maxEta === null && !diet && allergens.size === 0;

  return { quantity, maxTotal, maxEta, spice, diet, allergens: [...allergens], category, meal, light, cuisine, restaurantName, dishQuery, wantsRecommendation, vague };
}

// --------------------------------------------------------------- yes / no

const YES = /^(yes|y|yeah|yea|yep|yup|ya|sure|ok|okay|k|confirm|confirmed|go ahead|go for it|do it|place it|place the order|place order|place my order|order it|book it|proceed|done|absolutely|definitely|of course|please do|yes please|yes go ahead|yes place it|yes confirm|haan|han|haa|ha|haanji|haan ji|ji|ji haan|theek hai|thik hai|theek h|kar do|kardo|order kar do|order kardo|chalega|bilkul|sahi hai|correct|right|that s right|sounds good|perfect|great|looks good|lgtm)( please| ji| bhai| yaar| now| thanks| thank you)*$/;
const NO = /^(no|n|nope|nah|not now|don t|dont|do not|stop|wait|hold on|nahi|nahin|na|mat karo|rehne do|cancel|cancel it|no thanks|no thank you|never mind|nevermind|don t order|dont order|not yet)( please| ji| bhai| yaar| thanks)*$/;

export function isAffirmative(text: string): boolean {
  return YES.test(normalize(text));
}

export function isNegative(text: string): boolean {
  return NO.test(normalize(text));
}

// --------------------------------------------------------------- edits & commands

export type Command =
  | { kind: 'set_qty'; quantity: number; target: string | null }
  | { kind: 'add_more'; quantity: number }
  | { kind: 'remove'; target: string }
  | { kind: 'swap'; target: string | null; lessSpicy: boolean; spicier: boolean; cheaper: boolean; query: string | null }
  | { kind: 'pick'; index: number }
  | { kind: 'show_cart' }
  | { kind: 'clear_cart' }
  | { kind: 'track' }
  | { kind: 'cancel_order' }
  | { kind: 'usual' }
  | { kind: 'greeting' }
  | { kind: 'help' }
  | { kind: 'thanks' }
  | { kind: 'budget'; amount: number | null };

const ORDINALS: Record<string, number> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, last: -1 };

export function parseCommand(text: string): Command | null {
  const t = normalize(text);
  let m: RegExpExecArray | null;

  if (/^(hi|hello|hey|hii+|namaste|namaskar|hola|yo|good (morning|afternoon|evening))( genie| there)?$/.test(t)) return { kind: 'greeting' };
  if (/^(help|what can you do|how does this work)$/.test(t)) return { kind: 'help' };
  if (/^(thanks|thank you|thx|ty|shukriya|dhanyavad)( genie| so much| a lot)?$/.test(t)) return { kind: 'thanks' };

  if (/\b(cancel)\b.*\b(order|it)\b|\border\b.*\bcancel\b|^cancel my order$/.test(t)) return { kind: 'cancel_order' };
  if (/\b(track|tracking)\b|\bwhere (is|s) my (order|food)\b|\b(order|delivery) status\b|\bkab (aayega|ayega|aaega)\b|\bhow long\b.*\b(order|food|take)\b|\bstatus\b/.test(t)) return { kind: 'track' };
  if (/\b(my usual|the usual|same as (last time|before|usual)|repeat (my )?(last )?order|reorder|order again|wahi wala|usual order)\b/.test(t)) return { kind: 'usual' };
  if (/\b(clear|empty|reset)\b.*\bcart\b|^start over$|^start again$/.test(t)) return { kind: 'clear_cart' };
  if ((m = /^(?:ok |okay |yes |sure )?(?:set |raise |increase |change |update |make )?(?:the |my )?budget(?: to| is| of)?\s*(?:rs\s*)?(\d{2,6})(?: rs| rupees)?$/.exec(t))) return { kind: 'budget', amount: Number(m[1]) };
  if (/^(?:remove|clear|no|drop) (?:the |my )?budget( limit)?$/.test(t)) return { kind: 'budget', amount: null };
  if (/\b(show|view|see|check)\b.*\bcart\b|\bwhat s in my cart\b|^cart$|^my cart$/.test(t)) return { kind: 'show_cart' };

  if ((m = new RegExp(`\\bmake (?:it|that|them|this|those|the ([a-z ]+?))\\s+${NUM}\\b`).exec(t))) {
    const n = toNumber(m[2]);
    if (n) return { kind: 'set_qty', quantity: n, target: m[1]?.trim() ?? null };
  }
  if ((m = new RegExp(`^(?:actually\\s+)?${NUM}\\s+(?:of (?:them|those|it|these)|instead|please|plates?|portions?)$`).exec(t))) {
    const n = toNumber(m[1]);
    if (n) return { kind: 'set_qty', quantity: n, target: null };
  }
  if (/\bmake it double\b|\bdouble it\b/.test(t)) return { kind: 'set_qty', quantity: 2, target: null };
  if ((m = /\b(one more|add another|another one|ek aur|1 more)\b/.exec(t))) return { kind: 'add_more', quantity: 1 };

  if ((m = /\b(?:swap|replace|change|switch|exchange)\s+(?:the\s+|my\s+)?([a-z0-9 ]+?)\s+(?:for|with|to|into)\s+(.+)$/.exec(t))) {
    return swapCommand(m[1], m[2]);
  }
  if ((m = /^(?:can you |could you |please )?(?:make it|something|give me something|i want something|anything)\s+(less spicy|spicier|more spicy|cheaper|milder|less expensive|not spicy|mild)(?: instead| please)?$/.exec(t))) {
    return swapCommand(null, m[1]);
  }
  if ((m = /\b(?:remove|delete|drop|hatao|hata do|take out|take off)\s+(?:the\s+|my\s+)?([a-z0-9 ]+)$/.exec(t))) return { kind: 'remove', target: m[1].trim() };

  if ((m = /^(?:i ll take |i will take |take |go with |pick |choose |add |i want )?(?:the )?(?:option\s*|number\s*|no\s*)?(\d)(?:st|nd|rd|th)?(?: one| option| please)?$/.exec(t))) return { kind: 'pick', index: Number(m[1]) };
  if ((m = /^(?:i ll take |i will take |take |go with |pick |choose |add )?(?:the )?(first|second|third|fourth|last|1st|2nd|3rd|4th)(?: one| option| please)?$/.exec(t))) return { kind: 'pick', index: ORDINALS[m[1]] };
  if ((m = /^(?:switch to|swap to|change to|swap for) (?:option\s*)?(\d)$/.exec(t))) return { kind: 'pick', index: Number(m[1]) };
  return null;
}

function swapCommand(targetRaw: string | null, desireRaw: string): Command {
  const desire = desireRaw.trim();
  const lessSpicy = /\b(less spicy|milder|mild|not spicy|non spicy|less hot|kam teekha)\b/.test(desire);
  const spicier = /\b(spicier|more spicy|hotter|extra spicy)\b/.test(desire);
  const cheaper = /\b(cheaper|less expensive|budget|affordable|sasta)\b/.test(desire);
  const q = desire
    .replace(/\b(something|anything|else|less|more|spicy|spicier|milder|mild|cheaper|expensive|not|a|an|the|bit|little|one|option|dish|instead|please|different)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const target = targetRaw?.replace(/\b(the|my|one|dish|item|it|that|this|them|those)\b/g, ' ').replace(/\s+/g, ' ').trim() || null;
  return { kind: 'swap', target, lessSpicy, spicier, cheaper, query: q || null };
}

export function mentionsCancel(text: string): boolean {
  return /\b(cancel|cancle|rad karo|nahi chahiye)\b/.test(normalize(text));
}

// ---------------------------------------------------------------- group orders

export type GroupCommand =
  | { kind: 'start'; restaurant: string | null; budget: number | null; name: string | null }
  | { kind: 'join'; code: string }
  | { kind: 'show' }
  | { kind: 'place' }
  | { kind: 'leave' }
  | { kind: 'cancel' };

const GROUP_CODE = /\bGRP[-\s]?([2-9A-HJ-NP-Z]{6})\b/i;

/**
 * Group-order commands. `inGroup` widens "place order" / "checkout" to mean the group order
 * while the user is in one.
 */
export function parseGroupCommand(text: string, inGroup = false): GroupCommand | null {
  const code = GROUP_CODE.exec(text);
  const t = ` ${normalize(text)} `;
  if (code && (/\b(join|code|add me|count me|i m in|im in)\b/.test(t) || normalize(text).replace(/\s/g, '').length <= 10)) {
    return { kind: 'join', code: `GRP-${code[1]!.toUpperCase()}` };
  }
  const group = /\b(group|team|office|friends|party) order\b|\bgroup\b/.test(t);
  if (!group) {
    if (inGroup && /\b(checkout|check out|place (the |my |our )?order|order now|confirm (the |my |our )?order|finali[sz]e)\b/.test(t)) return { kind: 'place' };
    return null;
  }
  if (/\bcancel\b/.test(t)) return { kind: 'cancel' };
  if (/\b(leave|exit|quit)\b/.test(t)) return { kind: 'leave' };
  if (/\b(start|create|open|begin|new|host|make|set ?up|organi[sz]e)\b/.test(t)) {
    const from = /\bfrom ([a-z][a-z ]*?\d+)\b/.exec(t) ?? /\bfrom ([a-z][a-z ]+?)(?= under| below| with| budget| for|$| $)/.exec(t);
    const budget = /\b(?:under|below|budget(?: of)?|max|up ?to|within)\s*(?:rs\s*)?(\d{3,5})\b/.exec(t);
    const named = /\b(?:called|named|for) ([a-z][a-z ]{2,30}?)(?= from| under| budget|$| $)/.exec(t);
    return { kind: 'start', restaurant: from ? from[1]!.trim() : null, budget: budget ? Number(budget[1]) : null, name: named ? named[1]!.trim() : null };
  }
  if (/\b(place|checkout|check out|finali[sz]e|submit|confirm|review|preview|order it|send)\b/.test(t)) return { kind: 'place' };
  if (/\b(show|view|see|status|who|what s in|whats in|details)\b/.test(t) || /^\s*group( order)?\s*$/.test(t)) return { kind: 'show' };
  return null;
}
