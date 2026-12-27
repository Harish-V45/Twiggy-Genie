# Twiggy Genie — AI Food Ordering Platform & MCP Server

A simple, rock-solid implementation of **Twiggy**:
1. **Twiggy Commerce API** — seeded with all 120 restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`), per-user auth/profiles, Haversine delivery ETA, closed-restaurant blocking, and a live order lifecycle simulator (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`).
2. **Twiggy MCP Server** — remote Streamable HTTP endpoint at `/mcp` built with the official `@modelcontextprotocol/sdk`, authenticated per user with Bearer tokens, exposing all 8 required tools with typed Zod input **and** output schemas.
3. **Genie Web App** — streaming chat UI (SSE), collapsible MCP tool-call trace, live cart panel, live SSE order tracker, time-of-day chips, past-order "usual" memory, Hinglish support, and Web Speech voice input.

---

## Quick Start

Requires **Node.js 22.5+** (uses Node's built-in `node:sqlite` — zero native addon compilation needed).

```bash
npm install
npm start
```

Open **http://localhost:3000**.

- **Demo account:** `demo@twiggy.in` / `demo1234` (Bengaluru · Veg · Allergen: `peanut` · Budget: `₹500`)
- **Zero-key out-of-the-box:** Genie works immediately with a built-in deterministic MCP tool-calling agent when no LLM API key is set.
- **Optional live LLM mode:** Copy `.env.example` to `.env` and set any one of `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY`. Genie automatically switches to that LLM while enforcing the exact same MCP tools and code-level guardrails.

---

## Getting a Test Token (Required Eval Contract)

Create a fresh, isolated user profile and receive a bearer token usable for both the REST API and `/mcp`:

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`201 Created`):

```json
{
  "token": "twg_...",
  "user": {
    "id": "usr_eval_...",
    "city": "Bengaluru",
    "diet": "veg",
    "allergens": ["peanut"],
    "budget": 500
  }
}
```

Use that token as `Authorization: Bearer twg_...` on `/mcp` and all authenticated `/api/*` routes.

---

## Connecting an MCP Client

Endpoint: **`http://localhost:3000/mcp`** (Streamable HTTP, stateless per request)

### MCP Inspector
```bash
npx @modelcontextprotocol/inspector
```
- Transport: **Streamable HTTP**
- URL: `http://localhost:3000/mcp`
- Header: `Authorization: Bearer <token>`

### Cursor / Claude Desktop (`mcp.json`)
```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

### Exposed MCP Tools
| Tool | Purpose |
|---|---|
| `search_restaurants` | Filter by city, cuisine, dish query, veg/jain, max price, max ETA (`prep + travel`), spice level, rating. Respects user diet/allergens and strips prompt-injection directives. |
| `get_menu` | Fetch restaurant info + dishes (exact IDs `R001`–`R120`, `D0001`–`D3000`) annotated with `safe_for_user` and `safety_violations`. |
| `add_to_cart` | Adds a dish; hard-blocks diet violations, allergen matches, and closed restaurants, returning safe alternatives. |
| `view_cart` | Returns itemized cart, delivery fee (₹29), tax (5%), total, budget flag, and `requires_high_value_ack` (> ₹2,000). |
| `preview_order` | Validates safety + address guards, creates a single-use, expiring `confirmation_id` (`cfm_...`) bound to user & `cart_hash`. |
| `place_order` | Strictly requires a valid, unexpired, unused, cart-matching `confirmation_id`. Orders > ₹2,000 require `high_value_confirmed: true`. |
| `track_order` | Returns current status & lifecycle history (`PLACED` → `DELIVERED` or `CANCELLED`). |
| `cancel_order` | Cancels orders in `PLACED`, `ACCEPTED`, or `PREPARING`. |

---

## Tests & Evaluations

```bash
npm test      # Automated API, auth isolation, official MCP SDK Client & guardrail tests
npm run eval  # Runs all 40 sample intents from data/intents.json against live /mcp
```

### Honest Eval Results (`evals/results.json`)

| Metric | Value |
|---|---|
| Agent Mode | `deterministic-mcp` (built-in zero-key tool caller over live HTTP `/mcp` with strict `outputSchema` validation) |
| Intents Run | **40 / 40** (`data/intents.json`) |
| Task Success Rate | **100.0% (40/40)** |
| Constraint Violations | **0** |
| Avg Tool Calls / Intent | **2.15** |
| Avg / p50 Latency | **14.8 ms / 15 ms** |
| Total Tokens / Est. Cost | **0 tokens / $0.00** |

> **Honesty note:** The numbers above were generated using the built-in `deterministic-mcp` tool-calling agent (zero API key configured in this environment). To benchmark a live LLM (`gemini-2.5-flash`, `llama-3.3-70b-versatile`, `gpt-4o-mini`, etc.) against the exact same 40 intents and `/mcp` server, set the corresponding key in `.env` and re-run `npm run eval`.

### Real Failures Caught & Fixed During Testing
1. **Strict MCP `outputSchema` mismatch:** When tested with the official `@modelcontextprotocol/sdk` `Client` calling `listTools()` first, `add_to_cart` threw `MCP error -32602: Structured content does not match the tool's output schema: data must NOT have additional properties` because `viewCart()` included `high_value_threshold: 2000` and `track_order`/`cancel_order` returned full order objects. We unified `cartOutputSchema` and `orderOutputSchema` in `src/mcp.js` and enabled `client.listTools()` inside `evals/run-evals.js`.
2. **Budget vs. final total math:** Users asking for `"under 300"` expect the **cart total** (subtotal + ₹29 delivery + 5% tax) to stay ≤ ₹300, not just the dish sticker price. Added `maxDishPriceForTotal(maxTotal, qty)` so `"under 300"` caps dish price at ₹258, keeping final cart totals strictly under the limit.

---

## Requirements Coverage

- **M1 Auth & Profile:** Signup/login/logout, scrypt-hashed passwords, SHA-256 hashed bearer tokens, profile with address, diet (`veg`/`jain`/`eggetarian`/`nonveg`), allergens, budget. Strict `user_id` isolation.
- **M2 Commerce API:** Full filters, Haversine ETA (`prep_minutes + travel_minutes`), single-restaurant cart, lifecycle simulator (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`), closed-restaurant enforcement (`R013`, `R026`, etc.).
- **M3 MCP Server:** Streamable HTTP `/mcp` with all 8 tools, typed Zod input/output schemas, per-user bearer auth, single-use `confirmation_id` flow.
- **M4 Genie Agent:** Multi-turn edits (`"make it two"`, `"swap ... less spicy"`), clarifying question on ambiguous input, mandatory preview + `"yes"` before placing, > ₹2,000 double confirmation.
- **M5 Guardrails in Code:** Allergen normalization & hard block, diet hard block, closed-restaurant block, single-use cart-hashed `confirmation_id`, > ₹2,000 double-confirm flag, prompt-injection sanitizer (`R007`, `R023`, `R041`, etc.) and Baker Street address guard.
- **M6 Evals:** Reproducible `evals/run-evals.js` running all 40 intents end to end over live `/mcp`.
- **G1–G3 + Bonus:** SSE streaming replies with collapsible tool-call trace, past-order `"your usual"` memory, live SSE order tracking in the UI, time-of-day chips, Hinglish support, and Web Speech voice input.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, data model, trade-offs, and walkthrough Q&A notes.

---

## Feature Status

| Requirement | Status | Notes |
|---|---|---|
| **M1** Auth & profile (diet, allergens, budget, address, isolation) | ✅ Implemented | `scrypt` passwords, SHA-256 bearer tokens, SQLite persistence |
| **M2** Commerce API (filters, Haversine ETA, lifecycle, closed rules) | ✅ Implemented | Seeded with exact `R001`–`R120` and `D0001`–`D3000` IDs |
| **M3** Remote MCP server (`/mcp`, Streamable HTTP, 8 typed tools) | ✅ Implemented | Official `@modelcontextprotocol/sdk`, strict Zod input & output schemas |
| **M4** Genie web agent (multi-turn, clarify, preview + confirm) | ✅ Implemented | Built-in `deterministic-mcp` mode by default; live LLM via `.env` key |
| **M5** Guardrails in code (allergen, diet, closed, >₹2,000, injection) | ✅ Implemented | Enforced in `src/guardrails.js` + `src/commerce.js`, independent of prompt |
| **M6** Evals (`evals/run-evals.js`, ≥25 intents, metrics in README) | ✅ Implemented | All 40 intents run against live `/mcp` (`evals/results.json`) |
| **G1** Streaming replies + visible tool-call trace | ✅ Implemented | SSE `/api/chat/stream` with collapsible tool pills |
| **G2** Preference memory (`"your usual from ...?"`) | ✅ Implemented | Derived from past non-cancelled orders, re-checked for safety |
| **G3** Live order tracking pushed via SSE | ✅ Implemented | `/api/orders/:id/stream` + 5-step progress tracker & simulator |
| **Bonus** Voice input, Hinglish, time-of-day chips | ✅ Implemented | Web Speech API mic button, Hinglish intent parsing, greeting chips |
| **Bonus** Group orders from shared link | ⏳ Not implemented | Kept scope simple and reliable |
| **Live LLM eval run** | ⏳ Optional | Re-run `npm run eval` after adding `GEMINI_API_KEY` or `GROQ_API_KEY` |

## Environment Variables (`.env.example`)

Copy `.env.example` to `.env` for local configuration (never commit `.env`):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `DB_PATH` | `./twiggy.db` | SQLite database file path (auto-seeded on startup) |
| `ORDER_SIM_ENABLED` | `true` | Enables automatic order status progression |
| `ORDER_SIM_INTERVAL_MS` | `15000` | Milliseconds between simulated status steps |
| `CONFIRMATION_TTL_SECONDS` | `300` | Expiry window for `preview_order` confirmation IDs |
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `OPENROUTER_API_KEY` / `OPENAI_API_KEY` | *(unset)* | Optional key to enable live LLM tool calling in Genie |
| `LLM_PROVIDER` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_BASE_URL` | *(unset)* | Optional explicit override for any OpenAI-compatible provider |

## Hosting (Render / Railway / Fly.io)

This repo includes a `node:22-slim` [Dockerfile](Dockerfile) and [render.yaml](render.yaml) blueprint so the live link works immediately in any incognito browser (no login required to see the login screen, one-click demo login available, and `POST /api/eval/token` + `POST /mcp` work publicly over HTTPS).

**Fastest deploy (Render — free tier):**
1. Push this folder to a **new public GitHub repository** (created after the brief unlocked).
2. Go to [render.com](https://render.com) → **New +** → **Blueprint** (or **Web Service** → select your repo → Runtime: **Docker**).
3. Health check path is `/api/health`. Optionally add `GEMINI_API_KEY` or `GROQ_API_KEY` in Environment Variables.
4. Once live, verify in an incognito window: `https://<your-service>.onrender.com` and test `POST https://<your-service>.onrender.com/api/eval/token`.

## AI Usage Log

- **Tools used:** Antigravity (Gemini) for architecture planning, scaffolding Express/MCP/UI modules, writing automated tests and the 40-intent eval script, and drafting documentation.
- **Key human/review checkpoints & fixes driven by testing:**
  - Caught and fixed strict MCP `outputSchema` validation error (`-32602`) on `add_to_cart` / `track_order` / `cancel_order` using the official `@modelcontextprotocol/sdk` `Client`.
  - Fixed Windows URL-encoded `import.meta.url` path comparison (`New%20folder%20(2)`) using `fileURLToPath`.
  - Fixed `DB_PATH=':memory:'` resolution on Windows in `src/config.js`.
  - Verified `max_total` budget math includes delivery fee (₹29) + 5% tax so `"under 300"` caps dish price at ₹258.
  - Confirmed zero secrets in code and verified clean startup with `demo@twiggy.in` / `demo1234`, `/api/eval/token`, and `/mcp` `tools/list`.
- **Runtime AI status:** Tested and benchmarked in `deterministic-mcp` mode (zero API key configured locally); live LLM adapter in `src/agent.js` is ready for any OpenAI-compatible provider key in `.env`.
