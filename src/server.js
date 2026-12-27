import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import {
  CITY_COORDS,
  ORDER_SIM_ENABLED,
  ORDER_SIM_INTERVAL_MS,
  PORT,
  ROOT_DIR,
  resolveLlmConfig,
} from './config.js';
import { getDb } from './db.js';
import {
  createEvalUser,
  extractBearerToken,
  loginUser,
  requireAuth,
  revokeToken,
  signupUser,
  updateUserProfile,
} from './auth.js';
import {
  CommerceError,
  addToCart,
  advanceActiveOrdersTick,
  advanceOrderStatus,
  cancelOrder,
  clearCart,
  getMenu,
  getUsualOrderSuggestion,
  listOrders,
  orderEvents,
  placeOrder,
  previewOrder,
  searchRestaurants,
  setCartItemQuantity,
  trackOrder,
  viewCart,
} from './commerce.js';
import { handleMcpHttpRequest } from './mcp.js';
import { getConversationMessages, listUserConversations, runGenieTurn } from './agent.js';

export function createApp() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  // Ensure DB is initialized and seeded on startup
  getDb();

  // Health & config info
  app.get('/api/health', (req, res) => {
    const db = getDb();
    const restCount = db.prepare('SELECT COUNT(*) AS cnt FROM restaurants').get().cnt;
    const dishCount = db.prepare('SELECT COUNT(*) AS cnt FROM dishes').get().cnt;
    const llm = resolveLlmConfig();
    res.json({
      status: 'ok',
      restaurants: restCount,
      dishes: dishCount,
      cities: Object.keys(CITY_COORDS),
      agent_mode: llm ? `llm:${llm.provider}/${llm.model}` : 'deterministic-mcp',
      mcp_endpoint: '/mcp',
    });
  });

  // REQUIRED CONTRACT: Eval token endpoint
  app.post('/api/eval/token', (req, res) => {
    try {
      const { diet, allergens, city, budget, address, name } = req.body || {};
      const { user, token } = createEvalUser({ diet, allergens, city, budget, address, name });
      res.status(201).json({ token, user });
    } catch (err) {
      res.status(err.status || 400).json({ error: err.code || 'EVAL_TOKEN_ERROR', message: err.message });
    }
  });

  // Auth routes (M1)
  app.post('/api/auth/signup', (req, res) => {
    try {
      const result = signupUser(req.body || {});
      res.status(201).json(result);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.code || 'SIGNUP_ERROR', message: err.message });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    try {
      const result = loginUser(req.body || {});
      res.json(result);
    } catch (err) {
      res.status(err.status || 401).json({ error: err.code || 'LOGIN_ERROR', message: err.message });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req);
    revokeToken(token);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const usual = getUsualOrderSuggestion(req.user);
    res.json({ user: req.user, usual });
  });

  app.put('/api/auth/profile', requireAuth, (req, res) => {
    try {
      const user = updateUserProfile(req.user.id, req.body || {});
      res.json({ user });
    } catch (err) {
      res.status(err.status || 400).json({ error: err.code || 'PROFILE_ERROR', message: err.message });
    }
  });

  // Commerce API (M2) — scoped per authenticated user
  const handleError = (res, err) => {
    if (err instanceof CommerceError) {
      return res.status(err.status).json({ error: err.code, message: err.message, ...err.details });
    }
    console.error('[API]', err);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: err?.message || 'Internal error' });
  };

  app.get('/api/restaurants', requireAuth, (req, res) => {
    try {
      const q = req.query;
      const result = searchRestaurants(req.user, {
        city: q.city,
        cuisine: q.cuisine,
        query: q.query,
        veg_type: q.veg_type,
        diet: q.diet,
        max_price: q.max_price !== undefined ? Number(q.max_price) : undefined,
        max_eta: q.max_eta !== undefined ? Number(q.max_eta) : undefined,
        min_rating: q.min_rating !== undefined ? Number(q.min_rating) : undefined,
        min_spice: q.min_spice !== undefined ? Number(q.min_spice) : undefined,
        max_spice: q.max_spice !== undefined ? Number(q.max_spice) : undefined,
        exclude_allergens: q.exclude_allergens ? String(q.exclude_allergens).split(',') : [],
        include_closed: q.include_closed === 'false' ? false : true,
        respect_profile: q.respect_profile === 'false' ? false : true,
        sort: q.sort,
        limit: q.limit !== undefined ? Number(q.limit) : 20,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/restaurants/:id/menu', requireAuth, (req, res) => {
    try {
      const q = req.query;
      const result = getMenu(req.user, req.params.id, {
        query: q.query,
        only_safe: q.only_safe === 'true',
        veg_type: q.veg_type,
        max_price: q.max_price !== undefined ? Number(q.max_price) : undefined,
        min_spice: q.min_spice !== undefined ? Number(q.min_spice) : undefined,
        max_spice: q.max_spice !== undefined ? Number(q.max_spice) : undefined,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/cart', requireAuth, (req, res) => {
    try {
      res.json(viewCart(req.user));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/cart/items', requireAuth, (req, res) => {
    try {
      const { dish_id, quantity, replace_cart } = req.body || {};
      res.status(201).json(addToCart(req.user, { dish_id, quantity, replace_cart }));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.patch('/api/cart/items/:dishId', requireAuth, (req, res) => {
    try {
      const { quantity } = req.body || {};
      res.json(setCartItemQuantity(req.user, req.params.dishId, quantity));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/cart/items/:dishId', requireAuth, (req, res) => {
    try {
      res.json(setCartItemQuantity(req.user, req.params.dishId, 0));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/cart', requireAuth, (req, res) => {
    try {
      res.json(clearCart(req.user));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/orders/preview', requireAuth, (req, res) => {
    try {
      res.json(previewOrder(req.user, req.body || {}));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/orders', requireAuth, (req, res) => {
    try {
      res.status(201).json(placeOrder(req.user, req.body || {}));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/orders', requireAuth, (req, res) => {
    try {
      res.json({ orders: listOrders(req.user) });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/orders/:id', requireAuth, (req, res) => {
    try {
      res.json(trackOrder(req.user, req.params.id));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/orders/:id/cancel', requireAuth, (req, res) => {
    try {
      res.json(cancelOrder(req.user, req.params.id));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/orders/:id/advance', requireAuth, (req, res) => {
    try {
      const updated = advanceOrderStatus(req.params.id, req.user.id);
      if (!updated) return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Order not found.' });
      res.json(updated);
    } catch (err) {
      handleError(res, err);
    }
  });

  // G3: Live order tracking via SSE
  app.get('/api/orders/:id/stream', requireAuth, (req, res) => {
    try {
      const order = trackOrder(req.user, req.params.id);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send(order);

      const onUpdate = (updated) => {
        if (updated.user_id === req.user.id) send(updated);
      };
      const eventName = `order:${order.id}`;
      orderEvents.on(eventName, onUpdate);
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);

      req.on('close', () => {
        clearInterval(heartbeat);
        orderEvents.off(eventName, onUpdate);
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Genie Agent API (M4 + G1)
  app.get('/api/conversations', requireAuth, (req, res) => {
    res.json({ conversations: listUserConversations(req.user) });
  });

  app.get('/api/conversations/:id/messages', requireAuth, (req, res) => {
    const msgs = getConversationMessages(req.user, req.params.id);
    if (!msgs) return res.status(404).json({ error: 'NOT_FOUND', message: 'Conversation not found.' });
    res.json({ messages: msgs });
  });

  app.post('/api/chat/stream', requireAuth, async (req, res) => {
    const { message, conversationId } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'EMPTY_MESSAGE', message: 'Message cannot be empty.' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (event) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };

    try {
      await runGenieTurn({
        user: req.user,
        conversationId,
        message: String(message).trim(),
        onEvent: sendEvent,
      });
    } catch (err) {
      sendEvent({ type: 'error', message: err?.message || 'Agent error' });
    } finally {
      res.end();
    }
  });

  // Non-streaming chat convenience endpoint
  app.post('/api/chat', requireAuth, async (req, res) => {
    const { message, conversationId } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'EMPTY_MESSAGE', message: 'Message cannot be empty.' });
    }
    try {
      const result = await runGenieTurn({ user: req.user, conversationId, message: String(message).trim() });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Remote Streamable HTTP MCP Endpoint (M3)
  app.all('/mcp', handleMcpHttpRequest);

  // Serve Genie Web App static files
  app.use(express.static(path.join(ROOT_DIR, 'public')));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/') || req.path === '/mcp') {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Route not found.' });
    }
    res.sendFile(path.join(ROOT_DIR, 'public', 'index.html'));
  });

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const app = createApp();
  const server = app.listen(PORT, '0.0.0.0', () => {
    const llm = resolveLlmConfig();
    console.log(`Twiggy Genie server running on http://localhost:${PORT}`);
    console.log(`MCP Streamable HTTP endpoint: http://localhost:${PORT}/mcp`);
    console.log(`Agent mode: ${llm ? `${llm.provider}/${llm.model}` : 'built-in deterministic MCP agent (set GEMINI_API_KEY/GROQ_API_KEY/OPENAI_API_KEY to use an LLM)'}`);
  });

  if (ORDER_SIM_ENABLED) {
    const timer = setInterval(() => {
      try {
        advanceActiveOrdersTick();
      } catch (err) {
        console.error('[Simulator]', err);
      }
    }, ORDER_SIM_INTERVAL_MS);
    timer.unref?.();
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
