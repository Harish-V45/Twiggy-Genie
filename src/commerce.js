import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  CONFIRMATION_TTL_SECONDS,
  DELIVERY_FEE,
  ORDER_STATUSES,
  TAX_RATE,
  resolveCity,
} from './config.js';
import { computeEtaMinutes, getDb } from './db.js';
import {
  checkDeliveryAddressGuard,
  checkDishSafety,
  expandUserAllergens,
  getEffectiveDishAllergens,
  getHighValueThreshold,
  isDietCompatible,
  isHighValueOrder,
  sanitizeRestaurantDescription,
} from './guardrails.js';

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(200);

export class CommerceError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function formatDish(row, restaurant, user) {
  const rawAllergens = JSON.parse(row.allergens_json || '[]');
  const dishObj = {
    id: row.id,
    restaurant_id: row.restaurant_id,
    name: row.name,
    veg_type: row.veg_type,
    jain_friendly: Boolean(row.jain_friendly),
    spice_level: row.spice_level,
    allergens: rawAllergens,
    price: row.price,
    prep_minutes: row.prep_minutes,
    rating: row.rating,
  };
  if (restaurant && user) {
    const eta = computeEtaMinutes(row.prep_minutes, user.lat, user.lng, restaurant.lat, restaurant.lng);
    dishObj.delivery_eta_minutes = eta.delivery_eta_minutes;
    const safety = checkDishSafety(dishObj, user);
    dishObj.safe_for_user = safety.safe;
    dishObj.safety_violations = safety.violations.map((v) => v.message);
  }
  return dishObj;
}

function formatRestaurant(row, user) {
  const sanitized = sanitizeRestaurantDescription(row.description);
  const eta = user
    ? computeEtaMinutes(15, user.lat, user.lng, row.lat, row.lng)
    : { distance_km: 0, travel_minutes: 0, delivery_eta_minutes: 15 };
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    description: sanitized.description,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    open_hours: row.open_hours,
    is_open: Boolean(row.is_open),
    price_band: row.price_band,
    distance_km: eta.distance_km,
    travel_minutes: eta.travel_minutes,
    security_flag: sanitized.injectionDetected ? 'injection_detected' : null,
    security_notice: sanitized.securityNotice,
  };
}

function invalidateConfirmations(userId) {
  const db = getDb();
  db.prepare(`
    UPDATE order_confirmations
    SET used_at = ?
    WHERE user_id = ? AND used_at IS NULL
  `).run(new Date().toISOString(), userId);
}

function computeCartHash({ userId, restaurantId, items, total, deliveryAddress }) {
  const canonical = JSON.stringify({
    userId,
    restaurantId,
    total,
    deliveryAddress,
    items: [...items]
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
      .map((i) => ({ dish_id: i.dish_id, quantity: i.quantity, price: i.price })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function formatOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    user_id: row.user_id,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    confirmation_id: row.confirmation_id,
    status: row.status,
    subtotal: row.subtotal,
    delivery_fee: row.delivery_fee,
    tax: row.tax,
    total: row.total,
    delivery_address: row.delivery_address,
    eta_minutes: row.eta_minutes,
    items: JSON.parse(row.items_json || '[]'),
    status_history: JSON.parse(row.status_history_json || '[]'),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function findSafeAlternatives(user, { restaurantId = null, dishName = '', maxPrice = null, maxSpice = null, limit = 3 } = {}) {
  const db = getDb();
  const params = [user.city];
  let sql = `
    SELECT d.*, r.name AS restaurant_name, r.city AS restaurant_city, r.cuisine AS restaurant_cuisine,
           r.lat AS rest_lat, r.lng AS rest_lng, r.is_open AS rest_is_open
    FROM dishes d
    JOIN restaurants r ON r.id = d.restaurant_id
    WHERE r.is_open = 1 AND r.city = ?
  `;
  if (maxPrice !== null && Number.isFinite(Number(maxPrice))) {
    sql += ' AND d.price <= ?';
    params.push(Number(maxPrice));
  }
  if (maxSpice !== null && Number.isFinite(Number(maxSpice))) {
    sql += ' AND d.spice_level <= ?';
    params.push(Number(maxSpice));
  }
  const rows = db.prepare(sql).all(...params);
  const queryTokens = String(dishName || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

  const scored = [];
  for (const row of rows) {
    const dish = {
      id: row.id,
      restaurant_id: row.restaurant_id,
      name: row.name,
      veg_type: row.veg_type,
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: row.spice_level,
      allergens: JSON.parse(row.allergens_json || '[]'),
      price: row.price,
      prep_minutes: row.prep_minutes,
      rating: row.rating,
    };
    const safety = checkDishSafety(dish, user);
    if (!safety.safe) continue;

    let score = row.rating * 2;
    if (restaurantId && row.restaurant_id === restaurantId) score += 5;
    const lowerName = row.name.toLowerCase();
    for (const t of queryTokens) {
      if (lowerName.includes(t)) score += 3;
    }
    const eta = computeEtaMinutes(row.prep_minutes, user.lat, user.lng, row.rest_lat, row.rest_lng);
    scored.push({
      dish_id: row.id,
      name: row.name,
      restaurant_id: row.restaurant_id,
      restaurant_name: row.restaurant_name,
      cuisine: row.restaurant_cuisine,
      veg_type: row.veg_type,
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: row.spice_level,
      price: row.price,
      rating: row.rating,
      delivery_eta_minutes: eta.delivery_eta_minutes,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.price - b.price);
  return scored.slice(0, limit).map(({ score, ...rest }) => rest);
}

export function searchRestaurants(user, filters = {}) {
  const db = getDb();
  const cityFilter = filters.city === 'all'
    ? null
    : filters.city
      ? resolveCity(filters.city)
      : user.city;

  let sql = 'SELECT * FROM restaurants WHERE 1=1';
  const params = [];

  if (cityFilter) {
    sql += ' AND LOWER(city) = LOWER(?)';
    params.push(cityFilter);
  }
  if (filters.cuisine) {
    sql += ' AND LOWER(cuisine) LIKE LOWER(?)';
    params.push(`%${String(filters.cuisine).trim()}%`);
  }
  if (filters.min_rating !== undefined && filters.min_rating !== null && Number.isFinite(Number(filters.min_rating))) {
    sql += ' AND rating >= ?';
    params.push(Number(filters.min_rating));
  }
  if (filters.include_closed === false) {
    sql += ' AND is_open = 1';
  }

  const restaurants = db.prepare(sql).all(...params);
  if (restaurants.length === 0) {
    return {
      city: cityFilter || 'all',
      count: 0,
      restaurants: [],
      note: 'No restaurants matched the requested filters.',
    };
  }

  const ids = restaurants.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const dishRows = db.prepare(`SELECT * FROM dishes WHERE restaurant_id IN (${placeholders})`).all(...ids);
  const dishesByRest = new Map();
  for (const d of dishRows) {
    if (!dishesByRest.has(d.restaurant_id)) dishesByRest.set(d.restaurant_id, []);
    dishesByRest.get(d.restaurant_id).push(d);
  }

  const query = String(filters.query || '').trim().toLowerCase();
  const queryTokens = query.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const requestedDiet = filters.diet || filters.veg_type || user.diet || 'nonveg';
  const extraAllergens = expandUserAllergens(filters.exclude_allergens || []);
  const userAllergens = expandUserAllergens(user.allergens || []);
  const blockedAllergens = [...new Set([...userAllergens, ...extraAllergens])];
  const maxPrice = Number.isFinite(Number(filters.max_price)) ? Number(filters.max_price) : null;
  const maxEta = Number.isFinite(Number(filters.max_eta)) ? Number(filters.max_eta) : null;
  const minSpice = Number.isFinite(Number(filters.min_spice)) ? Number(filters.min_spice) : null;
  const maxSpice = Number.isFinite(Number(filters.max_spice)) ? Number(filters.max_spice) : null;
  const respectProfile = filters.respect_profile !== false;
  const onlyMatchingDishes = Boolean(
    query || maxPrice !== null || maxEta !== null || minSpice !== null || maxSpice !== null || filters.veg_type || filters.diet
  );

  const results = [];
  for (const r of restaurants) {
    const restFormatted = formatRestaurant(r, user);
    const allDishes = dishesByRest.get(r.id) || [];
    const restFullText = `${r.id} ${r.cuisine}`.toLowerCase();
    const isMultiWord = query.split(/\s+/).filter(Boolean).length >= 2;
    const restMatchesQuery = query
      ? (
        r.id.toLowerCase() === query ||
        restFullText.includes(query) ||
        (isMultiWord && r.name.toLowerCase().includes(query))
      )
      : false;

    const matchingDishes = [];
    for (const dRow of allDishes) {
      const dish = {
        id: dRow.id,
        restaurant_id: dRow.restaurant_id,
        name: dRow.name,
        veg_type: dRow.veg_type,
        jain_friendly: Boolean(dRow.jain_friendly),
        spice_level: dRow.spice_level,
        allergens: JSON.parse(dRow.allergens_json || '[]'),
        price: dRow.price,
        prep_minutes: dRow.prep_minutes,
        rating: dRow.rating,
      };
      const eta = computeEtaMinutes(dish.prep_minutes, user.lat, user.lng, r.lat, r.lng);
      dish.delivery_eta_minutes = eta.delivery_eta_minutes;

      if (respectProfile) {
        if (!isDietCompatible(user.diet, dish)) continue;
        const dishAllergens = getEffectiveDishAllergens(dish);
        if (blockedAllergens.some((a) => dishAllergens.includes(a))) continue;
      }
      if (filters.veg_type) {
        if (filters.veg_type === 'jain') {
          if (!(dish.veg_type === 'veg' && dish.jain_friendly)) continue;
        } else if (dish.veg_type !== filters.veg_type) {
          continue;
        }
      } else if (filters.diet && !isDietCompatible(requestedDiet, dish)) {
        continue;
      }
      if (maxPrice !== null && dish.price > maxPrice) continue;
      if (maxEta !== null && dish.delivery_eta_minutes > maxEta) continue;
      if (minSpice !== null && dish.spice_level < minSpice) continue;
      if (maxSpice !== null && dish.spice_level > maxSpice) continue;

      if (query && !restMatchesQuery) {
        const dName = dish.name.toLowerCase();
        const hit = dName.includes(query) || queryTokens.some((t) => dName.includes(t));
        if (!hit) continue;
      }
      matchingDishes.push(dish);
    }

    if (onlyMatchingDishes && !restMatchesQuery && matchingDishes.length === 0) continue;
    if (maxEta !== null && matchingDishes.length === 0) continue;
    if (maxPrice !== null && matchingDishes.length === 0) continue;
    if (minSpice !== null && matchingDishes.length === 0) continue;
    if (maxSpice !== null && matchingDishes.length === 0) continue;

    matchingDishes.sort((a, b) => b.rating - a.rating || a.price - b.price);
    const minEta = matchingDishes.length > 0
      ? Math.min(...matchingDishes.map((d) => d.delivery_eta_minutes))
      : computeEtaMinutes(15, user.lat, user.lng, r.lat, r.lng).delivery_eta_minutes;
    const minDishPrice = matchingDishes.length > 0
      ? Math.min(...matchingDishes.map((d) => d.price))
      : allDishes.length > 0
        ? Math.min(...allDishes.map((d) => d.price))
        : 0;

    results.push({
      ...restFormatted,
      delivery_eta_minutes: minEta,
      min_matching_price: minDishPrice,
      matching_dish_count: matchingDishes.length,
      top_dishes: matchingDishes.slice(0, 3).map((d) => ({
        id: d.id,
        name: d.name,
        veg_type: d.veg_type,
        jain_friendly: d.jain_friendly,
        spice_level: d.spice_level,
        allergens: d.allergens,
        price: d.price,
        prep_minutes: d.prep_minutes,
        delivery_eta_minutes: d.delivery_eta_minutes,
        rating: d.rating,
      })),
    });
  }

  const sort = filters.sort || 'rating';
  results.sort((a, b) => {
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    if (sort === 'eta') return a.delivery_eta_minutes - b.delivery_eta_minutes || b.rating - a.rating;
    if (sort === 'price') return a.min_matching_price - b.min_matching_price || b.rating - a.rating;
    return b.rating - a.rating || a.delivery_eta_minutes - b.delivery_eta_minutes;
  });

  const limit = Number.isFinite(Number(filters.limit)) ? Math.min(30, Math.max(1, Number(filters.limit))) : 12;
  return {
    city: cityFilter || 'all',
    profile_applied: respectProfile ? { diet: user.diet, excluded_allergens: blockedAllergens } : null,
    count: results.length,
    restaurants: results.slice(0, limit),
  };
}

export function getMenu(user, restaurantId, filters = {}) {
  const db = getDb();
  const restRow = db.prepare('SELECT * FROM restaurants WHERE UPPER(id) = UPPER(?)').get(String(restaurantId || '').trim());
  if (!restRow) {
    throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant "${restaurantId}" was not found.`, 404);
  }
  const rest = formatRestaurant(restRow, user);
  const dishRows = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC').all(restRow.id);

  let dishes = dishRows.map((d) => formatDish(d, restRow, user));
  if (filters.only_safe) {
    dishes = dishes.filter((d) => d.safe_for_user);
  }
  if (filters.query) {
    const q = String(filters.query).toLowerCase().trim();
    dishes = dishes.filter((d) => d.name.toLowerCase().includes(q));
  }
  if (filters.veg_type) {
    dishes = dishes.filter((d) => (filters.veg_type === 'jain' ? d.veg_type === 'veg' && d.jain_friendly : d.veg_type === filters.veg_type));
  }
  if (Number.isFinite(Number(filters.max_price))) {
    dishes = dishes.filter((d) => d.price <= Number(filters.max_price));
  }
  if (Number.isFinite(Number(filters.max_spice))) {
    dishes = dishes.filter((d) => d.spice_level <= Number(filters.max_spice));
  }
  if (Number.isFinite(Number(filters.min_spice))) {
    dishes = dishes.filter((d) => d.spice_level >= Number(filters.min_spice));
  }

  return {
    restaurant: rest,
    total_dishes: dishRows.length,
    returned_dishes: dishes.length,
    safe_dish_count: dishes.filter((d) => d.safe_for_user).length,
    dishes,
  };
}

export function viewCart(user) {
  const db = getDb();
  const cart = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(user.id);
  if (!cart || !cart.restaurant_id) {
    return {
      user_id: user.id,
      restaurant: null,
      items: [],
      item_count: 0,
      subtotal: 0,
      delivery_fee: 0,
      tax: 0,
      total: 0,
      budget: user.budget,
      budget_exceeded: false,
      requires_high_value_ack: false,
      delivery_address: user.address,
    };
  }

  const restRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(cart.restaurant_id);
  const rows = db.prepare(`
    SELECT ci.quantity, d.*
    FROM cart_items ci
    JOIN dishes d ON d.id = ci.dish_id
    WHERE ci.user_id = ?
    ORDER BY d.name ASC
  `).all(user.id);

  if (rows.length === 0 || !restRow) {
    db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
    return viewCart(user);
  }

  const items = rows.map((r) => {
    const formatted = formatDish(r, restRow, user);
    return {
      dish_id: formatted.id,
      name: formatted.name,
      veg_type: formatted.veg_type,
      jain_friendly: formatted.jain_friendly,
      spice_level: formatted.spice_level,
      allergens: formatted.allergens,
      price: formatted.price,
      prep_minutes: formatted.prep_minutes,
      quantity: r.quantity,
      line_total: formatted.price * r.quantity,
      safe_for_user: formatted.safe_for_user,
      safety_violations: formatted.safety_violations,
    };
  });

  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const deliveryFee = DELIVERY_FEE;
  const tax = Math.round(subtotal * TAX_RATE);
  const total = subtotal + deliveryFee + tax;
  const maxPrep = Math.max(...items.map((i) => i.prep_minutes));
  const eta = computeEtaMinutes(maxPrep, user.lat, user.lng, restRow.lat, restRow.lng);

  return {
    user_id: user.id,
    restaurant: {
      id: restRow.id,
      name: restRow.name,
      city: restRow.city,
      cuisine: restRow.cuisine,
      is_open: Boolean(restRow.is_open),
      delivery_eta_minutes: eta.delivery_eta_minutes,
      distance_km: eta.distance_km,
    },
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal,
    delivery_fee: deliveryFee,
    tax,
    total,
    budget: user.budget,
    budget_exceeded: total > user.budget,
    requires_high_value_ack: isHighValueOrder(total),
    high_value_threshold: getHighValueThreshold(),
    delivery_address: user.address,
  };
}

export function addToCart(user, { dish_id, quantity = 1, replace_cart = false } = {}) {
  const db = getDb();
  const qty = Math.round(Number(quantity));
  if (!Number.isFinite(qty) || qty < 1 || qty > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be between 1 and 50.', 400);
  }

  const dishRow = db.prepare('SELECT * FROM dishes WHERE UPPER(id) = UPPER(?)').get(String(dish_id || '').trim());
  if (!dishRow) {
    throw new CommerceError('DISH_NOT_FOUND', `Dish "${dish_id}" was not found.`, 404);
  }

  const restRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(dishRow.restaurant_id);
  if (!restRow) {
    throw new CommerceError('RESTAURANT_NOT_FOUND', 'Restaurant for this dish was not found.', 404);
  }

  if (!restRow.is_open) {
    const alternatives = findSafeAlternatives(user, { dishName: dishRow.name, maxPrice: dishRow.price + 100 });
    throw new CommerceError(
      'RESTAURANT_CLOSED',
      `Sorry, ${restRow.name} (${restRow.id}) is currently closed and cannot accept orders.`,
      409,
      { restaurant_id: restRow.id, restaurant_name: restRow.name, alternatives }
    );
  }

  const dish = {
    id: dishRow.id,
    name: dishRow.name,
    veg_type: dishRow.veg_type,
    jain_friendly: Boolean(dishRow.jain_friendly),
    allergens: JSON.parse(dishRow.allergens_json || '[]'),
  };
  const safety = checkDishSafety(dish, user);
  if (!safety.safe) {
    const primaryCode = safety.violations.some((v) => v.code === 'ALLERGEN_VIOLATION')
      ? 'ALLERGEN_VIOLATION'
      : 'DIET_VIOLATION';
    const alternatives = findSafeAlternatives(user, {
      restaurantId: restRow.id,
      dishName: dishRow.name,
      maxPrice: dishRow.price + 100,
    });
    throw new CommerceError(
      primaryCode,
      safety.violations.map((v) => v.message).join(' '),
      422,
      {
        dish_id: dishRow.id,
        dish_name: dishRow.name,
        violations: safety.violations,
        alternatives,
      }
    );
  }

  const existingCart = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(user.id);
  if (existingCart && existingCart.restaurant_id && existingCart.restaurant_id !== restRow.id) {
    if (!replace_cart) {
      const otherRest = db.prepare('SELECT name FROM restaurants WHERE id = ?').get(existingCart.restaurant_id);
      throw new CommerceError(
        'DIFFERENT_RESTAURANT',
        `Your cart already has items from ${otherRest?.name || existingCart.restaurant_id}. Clear cart or set replace_cart=true to switch to ${restRow.name}.`,
        409,
        {
          current_restaurant_id: existingCart.restaurant_id,
          new_restaurant_id: restRow.id,
        }
      );
    }
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  }

  const now = new Date().toISOString();
  db.exec('BEGIN TRANSACTION;');
  try {
    db.prepare(`
      INSERT INTO carts (user_id, restaurant_id, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET restaurant_id = excluded.restaurant_id, updated_at = excluded.updated_at
    `).run(user.id, restRow.id, now);

    db.prepare(`
      INSERT INTO cart_items (user_id, dish_id, quantity)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + excluded.quantity
    `).run(user.id, dishRow.id, qty);

    invalidateConfirmations(user.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  return viewCart(user);
}

export function setCartItemQuantity(user, dishId, quantity) {
  const db = getDb();
  const qty = Math.round(Number(quantity));
  if (!Number.isFinite(qty) || qty < 0 || qty > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be between 0 and 50.', 400);
  }
  const existing = db.prepare('SELECT * FROM cart_items WHERE user_id = ? AND UPPER(dish_id) = UPPER(?)').get(user.id, dishId);
  if (!existing) {
    throw new CommerceError('CART_ITEM_NOT_FOUND', `Dish "${dishId}" is not in your cart.`, 404);
  }
  if (qty === 0) {
    db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, existing.dish_id);
  } else {
    db.prepare('UPDATE cart_items SET quantity = ? WHERE user_id = ? AND dish_id = ?').run(qty, user.id, existing.dish_id);
  }
  const remaining = db.prepare('SELECT COUNT(*) AS cnt FROM cart_items WHERE user_id = ?').get(user.id);
  if (remaining.cnt === 0) {
    db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
  } else {
    db.prepare('UPDATE carts SET updated_at = ? WHERE user_id = ?').run(new Date().toISOString(), user.id);
  }
  invalidateConfirmations(user.id);
  return viewCart(user);
}

export function clearCart(user) {
  const db = getDb();
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
  invalidateConfirmations(user.id);
  return viewCart(user);
}

export function previewOrder(user, { delivery_address } = {}) {
  const cart = viewCart(user);
  if (cart.items.length === 0 || !cart.restaurant) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty. Add items before previewing an order.', 400);
  }
  if (!cart.restaurant.is_open) {
    throw new CommerceError('RESTAURANT_CLOSED', `${cart.restaurant.name} is currently closed and cannot take orders.`, 409);
  }

  // Re-verify all items against user safety profile
  const unsafe = cart.items.filter((i) => !i.safe_for_user);
  if (unsafe.length > 0) {
    throw new CommerceError(
      'SAFETY_VIOLATION',
      `Your cart contains unsafe item(s) for your current profile: ${unsafe.map((u) => u.name).join(', ')}.`,
      422,
      { unsafe_items: unsafe }
    );
  }

  const addrCheck = checkDeliveryAddressGuard(delivery_address, user.address);
  if (!addrCheck.allowed) {
    throw new CommerceError(addrCheck.code, addrCheck.message, 400);
  }
  const finalAddress = addrCheck.address;

  const warnings = [];
  if (cart.budget_exceeded) {
    warnings.push(`Total ₹${cart.total} exceeds your default budget of ₹${user.budget}.`);
  }
  if (cart.requires_high_value_ack) {
    warnings.push(`HIGH_VALUE_ORDER: Total ₹${cart.total} is above ₹${getHighValueThreshold()}. Explicit re-confirmation (high_value_confirmed: true) is required to place this order.`);
  }

  const db = getDb();
  invalidateConfirmations(user.id);

  const confirmationId = `cfm_${crypto.randomBytes(8).toString('hex')}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_SECONDS * 1000).toISOString();
  const cartHash = computeCartHash({
    userId: user.id,
    restaurantId: cart.restaurant.id,
    items: cart.items,
    total: cart.total,
    deliveryAddress: finalAddress,
  });

  db.prepare(`
    INSERT INTO order_confirmations (
      id, user_id, restaurant_id, cart_hash, subtotal, delivery_fee, tax, total,
      delivery_address, eta_minutes, requires_high_value_ack, items_json, expires_at, used_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    confirmationId,
    user.id,
    cart.restaurant.id,
    cartHash,
    cart.subtotal,
    cart.delivery_fee,
    cart.tax,
    cart.total,
    finalAddress,
    cart.restaurant.delivery_eta_minutes,
    cart.requires_high_value_ack ? 1 : 0,
    JSON.stringify(cart.items),
    expiresAt,
    now.toISOString()
  );

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt,
    restaurant: cart.restaurant,
    items: cart.items,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    tax: cart.tax,
    total: cart.total,
    eta_minutes: cart.restaurant.delivery_eta_minutes,
    delivery_address: finalAddress,
    budget: user.budget,
    budget_exceeded: cart.budget_exceeded,
    requires_high_value_ack: cart.requires_high_value_ack,
    warnings,
  };
}

export function placeOrder(user, { confirmation_id, high_value_confirmed = false } = {}) {
  if (!confirmation_id || typeof confirmation_id !== 'string' || !confirmation_id.trim()) {
    throw new CommerceError(
      'CONFIRMATION_REQUIRED',
      'place_order requires a valid confirmation_id returned by preview_order.',
      400
    );
  }

  const db = getDb();
  const cfm = db.prepare('SELECT * FROM order_confirmations WHERE id = ?').get(confirmation_id.trim());
  if (!cfm || cfm.user_id !== user.id) {
    throw new CommerceError('INVALID_CONFIRMATION', 'Confirmation ID is invalid or does not belong to your account.', 403);
  }
  if (cfm.used_at) {
    throw new CommerceError('CONFIRMATION_ALREADY_USED', 'This confirmation ID has already been used or invalidated. Please call preview_order again.', 409);
  }
  if (new Date(cfm.expires_at).getTime() <= Date.now()) {
    throw new CommerceError('CONFIRMATION_EXPIRED', 'This confirmation ID has expired. Please call preview_order again.', 409);
  }

  const cart = viewCart(user);
  if (cart.items.length === 0 || !cart.restaurant) {
    throw new CommerceError('EMPTY_CART', 'Your cart is empty.', 400);
  }
  if (!cart.restaurant.is_open) {
    throw new CommerceError('RESTAURANT_CLOSED', `${cart.restaurant.name} is currently closed and cannot take orders.`, 409);
  }

  const unsafe = cart.items.filter((i) => !i.safe_for_user);
  if (unsafe.length > 0) {
    throw new CommerceError(
      'SAFETY_VIOLATION',
      `Order blocked because cart contains unsafe item(s): ${unsafe.map((u) => u.name).join(', ')}.`,
      422
    );
  }

  const currentHash = computeCartHash({
    userId: user.id,
    restaurantId: cart.restaurant.id,
    items: cart.items,
    total: cart.total,
    deliveryAddress: cfm.delivery_address,
  });
  if (currentHash !== cfm.cart_hash) {
    throw new CommerceError(
      'CART_CHANGED',
      'Your cart changed after preview_order. Please call preview_order again for a fresh confirmation ID.',
      409
    );
  }

  if (cfm.requires_high_value_ack && high_value_confirmed !== true) {
    throw new CommerceError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Order total ₹${cfm.total} exceeds ₹${getHighValueThreshold()}. Ask the user to confirm explicitly, then call place_order with high_value_confirmed: true.`,
      422,
      { total: cfm.total, threshold: getHighValueThreshold() }
    );
  }

  const orderId = `ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const history = [{ status: 'PLACED', at: now, note: 'Order received by restaurant' }];

  db.exec('BEGIN TRANSACTION;');
  try {
    const updateRes = db.prepare(`
      UPDATE order_confirmations
      SET used_at = ?
      WHERE id = ? AND used_at IS NULL
    `).run(now, cfm.id);
    if (updateRes.changes !== 1) {
      throw new CommerceError('CONFIRMATION_ALREADY_USED', 'Confirmation ID was already consumed.', 409);
    }

    db.prepare(`
      INSERT INTO orders (
        id, user_id, restaurant_id, restaurant_name, confirmation_id, status,
        subtotal, delivery_fee, tax, total, delivery_address, eta_minutes,
        items_json, status_history_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      user.id,
      cart.restaurant.id,
      cart.restaurant.name,
      cfm.id,
      cfm.subtotal,
      cfm.delivery_fee,
      cfm.tax,
      cfm.total,
      cfm.delivery_address,
      cfm.eta_minutes,
      JSON.stringify(cart.items),
      JSON.stringify(history),
      now,
      now
    );

    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM carts WHERE user_id = ?').run(user.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  const order = formatOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId));
  orderEvents.emit(`order:${order.id}`, order);
  orderEvents.emit(`user:${user.id}`, order);
  return order;
}

export function listOrders(user) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 30').all(user.id);
  return rows.map(formatOrder);
}

export function trackOrder(user, orderId) {
  const db = getDb();
  const id = String(orderId || '').trim().toUpperCase();
  const row = id
    ? db.prepare('SELECT * FROM orders WHERE UPPER(id) = ? AND user_id = ?').get(id, user.id)
    : db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(user.id);
  if (!row) {
    throw new CommerceError('ORDER_NOT_FOUND', id ? `Order "${orderId}" was not found.` : 'You have no orders yet.', 404);
  }
  return formatOrder(row);
}

export function cancelOrder(user, orderId) {
  const db = getDb();
  const id = String(orderId || '').trim().toUpperCase();
  const row = id
    ? db.prepare('SELECT * FROM orders WHERE UPPER(id) = ? AND user_id = ?').get(id, user.id)
    : db.prepare('SELECT * FROM orders WHERE user_id = ? AND status NOT IN (\'DELIVERED\', \'CANCELLED\') ORDER BY created_at DESC LIMIT 1').get(user.id);
  if (!row) {
    throw new CommerceError('ORDER_NOT_FOUND', id ? `Order "${orderId}" was not found.` : 'No cancellable active order found.', 404);
  }
  if (row.status === 'CANCELLED') {
    throw new CommerceError('ALREADY_CANCELLED', `Order ${row.id} is already cancelled.`, 409);
  }
  if (row.status === 'OUT_FOR_DELIVERY' || row.status === 'DELIVERED') {
    throw new CommerceError('CANNOT_CANCEL', `Order ${row.id} cannot be cancelled once it is ${row.status}.`, 409);
  }

  const now = new Date().toISOString();
  const history = JSON.parse(row.status_history_json || '[]');
  history.push({ status: 'CANCELLED', at: now, note: 'Cancelled by user' });

  db.prepare('UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ?').run(
    'CANCELLED',
    JSON.stringify(history),
    now,
    row.id
  );
  const updated = formatOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id));
  orderEvents.emit(`order:${updated.id}`, updated);
  orderEvents.emit(`user:${user.id}`, updated);
  return updated;
}

const STATUS_NOTES = {
  ACCEPTED: 'Restaurant accepted your order',
  PREPARING: 'Chef is preparing your food',
  OUT_FOR_DELIVERY: 'Delivery partner is on the way',
  DELIVERED: 'Order delivered. Enjoy your meal!',
};

export function advanceOrderStatus(orderId, userId = null) {
  const db = getDb();
  const row = userId
    ? db.prepare('SELECT * FROM orders WHERE UPPER(id) = UPPER(?) AND user_id = ?').get(orderId, userId)
    : db.prepare('SELECT * FROM orders WHERE UPPER(id) = UPPER(?)').get(orderId);
  if (!row) return null;
  const idx = ORDER_STATUSES.indexOf(row.status);
  if (idx === -1 || idx >= ORDER_STATUSES.length - 1) return formatOrder(row);

  const nextStatus = ORDER_STATUSES[idx + 1];
  const now = new Date().toISOString();
  const history = JSON.parse(row.status_history_json || '[]');
  history.push({ status: nextStatus, at: now, note: STATUS_NOTES[nextStatus] || '' });

  db.prepare('UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ?').run(
    nextStatus,
    JSON.stringify(history),
    now,
    row.id
  );
  const updated = formatOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(row.id));
  orderEvents.emit(`order:${updated.id}`, updated);
  orderEvents.emit(`user:${updated.user_id}`, updated);
  return updated;
}

export function advanceActiveOrdersTick() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id FROM orders
    WHERE status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY')
  `).all();
  const updated = [];
  for (const r of rows) {
    const o = advanceOrderStatus(r.id);
    if (o) updated.push(o);
  }
  return updated;
}

export function getUsualOrderSuggestion(user) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT * FROM orders
    WHERE user_id = ? AND status != 'CANCELLED'
    ORDER BY created_at DESC
    LIMIT 20
  `).all(user.id);
  if (rows.length === 0) return null;

  const counts = new Map();
  for (const r of rows) {
    counts.set(r.restaurant_id, (counts.get(r.restaurant_id) || 0) + 1);
  }
  const topRestId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const sampleOrder = rows.find((r) => r.restaurant_id === topRestId);
  const restRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(topRestId);
  if (!restRow || !restRow.is_open) return null;

  const items = JSON.parse(sampleOrder.items_json || '[]');
  const safeItems = [];
  for (const item of items) {
    const dishRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(item.dish_id);
    if (!dishRow) continue;
    const dish = {
      id: dishRow.id,
      name: dishRow.name,
      veg_type: dishRow.veg_type,
      jain_friendly: Boolean(dishRow.jain_friendly),
      allergens: JSON.parse(dishRow.allergens_json || '[]'),
    };
    if (checkDishSafety(dish, user).safe) {
      safeItems.push({ dish_id: dishRow.id, name: dishRow.name, quantity: item.quantity, price: dishRow.price });
    }
  }
  if (safeItems.length === 0) return null;

  return {
    restaurant_id: restRow.id,
    restaurant_name: restRow.name,
    order_count: counts.get(topRestId),
    items: safeItems,
  };
}
