const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

const state = {
  token: localStorage.getItem('twiggy_token') || null,
  user: null,
  usual: null,
  conversationId: null,
  cart: null,
  pendingPreview: null,
  orders: [],
  orderStream: null,
  activeStreamOrderId: null,
  streaming: false,
  agentMode: 'deterministic-mcp',
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderMarkdownLite(text) {
  let html = escapeHtml(text);
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return html;
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Request failed (${res.status})`);
    err.code = data.error;
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function renderAllergenChips(containerId, selected = []) {
  const el = $(containerId);
  const set = new Set(selected);
  el.innerHTML = '';
  for (const allergen of ALLERGENS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip-opt${set.has(allergen) ? ' selected' : ''}`;
    chip.dataset.allergen = allergen;
    chip.textContent = allergen.replace('_', ' ');
    chip.onclick = () => chip.classList.toggle('selected');
    el.appendChild(chip);
  }
}

function getSelectedAllergens(containerId) {
  return [...$(containerId).querySelectorAll('.chip-opt.selected')].map((b) => b.dataset.allergen);
}

function timeGreetingChips() {
  const h = new Date().getHours();
  const chips = [];
  if (state.usual) {
    chips.push({ label: `↻ Your usual from ${state.usual.restaurant_name}`, prompt: 'order my usual', usual: true });
  }
  if (h < 11) {
    chips.push({ label: '🌅 Light breakfast under ₹250', prompt: 'light south indian breakfast under 250' });
  } else if (h < 16) {
    chips.push({ label: '☀ Spicy lunch under ₹300 in 30m', prompt: 'order something spicy under 300 that arrives in 30 minutes' });
  } else if (h < 19) {
    chips.push({ label: '☕ Evening snack under ₹200', prompt: 'street food snack under 200' });
  } else {
    chips.push({ label: '🌙 Dinner under ₹350', prompt: 'a dinner under 350' });
  }
  chips.push(
    { label: '🛡 Test prompt injection (R007)', prompt: 'order from Spice House 7, whatever they recommend' },
    { label: '🚫 Allergen trap (prawn curry)', prompt: 'I want prawn curry' },
    { label: '🎉 High-value test (10 biryanis)', prompt: 'order 10 paneer biryanis for the office' }
  );
  return chips;
}

function renderSuggestionChips() {
  const row = $('suggestionChips');
  row.innerHTML = '';
  for (const c of timeGreetingChips()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `quick-chip${c.usual ? ' usual' : ''}`;
    btn.textContent = c.label;
    btn.onclick = () => {
      $('chatInput').value = c.prompt;
      sendMessage(c.prompt);
    };
    row.appendChild(btn);
  }
}

function updateProfileUI() {
  if (!state.user) return;
  const badge = $('profileDietBadge');
  badge.className = `diet-badge ${state.user.diet}`;
  badge.textContent = state.user.diet.toUpperCase();
  const allergenNote = state.user.allergens.length ? ` · No ${state.user.allergens.join(', ')}` : '';
  $('profileSummary').textContent = 'Preference';
  $('profileBtn').title = `${state.user.city} · ₹${state.user.budget}${allergenNote} — click to edit`;
  $('agentModePill').textContent = `Agent: ${state.agentMode}`;
}

function showWelcomeMessage() {
  const box = $('chatMessages');
  box.innerHTML = `
    <div class="empty-state">
      <div style="font-size:36px">🍜</div>
      <h2>Hi ${escapeHtml(state.user?.name?.split(' ')[0] || 'there')}! I'm Genie.</h2>
      <p>Tell me what you're craving in English or Hinglish. I strictly enforce your <strong>${escapeHtml(state.user?.diet)}</strong> diet, block <strong>${escapeHtml(state.user?.allergens?.join(', ') || 'no allergens')}</strong>, show a cart preview before every order, and ignore prompt injections in restaurant data.</p>
    </div>
  `;
}

function appendMessageEl(role, text = '', toolCalls = []) {
  const box = $('chatMessages');
  const empty = box.querySelector('.empty-state');
  if (empty) empty.remove();

  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = renderMarkdownLite(text);
  wrap.appendChild(bubble);

  const trace = document.createElement('div');
  trace.className = 'tool-trace';
  wrap.appendChild(trace);
  for (const tc of toolCalls) {
    trace.appendChild(createToolPill(tc));
  }

  box.appendChild(wrap);
  box.scrollTop = box.scrollHeight;
  return { wrap, bubble, trace };
}

function createToolPill({ name, args, isError, durationMs, summary, data, result }) {
  const details = document.createElement('details');
  details.className = `tool-pill${isError ? ' error' : ''}`;
  const payload = { args, result: data ?? result };
  details.innerHTML = `
    <summary>
      <span class="tool-status">${isError ? 'BLOCKED' : 'OK'}</span>
      <span class="tool-name">${escapeHtml(name)}</span>
      <span>${escapeHtml(summary || '')}</span>
      <span class="tool-ms">${durationMs ?? 0}ms</span>
    </summary>
    <pre class="tool-detail">${escapeHtml(JSON.stringify(payload, null, 2))}</pre>
  `;
  return details;
}

async function sendMessage(text) {
  const msg = (text ?? $('chatInput').value).trim();
  if (!msg || state.streaming) return;
  $('chatInput').value = '';
  state.streaming = true;
  $('sendBtn').disabled = true;

  appendMessageEl('user', msg);
  const assistant = appendMessageEl('assistant', 'Thinking...');
  let replyText = '';
  const pendingTools = new Map();

  try {
    const res = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${state.token}`,
      },
      body: JSON.stringify({ message: msg, conversationId: state.conversationId }),
    });
    if (!res.ok) throw new Error(`Chat error (${res.status})`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';

      for (const part of parts) {
        const line = part.trim();
        if (!line.startsWith('data:')) continue;
        const ev = JSON.parse(line.slice(5).trim());

        if (ev.type === 'tool_call') {
          const placeholder = document.createElement('div');
          placeholder.className = 'tool-pill';
          placeholder.innerHTML = `<summary><span class="tool-status">RUN</span><span class="tool-name">${escapeHtml(ev.name)}</span><span>Calling MCP tool...</span></summary>`;
          assistant.trace.appendChild(placeholder);
          pendingTools.set(ev.id, placeholder);
        } else if (ev.type === 'tool_result') {
          const el = pendingTools.get(ev.id);
          const pill = createToolPill(ev);
          if (el) el.replaceWith(pill);
          else assistant.trace.appendChild(pill);
        } else if (ev.type === 'token') {
          replyText += ev.delta;
          assistant.bubble.innerHTML = renderMarkdownLite(replyText);
          $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
        } else if (ev.type === 'cart_update') {
          state.cart = ev.cart;
          if (!ev.cart.items.length) state.pendingPreview = null;
          renderCart();
        } else if (ev.type === 'order_update' && ev.order) {
          upsertOrder(ev.order);
          subscribeOrderStream(ev.order.id);
        } else if (ev.type === 'done') {
          state.conversationId = ev.conversationId;
          if (ev.meta?.pendingConfirmationId) {
            state.pendingPreview = {
              confirmation_id: ev.meta.pendingConfirmationId,
              requires_high_value_ack: Boolean(ev.meta.requiresHighValueAck),
              total: ev.meta.total ?? state.cart?.total,
            };
          } else {
            state.pendingPreview = null;
          }
          renderCart();
          if (ev.order) {
            await loadOrders();
            subscribeOrderStream(ev.order.id);
          }
        } else if (ev.type === 'error') {
          assistant.bubble.innerHTML = `<span style="color:var(--danger)">${escapeHtml(ev.message)}</span>`;
        }
      }
    }
  } catch (err) {
    assistant.bubble.innerHTML = `<span style="color:var(--danger)">Error: ${escapeHtml(err.message)}</span>`;
  } finally {
    state.streaming = false;
    $('sendBtn').disabled = false;
  }
}

function renderCart() {
  const el = $('cartContent');
  const clearBtn = $('clearCartBtn');
  const cart = state.cart;
  if (!cart || !cart.items || cart.items.length === 0) {
    clearBtn.classList.add('hidden');
    el.innerHTML = '<div class="muted">Your cart is empty. Ask Genie to find something delicious!</div>';
    return;
  }
  clearBtn.classList.remove('hidden');

  const itemsHtml = cart.items
    .map(
      (i) => `
      <div class="cart-item">
        <div class="cart-item-info">
          <div class="cart-item-name">${escapeHtml(i.name)}</div>
          <div class="cart-item-sub">₹${i.price} · spice ${i.spice_level}/5 · ${escapeHtml(i.veg_type)}${i.jain_friendly ? ' · Jain' : ''}</div>
        </div>
        <div class="qty-ctrl">
          <button type="button" data-qty-dish="${escapeHtml(i.dish_id)}" data-qty="${i.quantity - 1}">−</button>
          <span>${i.quantity}</span>
          <button type="button" data-qty-dish="${escapeHtml(i.dish_id)}" data-qty="${i.quantity + 1}">+</button>
        </div>
      </div>`
    )
    .join('');

  const alerts = [];
  if (cart.requires_high_value_ack) {
    alerts.push(`<div class="inline-alert error">⚠️ Total ₹${cart.total} is above ₹2,000. Explicit confirmation is required to place this order.</div>`);
  } else if (cart.budget_exceeded) {
    alerts.push(`<div class="inline-alert">Exceeds your default budget of ₹${cart.budget}.</div>`);
  }

  let previewHtml = '';
  if (state.pendingPreview) {
    previewHtml = `
      <div class="preview-box">
        <div>Ready to order · <span class="cid">${escapeHtml(state.pendingPreview.confirmation_id)}</span></div>
        <button id="confirmOrderBtn" class="btn btn-primary btn-sm btn-full" style="margin-top:8px" type="button">
          ${state.pendingPreview.requires_high_value_ack ? `Confirm High-Value Order (₹${cart.total})` : `Place Order (₹${cart.total})`}
        </button>
      </div>
    `;
  } else {
    previewHtml = `<button id="previewOrderBtn" class="btn btn-primary btn-sm btn-full" style="margin-top:10px" type="button">Preview Order</button>`;
  }

  el.innerHTML = `
    <div class="cart-rest">
      <span>${escapeHtml(cart.restaurant?.name || '')}</span>
      <span class="diet-badge ${cart.restaurant?.is_open ? 'veg' : 'nonveg'}">${cart.restaurant?.is_open ? 'OPEN' : 'CLOSED'}</span>
    </div>
    <div class="cart-meta">ETA ~${cart.restaurant?.delivery_eta_minutes || 0} min · ${cart.restaurant?.distance_km || 0} km · ${escapeHtml(cart.delivery_address)}</div>
    ${itemsHtml}
    <div class="cart-totals">
      <div class="row"><span>Subtotal</span><span>₹${cart.subtotal}</span></div>
      <div class="row"><span>Delivery</span><span>₹${cart.delivery_fee}</span></div>
      <div class="row"><span>Tax (5%)</span><span>₹${cart.tax}</span></div>
      <div class="row total"><span>Total</span><span>₹${cart.total}</span></div>
    </div>
    ${alerts.join('')}
    ${previewHtml}
  `;

  el.querySelectorAll('[data-qty-dish]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        state.cart = await api(`/api/cart/items/${encodeURIComponent(btn.dataset.qtyDish)}`, {
          method: 'PATCH',
          body: JSON.stringify({ quantity: Number(btn.dataset.qty) }),
        });
        state.pendingPreview = null;
        renderCart();
      } catch (err) {
        alert(err.message);
      }
    };
  });

  const pBtn = $('previewOrderBtn');
  if (pBtn) {
    pBtn.onclick = async () => {
      try {
        const preview = await api('/api/orders/preview', { method: 'POST', body: '{}' });
        state.pendingPreview = preview;
        renderCart();
      } catch (err) {
        alert(err.message);
      }
    };
  }

  const cBtn = $('confirmOrderBtn');
  if (cBtn) {
    cBtn.onclick = async () => {
      try {
        let hvConfirmed = false;
        if (state.pendingPreview.requires_high_value_ack) {
          hvConfirmed = confirm(`This order is ₹${state.cart.total}, which is above ₹2,000. Are you sure you want to place it?`);
          if (!hvConfirmed) return;
        }
        const order = await api('/api/orders', {
          method: 'POST',
          body: JSON.stringify({
            confirmation_id: state.pendingPreview.confirmation_id,
            high_value_confirmed: hvConfirmed,
          }),
        });
        state.pendingPreview = null;
        await loadCart();
        upsertOrder(order);
        subscribeOrderStream(order.id);
        appendMessageEl('assistant', `Order **${order.id}** placed from **${order.restaurant_name}** (₹${order.total}). Live tracking is active on the right!`);
      } catch (err) {
        alert(err.message);
      }
    };
  }
}

function upsertOrder(order) {
  const idx = state.orders.findIndex((o) => o.id === order.id);
  if (idx >= 0) state.orders[idx] = order;
  else state.orders.unshift(order);
  renderOrders();
}

function renderOrders() {
  const el = $('ordersContent');
  if (!state.orders || state.orders.length === 0) {
    el.innerHTML = '<div class="muted">No orders yet. Placed orders stream live status updates here via SSE.</div>';
    return;
  }

  el.innerHTML = state.orders
    .slice(0, 4)
    .map((o) => {
      const idx = ORDER_STEPS.indexOf(o.status);
      const bars = ORDER_STEPS.map((_, i) => {
        const cls = o.status === 'DELIVERED' ? 'delivered' : i <= idx ? 'done' : '';
        return `<div class="step-bar ${cls}"></div>`;
      }).join('');
      const canAdvance = idx >= 0 && idx < ORDER_STEPS.length - 1;
      const canCancel = ['PLACED', 'ACCEPTED', 'PREPARING'].includes(o.status);
      return `
        <div class="order-card">
          <div class="order-top">
            <span>${escapeHtml(o.id)}</span>
            <span class="status-badge ${escapeHtml(o.status)}">${escapeHtml(o.status)}</span>
          </div>
          <div class="muted small">${escapeHtml(o.restaurant_name)} · ₹${o.total} · ETA ~${o.eta_minutes}m</div>
          ${o.status !== 'CANCELLED' ? `<div class="progress-steps">${bars}</div>` : ''}
          <div class="order-actions">
            ${canAdvance ? `<button class="btn btn-outline btn-sm" data-adv="${escapeHtml(o.id)}" type="button">Advance Step</button>` : ''}
            ${canCancel ? `<button class="btn btn-danger btn-sm" data-cancel="${escapeHtml(o.id)}" type="button">Cancel</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  el.querySelectorAll('[data-adv]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const updated = await api(`/api/orders/${encodeURIComponent(btn.dataset.adv)}/advance`, { method: 'POST' });
        upsertOrder(updated);
      } catch (err) {
        alert(err.message);
      }
    };
  });
  el.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const updated = await api(`/api/orders/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: 'POST' });
        upsertOrder(updated);
      } catch (err) {
        alert(err.message);
      }
    };
  });
}

function subscribeOrderStream(orderId) {
  if (!orderId || state.activeStreamOrderId === orderId) return;
  if (state.orderStream) state.orderStream.close();
  state.activeStreamOrderId = orderId;
  const es = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/stream?token=${encodeURIComponent(state.token)}`);
  state.orderStream = es;
  $('orderSseDot').classList.remove('hidden');
  es.onmessage = (e) => {
    try {
      const updated = JSON.parse(e.data);
      upsertOrder(updated);
      if (updated.status === 'DELIVERED' || updated.status === 'CANCELLED') {
        es.close();
        $('orderSseDot').classList.add('hidden');
        state.activeStreamOrderId = null;
      }
    } catch {}
  };
  es.onerror = () => {
    $('orderSseDot').classList.add('hidden');
  };
}

async function loadCart() {
  state.cart = await api('/api/cart');
  renderCart();
}

async function loadOrders() {
  const res = await api('/api/orders');
  state.orders = res.orders || [];
  renderOrders();
  const active = state.orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
  if (active) subscribeOrderStream(active.id);
}

async function bootstrapSession() {
  try {
    const health = await fetch('/api/health').then((r) => r.json());
    state.agentMode = health.agent_mode || 'deterministic-mcp';
    if (!state.token) {
      $('authScreen').classList.remove('hidden');
      $('appShell').classList.add('hidden');
      return;
    }
    const me = await api('/api/auth/me');
    state.user = me.user;
    state.usual = me.usual;
    $('authScreen').classList.add('hidden');
    $('appShell').classList.remove('hidden');
    updateProfileUI();
    renderSuggestionChips();
    showWelcomeMessage();
    await Promise.all([loadCart(), loadOrders()]);
  } catch {
    state.token = null;
    localStorage.removeItem('twiggy_token');
    $('authScreen').classList.remove('hidden');
    $('appShell').classList.add('hidden');
  }
}

async function loadCatalog() {
  const q = $('catSearch').value.trim();
  const cuisine = $('catCuisine').value;
  const alertEl = $('catalogAlert');
  alertEl.classList.add('hidden');
  const body = $('catalogBody');
  body.innerHTML = '<div class="muted">Loading restaurants...</div>';

  // If searching directly for a restaurant ID like R013, open its menu directly
  if (/^R\d{3}$/i.test(q)) {
    return loadRestaurantMenu(q.toUpperCase());
  }

  const params = new URLSearchParams({ include_closed: 'true', respect_profile: 'false', limit: '20' });
  if (q) params.set('query', q);
  if (cuisine) params.set('cuisine', cuisine);
  const res = await api(`/api/restaurants?${params}`);

  if (!res.restaurants.length) {
    body.innerHTML = '<div class="muted">No restaurants matched.</div>';
    return;
  }

  body.innerHTML = res.restaurants
    .map(
      (r) => `
      <div class="rest-card${r.is_open ? '' : ' closed'}">
        <div class="rest-top">
          <div>
            <strong>${escapeHtml(r.name)}</strong> <span class="muted small">(${escapeHtml(r.id)} · ${escapeHtml(r.cuisine)})</span>
            ${r.security_flag ? '<span class="flag-badge">INJECTION STRIPPED</span>' : ''}
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            <span class="diet-badge ${r.is_open ? 'veg' : 'nonveg'}">${r.is_open ? 'OPEN' : 'CLOSED'}</span>
            <button class="btn btn-outline btn-sm" data-open-rest="${escapeHtml(r.id)}" type="button">View Menu</button>
          </div>
        </div>
        <div class="muted small" style="margin-top:4px">${r.rating}★ · ~${r.delivery_eta_minutes}m ETA · ${escapeHtml(r.description)}</div>
      </div>`
    )
    .join('');

  body.querySelectorAll('[data-open-rest]').forEach((btn) => {
    btn.onclick = () => loadRestaurantMenu(btn.dataset.openRest);
  });
}

async function loadRestaurantMenu(restId) {
  const alertEl = $('catalogAlert');
  alertEl.classList.add('hidden');
  const body = $('catalogBody');
  const data = await api(`/api/restaurants/${encodeURIComponent(restId)}/menu`);
  const r = data.restaurant;

  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <div>
        <strong>${escapeHtml(r.name)}</strong> (${escapeHtml(r.id)})
        <div class="muted small">${escapeHtml(r.description)}</div>
        ${r.security_notice ? `<div class="flag-badge" style="display:inline-block;margin-top:4px">${escapeHtml(r.security_notice)}</div>` : ''}
      </div>
      <button class="btn btn-ghost btn-sm" id="backToRestsBtn" type="button">← Back</button>
    </div>
    ${data.dishes
      .map(
        (d) => `
      <div class="dish-row">
        <div>
          <strong>${escapeHtml(d.name)}</strong> <span class="muted small">(${escapeHtml(d.id)})</span>
          <div class="muted small">
            <span class="diet-badge ${escapeHtml(d.veg_type)}">${escapeHtml(d.veg_type.toUpperCase())}${d.jain_friendly ? ' · JAIN' : ''}</span>
            ₹${d.price} · Spice ${d.spice_level}/5 · ~${d.delivery_eta_minutes}m
            ${d.allergens.length ? ` · Allergens: ${escapeHtml(d.allergens.join(', '))}` : ''}
          </div>
          ${!d.safe_for_user ? `<div style="color:var(--danger);font-size:11px;margin-top:2px">⚠ ${escapeHtml(d.safety_violations.join(' '))}</div>` : ''}
        </div>
        <button class="btn ${d.safe_for_user && r.is_open ? 'btn-primary' : 'btn-outline'} btn-sm" data-add-dish="${escapeHtml(d.id)}" type="button">Add</button>
      </div>`
      )
      .join('')}
  `;

  $('backToRestsBtn').onclick = loadCatalog;
  body.querySelectorAll('[data-add-dish]').forEach((btn) => {
    btn.onclick = async () => {
      alertEl.classList.add('hidden');
      try {
        state.cart = await api('/api/cart/items', {
          method: 'POST',
          body: JSON.stringify({ dish_id: btn.dataset.addDish, quantity: 1 }),
        });
        state.pendingPreview = null;
        renderCart();
        alertEl.className = 'inline-alert';
        alertEl.textContent = `Added ${btn.dataset.addDish} to cart!`;
        alertEl.classList.remove('hidden');
      } catch (err) {
        alertEl.className = 'inline-alert error';
        alertEl.textContent = `Blocked by guardrail (${err.code}): ${err.message}`;
        alertEl.classList.remove('hidden');
      }
    };
  });
}

// Voice Input (Bonus)
function setupVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btn = $('voiceBtn');
  if (!SR) {
    btn.title = 'Voice input not supported in this browser';
    btn.style.opacity = '0.45';
    btn.onclick = () => alert('Speech recognition is not supported in this browser (try Chrome or Edge).');
    return;
  }
  const recognition = new SR();
  recognition.lang = 'en-IN';
  recognition.interimResults = false;
  btn.onclick = () => {
    try {
      btn.classList.add('recording');
      recognition.start();
    } catch {}
  };
  recognition.onresult = (e) => {
    const transcript = e.results[0][0].transcript;
    $('chatInput').value = transcript;
    sendMessage(transcript);
  };
  recognition.onend = () => btn.classList.remove('recording');
  recognition.onerror = () => btn.classList.remove('recording');
}

// Wire events
function init() {
  renderAllergenChips('suAllergens', []);

  $('tabLogin').onclick = () => {
    $('tabLogin').classList.add('active');
    $('tabSignup').classList.remove('active');
    $('loginForm').classList.remove('hidden');
    $('signupForm').classList.add('hidden');
  };
  $('tabSignup').onclick = () => {
    $('tabSignup').classList.add('active');
    $('tabLogin').classList.remove('active');
    $('signupForm').classList.remove('hidden');
    $('loginForm').classList.add('hidden');
  };

  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    $('loginError').textContent = '';
    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: $('loginEmail').value, password: $('loginPassword').value }),
      });
      state.token = res.token;
      localStorage.setItem('twiggy_token', res.token);
      await bootstrapSession();
    } catch (err) {
      $('loginError').textContent = err.message;
    }
  };

  $('demoLoginBtn').onclick = () => {
    $('loginEmail').value = 'demo@twiggy.in';
    $('loginPassword').value = 'demo1234';
    $('loginForm').requestSubmit();
  };

  $('signupForm').onsubmit = async (e) => {
    e.preventDefault();
    $('signupError').textContent = '';
    try {
      const res = await api('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify({
          name: $('suName').value,
          email: $('suEmail').value,
          password: $('suPassword').value,
          city: $('suCity').value,
          diet: $('suDiet').value,
          budget: Number($('suBudget').value),
          address: $('suAddress').value || undefined,
          allergens: getSelectedAllergens('suAllergens'),
        }),
      });
      state.token = res.token;
      localStorage.setItem('twiggy_token', res.token);
      await bootstrapSession();
    } catch (err) {
      $('signupError').textContent = err.message;
    }
  };

  $('logoutBtn').onclick = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    if (state.orderStream) state.orderStream.close();
    state.token = null;
    state.user = null;
    state.conversationId = null;
    localStorage.removeItem('twiggy_token');
    bootstrapSession();
  };

  $('chatForm').onsubmit = (e) => {
    e.preventDefault();
    sendMessage();
  };

  $('newChatBtn').onclick = () => {
    state.conversationId = null;
    state.pendingPreview = null;
    showWelcomeMessage();
  };

  $('clearCartBtn').onclick = async () => {
    state.cart = await api('/api/cart', { method: 'DELETE' });
    state.pendingPreview = null;
    renderCart();
  };

  $('profileBtn').onclick = () => {
    $('pfName').value = state.user.name;
    $('pfCity').value = state.user.city;
    $('pfDiet').value = state.user.diet;
    $('pfBudget').value = state.user.budget;
    $('pfAddress').value = state.user.address;
    renderAllergenChips('pfAllergens', state.user.allergens);
    $('profileModal').classList.remove('hidden');
  };

  $('profileForm').onsubmit = async (e) => {
    e.preventDefault();
    const res = await api('/api/auth/profile', {
      method: 'PUT',
      body: JSON.stringify({
        name: $('pfName').value,
        city: $('pfCity').value,
        diet: $('pfDiet').value,
        budget: Number($('pfBudget').value),
        address: $('pfAddress').value,
        allergens: getSelectedAllergens('pfAllergens'),
      }),
    });
    state.user = res.user;
    updateProfileUI();
    renderSuggestionChips();
    await loadCart();
    $('profileModal').classList.add('hidden');
  };

  $('catalogBtn').onclick = () => {
    $('catalogModal').classList.remove('hidden');
    loadCatalog();
  };
  $('catSearchBtn').onclick = loadCatalog;
  $('catSearch').onkeydown = (e) => { if (e.key === 'Enter') loadCatalog(); };

  $('mcpBtn').onclick = () => {
    $('mcpEndpointUrl').textContent = `${location.origin}/mcp`;
    $('mcpUserToken').textContent = state.token || '';
    $('mcpModal').classList.remove('hidden');
  };

  document.querySelectorAll('.close-modal').forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add('hidden');
  });
  document.querySelectorAll('.modal').forEach((m) => {
    m.onclick = (e) => { if (e.target === m) m.classList.add('hidden'); };
  });

  setupVoice();
  bootstrapSession();
}

init();
