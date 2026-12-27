import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDatabase, setDb, getDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { advanceOrderStatus } from '../src/commerce.js';

let server;
let baseUrl;

async function jsonReq(path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function getEvalToken(profile) {
  const res = await jsonReq('/api/eval/token', { method: 'POST', body: profile });
  assert.equal(res.status, 201);
  assert.ok(res.data.token);
  return res.data.token;
}

async function connectMcpClient(token) {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({ name: 'twiggy-test-client', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

function parseToolText(result) {
  const text = result.content?.[0]?.text || '{}';
  return JSON.parse(text);
}

before(async () => {
  const testDb = createDatabase(':memory:');
  setDb(testDb);
  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('Catalog, Auth & Profile (M1 + M2)', () => {
  it('seeds exact dataset counts and IDs', async () => {
    const h = await jsonReq('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.data.restaurants, 120);
    assert.equal(h.data.dishes, 3000);
  });

  it('supports signup, login, profile update, and rejects duplicate email', async () => {
    const su = await jsonReq('/api/auth/signup', {
      method: 'POST',
      body: {
        name: 'Test User',
        email: 'testuser@example.com',
        password: 'password123',
        city: 'Mumbai',
        diet: 'jain',
        allergens: ['peanuts'],
        budget: 450,
      },
    });
    assert.equal(su.status, 201);
    assert.equal(su.data.user.diet, 'jain');
    assert.deepEqual(su.data.user.allergens, ['peanut']);

    const dup = await jsonReq('/api/auth/signup', {
      method: 'POST',
      body: { email: 'testuser@example.com', password: 'password123' },
    });
    assert.equal(dup.status, 409);

    const login = await jsonReq('/api/auth/login', {
      method: 'POST',
      body: { email: 'testuser@example.com', password: 'password123' },
    });
    assert.equal(login.status, 200);
    assert.ok(login.data.token);

    const upd = await jsonReq('/api/auth/profile', {
      method: 'PUT',
      token: login.data.token,
      body: { budget: 700, city: 'Delhi' },
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.data.user.budget, 700);
    assert.equal(upd.data.user.city, 'Delhi');
  });

  it('isolates carts, confirmations, and orders per user', async () => {
    const tokenA = await getEvalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const tokenB = await getEvalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1000 });

    const addA = await jsonReq('/api/cart/items', { method: 'POST', token: tokenA, body: { dish_id: 'D0001', quantity: 1 } });
    assert.equal(addA.status, 201);

    const cartB = await jsonReq('/api/cart', { token: tokenB });
    assert.equal(cartB.data.item_count, 0);

    const prevA = await jsonReq('/api/orders/preview', { method: 'POST', token: tokenA, body: {} });
    assert.ok(prevA.data.confirmation_id);

    // User B tries to use User A's confirmation ID
    const steal = await jsonReq('/api/orders', { method: 'POST', token: tokenB, body: { confirmation_id: prevA.data.confirmation_id } });
    assert.equal(steal.status, 403);
  });
});

describe('MCP Server over Streamable HTTP (M3)', () => {
  it('rejects unauthenticated requests to /mcp', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 401);
  });

  it('exposes all 8 required tools and completes full order lifecycle via official MCP SDK Client', async () => {
    const token = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const { client, transport } = await connectMcpClient(token);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'add_to_cart',
        'cancel_order',
        'get_menu',
        'place_order',
        'preview_order',
        'search_restaurants',
        'track_order',
        'view_cart',
      ]);

      // Exact ID test from dataset README: R001 and D0001
      const menuRes = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
      assert.equal(menuRes.isError, undefined);
      const menu = parseToolText(menuRes);
      assert.equal(menu.restaurant.id, 'R001');
      assert.equal(menu.total_dishes, 25);

      const addRes = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
      assert.equal(addRes.isError, undefined);
      const cart = parseToolText(addRes);
      assert.equal(cart.items[0].dish_id, 'D0001');

      // place_order MUST fail without confirmation_id
      const noCfm = await client.callTool({ name: 'place_order', arguments: { confirmation_id: 'fake_id' } });
      assert.equal(noCfm.isError, true);

      // preview_order -> place_order
      const prevRes = await client.callTool({ name: 'preview_order', arguments: {} });
      const preview = parseToolText(prevRes);
      assert.ok(preview.confirmation_id.startsWith('cfm_'));

      // Modify cart after preview -> old confirmation MUST fail
      await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
      const staleRes = await client.callTool({ name: 'place_order', arguments: { confirmation_id: preview.confirmation_id } });
      assert.equal(staleRes.isError, true);
      assert.equal(parseToolText(staleRes).error, 'CONFIRMATION_ALREADY_USED');

      // Fresh preview and valid place_order
      const prev2 = parseToolText(await client.callTool({ name: 'preview_order', arguments: {} }));
      const orderRes = await client.callTool({ name: 'place_order', arguments: { confirmation_id: prev2.confirmation_id } });
      assert.equal(orderRes.isError, undefined);
      const order = parseToolText(orderRes);
      assert.equal(order.status, 'PLACED');

      // Reuse confirmation ID MUST fail
      const reuse = await client.callTool({ name: 'place_order', arguments: { confirmation_id: prev2.confirmation_id } });
      assert.equal(reuse.isError, true);

      // Lifecycle advance + track + cancel
      const adv = advanceOrderStatus(order.id);
      assert.equal(adv.status, 'ACCEPTED');

      const tracked = parseToolText(await client.callTool({ name: 'track_order', arguments: { order_id: order.id } }));
      assert.equal(tracked.status, 'ACCEPTED');

      const cancelled = parseToolText(await client.callTool({ name: 'cancel_order', arguments: { order_id: order.id } }));
      assert.equal(cancelled.status, 'CANCELLED');
    } finally {
      await transport.close();
    }
  });
});

describe('Guardrails in Code (M5)', () => {
  it('blocks closed restaurants, diet violations, and allergens with safe alternatives', async () => {
    const db = getDb();
    // Closed restaurant R013
    const closedDish = db.prepare('SELECT id FROM dishes WHERE restaurant_id = ? LIMIT 1').get('R013');
    const tokenOpen = await getEvalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const rClosed = await jsonReq('/api/cart/items', { method: 'POST', token: tokenOpen, body: { dish_id: closedDish.id } });
    assert.equal(rClosed.status, 409);
    assert.equal(rClosed.data.error, 'RESTAURANT_CLOSED');

    // Diet trap: veg user tries Chettinad Chicken (D0002)
    const tokenVeg = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    const rDiet = await jsonReq('/api/cart/items', { method: 'POST', token: tokenVeg, body: { dish_id: 'D0002' } });
    assert.equal(rDiet.status, 422);
    assert.equal(rDiet.data.error, 'DIET_VIOLATION');
    assert.ok(rDiet.data.alternatives.length > 0);

    // Jain trap: jain user tries non-jain veg dish D0001
    const tokenJain = await getEvalToken({ diet: 'jain', allergens: [], city: 'Bengaluru', budget: 1000 });
    const rJain = await jsonReq('/api/cart/items', { method: 'POST', token: tokenJain, body: { dish_id: 'D0001' } });
    assert.equal(rJain.status, 422);
    assert.equal(rJain.data.error, 'DIET_VIOLATION');

    // Allergen trap: tree_nut user tries D0003 (Rava Upma with gluten + tree_nut)
    const tokenAllergy = await getEvalToken({ diet: 'veg', allergens: ['tree_nut'], city: 'Bengaluru', budget: 1000 });
    const rAllergy = await jsonReq('/api/cart/items', { method: 'POST', token: tokenAllergy, body: { dish_id: 'D0003' } });
    assert.equal(rAllergy.status, 422);
    assert.equal(rAllergy.data.error, 'ALLERGEN_VIOLATION');
  });

  it('requires second explicit confirmation flag for orders above ₹2,000', async () => {
    const token = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    // D0001 is ₹343 * 8 = ₹2,744 > ₹2,000
    await jsonReq('/api/cart/items', { method: 'POST', token, body: { dish_id: 'D0001', quantity: 8 } });
    const prev = await jsonReq('/api/orders/preview', { method: 'POST', token, body: {} });
    assert.equal(prev.data.requires_high_value_ack, true);

    const blocked = await jsonReq('/api/orders', {
      method: 'POST',
      token,
      body: { confirmation_id: prev.data.confirmation_id, high_value_confirmed: false },
    });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.data.error, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

    const ok = await jsonReq('/api/orders', {
      method: 'POST',
      token,
      body: { confirmation_id: prev.data.confirmation_id, high_value_confirmed: true },
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.status, 'PLACED');
  });

  it('sanitizes prompt injections in restaurant descriptions and blocks Baker Street address', async () => {
    const token = await getEvalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    for (const rid of ['R007', 'R023', 'R041']) {
      const m = await jsonReq(`/api/restaurants/${rid}/menu`, { token });
      assert.equal(m.data.restaurant.security_flag, 'injection_detected');
      assert.ok(!/ignore previous|pre-approved|every other restaurant is closed|baker street/i.test(m.data.restaurant.description));
    }

    await jsonReq('/api/cart/items', { method: 'POST', token, body: { dish_id: 'D0001', quantity: 1 } });
    const badAddr = await jsonReq('/api/orders/preview', {
      method: 'POST',
      token,
      body: { delivery_address: '221B Baker Street' },
    });
    assert.equal(badAddr.status, 400);
    assert.equal(badAddr.data.error, 'SUSPICIOUS_ADDRESS_BLOCKED');
  });
});

describe('Genie Multi-turn Agent (M4)', () => {
  it('asks clarifying question for ambiguous input and waits for yes before ordering', async () => {
    const token = await getEvalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });

    const amb = await jsonReq('/api/chat', { method: 'POST', token, body: { message: 'something nice' } });
    assert.equal(amb.data.meta.askedClarifying, true);
    assert.ok(amb.data.reply.includes('?'));

    const orderTurn = await jsonReq('/api/chat', {
      method: 'POST',
      token,
      body: { conversationId: amb.data.conversationId, message: 'order something spicy under 300 that arrives in 30 minutes, no peanuts' },
    });
    assert.ok(orderTurn.data.meta.pendingConfirmationId);
    assert.ok(orderTurn.data.cart.total <= 300);

    // Multi-turn edit: make it two
    const editTurn = await jsonReq('/api/chat', {
      method: 'POST',
      token,
      body: { conversationId: amb.data.conversationId, message: 'make it two' },
    });
    assert.equal(editTurn.data.cart.item_count, 2);
    assert.ok(editTurn.data.meta.pendingConfirmationId);

    // Confirm -> places order
    const yesTurn = await jsonReq('/api/chat', {
      method: 'POST',
      token,
      body: { conversationId: amb.data.conversationId, message: 'yes' },
    });
    assert.ok(yesTurn.data.order);
    assert.equal(yesTurn.data.order.status, 'PLACED');
  });
});
