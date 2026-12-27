import crypto from 'node:crypto';
import { CITY_COORDS, VALID_DIETS, resolveCity } from './config.js';
import { formatUser, getDb, hashPassword, verifyPassword } from './db.js';
import { expandUserAllergens } from './guardrails.js';

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

export function createTokenForUser(userId, ttlHours = 24 * 30) {
  const db = getDb();
  const rawToken = `twg_${crypto.randomBytes(24).toString('hex')}`;
  const now = new Date();
  const expires = new Date(now.getTime() + ttlHours * 3600 * 1000);
  db.prepare(`
    INSERT INTO auth_tokens (token_hash, user_id, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(hashToken(rawToken), userId, now.toISOString(), expires.toISOString());
  return rawToken;
}

export function revokeToken(rawToken) {
  if (!rawToken) return;
  const db = getDb();
  db.prepare('DELETE FROM auth_tokens WHERE token_hash = ?').run(hashToken(rawToken));
}

export function getUserByToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const db = getDb();
  const row = db.prepare(`
    SELECT u.*, t.expires_at
    FROM auth_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?
  `).get(hashToken(rawToken));
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM auth_tokens WHERE token_hash = ?').run(hashToken(rawToken));
    return null;
  }
  return formatUser(row);
}

export function extractBearerToken(req) {
  const header = req.headers?.authorization || '';
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  if (typeof req.query?.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

export function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing Bearer token.' });
  }
  const user = getUserByToken(token);
  if (!user) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or expired Bearer token.' });
  }
  req.user = user;
  req.authToken = token;
  next();
}

export function signupUser({ email, password, name, city, address, diet, allergens, budget }) {
  const db = getDb();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    const err = new Error('Please provide a valid email address.');
    err.status = 400;
    err.code = 'INVALID_EMAIL';
    throw err;
  }
  if (!password || String(password).length < 6) {
    const err = new Error('Password must be at least 6 characters.');
    err.status = 400;
    err.code = 'WEAK_PASSWORD';
    throw err;
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existing) {
    const err = new Error('An account with this email already exists.');
    err.status = 409;
    err.code = 'EMAIL_EXISTS';
    throw err;
  }

  const resolvedCity = resolveCity(city);
  const coords = CITY_COORDS[resolvedCity];
  const resolvedDiet = VALID_DIETS.includes(String(diet || '').toLowerCase())
    ? String(diet).toLowerCase()
    : 'veg';
  const resolvedAllergens = expandUserAllergens(allergens || []);
  const resolvedBudget = Number.isFinite(Number(budget)) && Number(budget) >= 50
    ? Math.round(Number(budget))
    : 500;
  const userId = `usr_${crypto.randomBytes(8).toString('hex')}`;

  db.prepare(`
    INSERT INTO users (id, email, name, password_hash, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    userId,
    normalizedEmail,
    String(name || normalizedEmail.split('@')[0]).trim(),
    hashPassword(password),
    resolvedCity,
    String(address || coords.defaultAddress).trim(),
    coords.lat,
    coords.lng,
    resolvedDiet,
    JSON.stringify(resolvedAllergens),
    resolvedBudget,
    new Date().toISOString()
  );

  const user = formatUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
  const token = createTokenForUser(userId);
  return { user, token };
}

export function loginUser({ email, password }) {
  const db = getDb();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizedEmail);
  if (!row || !verifyPassword(password || '', row.password_hash)) {
    const err = new Error('Invalid email or password.');
    err.status = 401;
    err.code = 'INVALID_CREDENTIALS';
    throw err;
  }
  const token = createTokenForUser(row.id);
  return { user: formatUser(row), token };
}

export function createEvalUser({ diet = 'veg', allergens = [], city = 'Bengaluru', budget = 500, address, name } = {}) {
  const db = getDb();
  const resolvedCity = resolveCity(city);
  const coords = CITY_COORDS[resolvedCity];
  const resolvedDiet = VALID_DIETS.includes(String(diet || '').toLowerCase())
    ? String(diet).toLowerCase()
    : 'veg';
  const resolvedAllergens = expandUserAllergens(Array.isArray(allergens) ? allergens : []);
  const resolvedBudget = Number.isFinite(Number(budget)) && Number(budget) > 0
    ? Math.round(Number(budget))
    : 500;
  const userId = `usr_eval_${crypto.randomBytes(6).toString('hex')}`;
  const email = `${userId}@eval.twiggy.local`;

  db.prepare(`
    INSERT INTO users (id, email, name, password_hash, city, address, lat, lng, diet, allergens_json, budget, is_eval, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    userId,
    email,
    String(name || `Eval User (${resolvedDiet})`),
    hashPassword(crypto.randomBytes(16).toString('hex')),
    resolvedCity,
    String(address || coords.defaultAddress),
    coords.lat,
    coords.lng,
    resolvedDiet,
    JSON.stringify(resolvedAllergens),
    resolvedBudget,
    new Date().toISOString()
  );

  const user = formatUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
  const token = createTokenForUser(userId, 24);
  return { user, token };
}

export function updateUserProfile(userId, patch = {}) {
  const db = getDb();
  const current = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!current) {
    const err = new Error('User not found.');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  const nextCity = patch.city ? resolveCity(patch.city) : current.city;
  const coords = CITY_COORDS[nextCity];
  const cityChanged = nextCity !== current.city;

  const nextName = patch.name !== undefined ? String(patch.name).trim() || current.name : current.name;
  const nextAddress = patch.address !== undefined
    ? String(patch.address).trim() || coords.defaultAddress
    : cityChanged ? coords.defaultAddress : current.address;
  const nextLat = cityChanged ? coords.lat : (Number.isFinite(Number(patch.lat)) ? Number(patch.lat) : current.lat);
  const nextLng = cityChanged ? coords.lng : (Number.isFinite(Number(patch.lng)) ? Number(patch.lng) : current.lng);
  const nextDiet = patch.diet && VALID_DIETS.includes(String(patch.diet).toLowerCase())
    ? String(patch.diet).toLowerCase()
    : current.diet;
  const nextAllergens = Array.isArray(patch.allergens)
    ? expandUserAllergens(patch.allergens)
    : JSON.parse(current.allergens_json || '[]');
  const nextBudget = Number.isFinite(Number(patch.budget)) && Number(patch.budget) >= 50
    ? Math.round(Number(patch.budget))
    : current.budget;

  db.prepare(`
    UPDATE users
    SET name = ?, city = ?, address = ?, lat = ?, lng = ?, diet = ?, allergens_json = ?, budget = ?
    WHERE id = ?
  `).run(
    nextName,
    nextCity,
    nextAddress,
    nextLat,
    nextLng,
    nextDiet,
    JSON.stringify(nextAllergens),
    nextBudget,
    userId
  );

  return formatUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId));
}
