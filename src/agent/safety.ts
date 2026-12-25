/**
 * Code, not the model, decides whether a dish is safe for this order. These helpers
 *   - label dishes the user has seen as safe / not safe / unknown from the stored allergen data, and
 *   - find replies that call an unsafe (or unknown) dish safe, or suggest one, so the reply can be replaced.
 */
import { baseDishName } from '../domain/categories.js';

export interface DishVerdictView {
  dish_id: string;
  name: string;
  restaurant: string;
  price: number;
  /** safe: fits every rule; unsafe: breaks one; unknown: no allergen data, so it can't be called safe. */
  status: 'safe' | 'unsafe' | 'unknown';
  reasons: string[];
  /** shown = listed to the user in this chat; cart = in the cart. "All three" refers to shown dishes. */
  scope?: 'shown' | 'cart' | 'mention';
}

const key = (n: string) => baseDishName(n).toLowerCase();

/** One line the model can use verbatim, e.g. "NOT SAFE for this order: contains peanut". */
export function verdictLabel(v: DishVerdictView): string {
  if (v.status === 'safe') return 'SAFE under the current rules';
  if (v.status === 'unknown') return `ALLERGEN INFO UNKNOWN: never call it safe (${v.reasons.join('; ')})`;
  return `NOT SAFE for this order: ${v.reasons.join('; ')}`;
}

// "safe", "nut-free", "no nuts", "doesn't contain", "okay for him", "can have"... (after negations are removed).
const POSITIVE =
  /\b(safe|okay|ok|fine|suitable|good to go|good for (?:him|her|them|you|your)|[a-z]+[- ]free|free (?:of|from)|no (?:nuts?|peanuts?|tree ?nuts?|dairy|milk|gluten|wheat|eggs?|soy|shellfish|fish|sesame|meat|allergens?)|(?:does ?n'?t|do ?n'?t|does not|do not|won'?t) (?:contain|have|include)|without (?:any )?(?:nuts?|peanuts?|dairy|gluten|eggs?|soy)|can (?:have|eat)|allergy[- ]friendly)\b/i;
// "not safe", "isn't nut-free", "never okay" become UNSAFE before POSITIVE is tested.
const NEGATED =
  /\b(?:not|isn'?t|aren'?t|never|no longer|wasn'?t|nor)\s+(?:\w+\s+)?(?:safe|okay|ok|fine|suitable|[a-z]+[- ]free)\b|\b(?:none|neither|no (?:one|option|dish))(?: of (?:them|these|those|the \w+))?\s+(?:are|is)\s+(?:\w+\s+)?(?:safe|okay|ok|fine|suitable|[a-z]+[- ]free)\b|\bunsafe\b/gi;
const RISK_WORDS = '(?:peanuts?|nuts?|tree nuts?|dairy|milk|paneer|ghee|butter|cream|gluten|wheat|eggs?|soy|shellfish|prawns?|fish|sesame|meat|chicken|mutton|non[- ]?veg)';
const REFUSAL = new RegExp(
  `\\bUNSAFE\\b|\\bcan'?t\\b|\\bcannot\\b|\\bavoid\\b|\\bskip\\b|\\bwon'?t\\b|\\bnot (?:for|suitable|allowed|recommended|added)\\b|\\bremov|\\breplac|\\bswapp?ed\\b|\\bblocked\\b|\\bruled out\\b|\\bconflicts?\\b|\\b(?:contains?|has|have|with|made with|uses?)\\s+(?:\\w+\\s+){0,2}${RISK_WORDS}\\b`,
  'i',
);
const GROUP = /\b(all (?:three|two|four|five|of them|of these|of those|the (?:options|dishes)|options|dishes|these|those)|both(?: of them)?|each (?:of )?(?:them|these|those|one)|every (?:one|option|dish)|they(?:'re| are) all|all are|none of (?:them|these|those))\b/i;

export interface SafetyFinding {
  /** The dishes the reply talked about (or all shown dishes for "all three are..."). */
  referenced: DishVerdictView[];
  problems: string[];
}

/**
 * Returns the ways a reply misstates safety: an unsafe/unknown dish called safe (by name or as part
 * of "all three are nut-free"), or an unsafe dish suggested without saying it is unsafe.
 */
export function findSafetyProblems(reply: string, candidates: DishVerdictView[]): SafetyFinding {
  const problems: string[] = [];
  const referenced = new Map<string, DishVerdictView>();
  if (!candidates.length) return { referenced: [], problems };
  const lowerReply = reply.toLowerCase();
  // Several dishes can share a name across restaurants: prefer the one whose restaurant the reply names.
  const byName = new Map<string, DishVerdictView[]>();
  for (const c of candidates) byName.set(key(c.name), [...(byName.get(key(c.name)) ?? []), c]);
  const pick = (list: DishVerdictView[]): DishVerdictView => {
    const named = list.filter((c) => lowerReply.includes(c.restaurant.toLowerCase()));
    const pool = named.length ? named : list;
    return pool.find((c) => c.status !== 'safe') ?? pool[0]!; // ambiguous: assume the unsafe one
  };
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);

  for (const raw of reply.split(/(?<=[.!?;])\s+|\n+/)) {
    const sentence = raw.toLowerCase();
    const cleaned = sentence.replace(NEGATED, ' UNSAFE ');
    const positive = POSITIVE.test(cleaned);
    const here: DishVerdictView[] = [];
    let rest = sentence;
    for (const n of names) {
      if (rest.includes(n)) {
        here.push(pick(byName.get(n)!));
        rest = rest.split(n).join(' ');
      }
    }
    const group = GROUP.test(sentence) && !here.length;
    const shown = candidates.filter((c) => c.scope === 'shown' || c.scope === undefined);
    const subjects = group ? (shown.length ? shown : candidates) : here;
    for (const c of subjects) referenced.set(c.dish_id, c);
    for (const c of subjects) {
      if (c.status === 'safe') continue;
      if (positive) problems.push(`called ${c.name} safe, but it is ${c.status === 'unknown' ? 'unknown' : 'not safe'} (${c.reasons.join('; ')})`);
      else if (!group && c.status === 'unsafe' && !REFUSAL.test(cleaned)) problems.push(`suggested ${c.name}, which is not safe (${c.reasons.join('; ')})`);
    }
  }
  return { referenced: [...referenced.values()], problems: [...new Set(problems)] };
}

/** The code-built answer that replaces a reply which got safety wrong. */
export function safetyAnswer(dishes: DishVerdictView[], rulesText: string, allergens: string[]): string {
  const line = (v: DishVerdictView) =>
    `- **${v.name}** (${v.restaurant}, ₹${v.price}): ${v.status === 'safe' ? 'fits these rules' : v.status === 'unknown' ? `allergen information is missing, so I can't call it safe` : `not safe: ${v.reasons.map((r) => r.replace(`${v.name} `, '')).join('; ')}`}`;
  const ok = dishes.filter((d) => d.status === 'safe');
  const avoid = allergens.map((a) => a.replace('_', ' ')).join(' and ');
  return [
    `I checked these against the rules for this order (${rulesText}):`,
    ...dishes.map(line),
    ok.length
      ? `${ok.map((d) => `**${d.name}**`).join(', ')} ${ok.length > 1 ? 'are' : 'is'} fine. Want me to add ${ok.length > 1 ? 'one' : 'it'}?`
      : `None of these fit.${avoid ? ` Want me to look for dishes without ${avoid}?` : ' Want me to look for something else?'}`,
  ].join('\n');
}
