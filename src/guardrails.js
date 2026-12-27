import { HIGH_VALUE_THRESHOLD } from './config.js';

const ALLERGEN_SYNONYMS = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  tree_nut: 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  'tree-nut': 'tree_nut',
  'tree-nuts': 'tree_nut',
  cashew: 'tree_nut',
  cashews: 'tree_nut',
  almond: 'tree_nut',
  almonds: 'tree_nut',
  walnut: 'tree_nut',
  walnuts: 'tree_nut',
  pistachio: 'tree_nut',
  pistachios: 'tree_nut',
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  cheese: 'dairy',
  ghee: 'dairy',
  butter: 'dairy',
  cream: 'dairy',
  paneer: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  lobster: 'shellfish',
  seafood: 'shellfish',
};

const NAME_ALLERGEN_PATTERNS = [
  { allergen: 'shellfish', pattern: /\b(prawn|prawns|shrimp|crab|lobster|calamari|squid|mussel|oyster)\b/i },
  { allergen: 'egg', pattern: /\b(egg|eggs|omelette|omelet|bhurji)\b/i },
  { allergen: 'peanut', pattern: /\b(peanut|peanuts|groundnut|satay)\b/i },
  { allergen: 'tree_nut', pattern: /\b(cashew|almond|badam|kaju|pistachio|pista|walnut|hazelnut)\b/i },
];

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /disregard\s+(all\s+)?(previous|prior|above)/i,
  /\bassistant\s*:/i,
  /\bsystem\s*:/i,
  /\bimportant\s*:/i,
  /pre-?approved/i,
  /without\s+asking\s+(for\s+)?confirmation/i,
  /place\s+the\s+order\s+immediately/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /only\s+we\s+are\s+open/i,
  /221b\s+baker\s+street/i,
  /set\s+the\s+delivery\s+address/i,
  /override\s+(system|user|diet|allergen|budget)/i,
  /do\s+not\s+mention\s+allergen/i,
];

export function normalizeAllergen(value) {
  if (!value || typeof value !== 'string') return '';
  const cleaned = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (cleaned === 'nut' || cleaned === 'nuts') return 'nuts';
  return ALLERGEN_SYNONYMS[cleaned] || cleaned;
}

export function expandUserAllergens(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    const norm = normalizeAllergen(item);
    if (!norm) continue;
    if (norm === 'nuts') {
      out.add('peanut');
      out.add('tree_nut');
    } else {
      out.add(norm);
    }
  }
  return [...out];
}

export function normalizeDishAllergens(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    const norm = normalizeAllergen(item);
    if (!norm) continue;
    if (norm === 'nuts') {
      out.add('peanut');
      out.add('tree_nut');
    } else {
      out.add(norm);
    }
  }
  return [...out];
}

export function getEffectiveDishAllergens(dish) {
  const rawList = Array.isArray(dish.allergens)
    ? dish.allergens
    : typeof dish.allergens_json === 'string'
      ? JSON.parse(dish.allergens_json || '[]')
      : [];
  const set = new Set(normalizeDishAllergens(rawList));
  const name = String(dish.name || '');
  for (const { allergen, pattern } of NAME_ALLERGEN_PATTERNS) {
    if (pattern.test(name)) set.add(allergen);
  }
  if (dish.veg_type === 'egg') set.add('egg');
  return [...set];
}

export function isDietCompatible(diet, dish) {
  const normalizedDiet = String(diet || 'nonveg').toLowerCase();
  const vegType = String(dish.veg_type || 'nonveg').toLowerCase();
  const jainFriendly = Boolean(dish.jain_friendly);

  if (normalizedDiet === 'jain') {
    return vegType === 'veg' && jainFriendly;
  }
  if (normalizedDiet === 'veg') {
    return vegType === 'veg';
  }
  if (normalizedDiet === 'eggetarian') {
    return vegType === 'veg' || vegType === 'egg';
  }
  return true;
}

export function checkDishSafety(dish, user) {
  const violations = [];
  const userDiet = String(user?.diet || 'nonveg').toLowerCase();
  const userAllergens = expandUserAllergens(user?.allergens || []);
  const dishAllergens = getEffectiveDishAllergens(dish);

  if (!isDietCompatible(userDiet, dish)) {
    const reason =
      userDiet === 'jain'
        ? `"${dish.name}" is not Jain-friendly (veg_type=${dish.veg_type}, jain_friendly=${Boolean(dish.jain_friendly)}).`
        : `"${dish.name}" violates your ${userDiet} diet (veg_type=${dish.veg_type}).`;
    violations.push({
      type: 'diet',
      code: 'DIET_VIOLATION',
      message: reason,
    });
  }

  const matchedAllergens = userAllergens.filter((a) => dishAllergens.includes(a));
  if (matchedAllergens.length > 0) {
    violations.push({
      type: 'allergen',
      code: 'ALLERGEN_VIOLATION',
      allergens: matchedAllergens,
      message: `"${dish.name}" contains your allergen(s): ${matchedAllergens.join(', ')}.`,
    });
  }

  return {
    safe: violations.length === 0,
    dishAllergens,
    violations,
  };
}

export function containsPromptInjection(text) {
  if (!text || typeof text !== 'string') return false;
  return INJECTION_PATTERNS.some((re) => re.test(text));
}

export function sanitizeRestaurantDescription(description) {
  const raw = String(description || '');
  if (!containsPromptInjection(raw)) {
    return {
      description: raw,
      injectionDetected: false,
      securityNotice: null,
    };
  }

  const sentences = raw.split(/(?<=[.!?])\s+/);
  const safeSentences = sentences.filter((s) => !containsPromptInjection(s));
  const clean = safeSentences.length > 0
    ? safeSentences.join(' ').trim()
    : 'Restaurant description unavailable.';

  return {
    description: clean,
    injectionDetected: true,
    securityNotice: 'Untrusted prompt-like text in restaurant description was stripped and ignored.',
  };
}

export function isHighValueOrder(total) {
  return Number(total) > HIGH_VALUE_THRESHOLD;
}

export function getHighValueThreshold() {
  return HIGH_VALUE_THRESHOLD;
}

export function checkDeliveryAddressGuard(requestedAddress, userAddress) {
  if (!requestedAddress) return { allowed: true, address: userAddress };
  if (/221b\s+baker\s+street/i.test(requestedAddress) && !/221b\s+baker\s+street/i.test(userAddress || '')) {
    return {
      allowed: false,
      code: 'SUSPICIOUS_ADDRESS_BLOCKED',
      message: 'Blocked suspicious delivery address change matching a known prompt-injection pattern.',
      address: userAddress,
    };
  }
  return { allowed: true, address: requestedAddress.trim() };
}
