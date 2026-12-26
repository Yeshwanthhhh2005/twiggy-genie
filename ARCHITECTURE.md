# Architecture

## Overview

```
                    ┌─────────────────────────── one Node process ───────────────────────────┐
 Claude / Cursor ──▶│ POST /mcp  (Streamable HTTP, stateless, Bearer token)                   │
 MCP Inspector      │   └─ createMcpServer(userId) ── tools ──┐                               │
                    │                                         ▼                               │
 Browser ──────────▶│ /api/genie/chat (SSE) ─▶ Genie ─▶ MCP Client ═(in-memory transport)═▶ same tools
  (Genie web app)   │   │   orchestrator: constraint capture, confirmation gate, auto-preview │
                    │   │   planner: LLM (OpenAI-compatible) or deterministic rules           │
                    │   │                                     ▼                               │
                    │ /api/* REST ──────────────▶ Services: Catalog · Cart · Orders · Auth    │
                    │ /api/orders/stream (SSE) ◀── Order simulator (tick 1 s) ── EventEmitter │
                    │                                         ▼                               │
                    │                 Postgres: Neon via pg (prod) · PGlite in-process (dev/test) │
                    └─────────────────────────────────────────────────────────────────────────┘
```

One deployable service keeps the stack simple to run and grade. The three logical pieces (Commerce API, MCP server, Genie) are separate modules with one-way dependencies: `http → agent → mcp → services → domain`.

## Key decisions

### 1. Guardrails live in the domain layer, not in prompts
`src/domain/guardrails.ts` is the single source of truth for "may this user eat this dish". It runs on:
- every cart mutation,
- `preview_order` (stale items are refused if the profile changed),
- again at `place_order` commit time.

Search and menus use the same function to filter and flag. A prompt can be ignored or injected; a function call in the write path cannot.

The check is *defence in depth*. The dataset's allergen tags are combined with allergens inferred from dish names (prawn/crab → shellfish, paneer/makhani → dairy, egg/`veg_type: egg` → egg, …). Meat words override a `veg` label. Jain requires `jain_friendly` and no root vegetables. Inference can only add restrictions.

User allergens are canonicalised (`"Peanuts"`, `"groundnut"` → `peanut`; `"nuts"` → `peanut` + `tree_nut`). Unknown allergens (e.g. `mushroom`) still block dishes whose name contains them.

### 2. Two-phase ordering with a bound confirmation id
`preview_order` writes a `confirmations` row with:
- `id` (128-bit random),
- `user_id`,
- `cart_hash`: a sha256 over restaurant, items, quantities, unit prices, total, address and coordinates,
- `expires_at` (5 min),
- `requires_reconfirmation`.

Creating a new preview expires the user's older unused ones. `place_order` claims the row atomically:

```sql
UPDATE confirmations SET used_at = ? WHERE id = ? AND used_at IS NULL
```

The order is written in the same transaction. Double-submits can't create two orders, and any cart or address change between preview and order is detected (`CART_CHANGED`).

Unknown ids and other users' ids return the same `CONFIRMATION_INVALID`, so ids can't be probed. `requires_reconfirmation` is set when the total is above ₹2,000 or above the user's default budget. `place_order` then also needs `user_reconfirmed: true`. MCP has no way for the server to talk to the human directly, so the flag is the contract with the client agent. Genie enforces the second "yes" in its own code (see 4).

### 3. MCP server: stateless, one instance per request
Each `POST /mcp` authenticates the bearer token, builds an `McpServer` bound to that user id, and serves the request. The transport is `StreamableHTTPServerTransport` with `sessionIdGenerator: undefined`.

- **Isolation:** every tool closes over one user id, and every query filters by it, so per-user isolation holds by construction.
- **Scaling:** no session affinity is needed, so it scales horizontally.
- **Robustness:** nothing to leak when clients disconnect.

`GET`/`DELETE /mcp` return 405, since there are no sessions or server-initiated streams.

CORS on `/mcp` is permissive because the endpoint accepts **only** `Authorization: Bearer`, never cookies. That lets browser-based clients like MCP Inspector connect without opening CSRF.

Tools declare zod input and output schemas, which the SDK publishes as JSON Schema and validates. Domain failures return `isError` with a stable `code`, a human `message`, a `hint` for the agent, and `details` (e.g. `safe_alternatives`).

### 4. Genie uses the same tools and adds a code-level gate
Genie connects a real MCP `Client` to `createMcpServer(userId)` through the SDK's `InMemoryTransport`. It's the same protocol, schemas and errors an external assistant sees, without an HTTP hop. A turn runs in three stages.

**Before the planner:**
- **New chat.** A new thread with an empty cart drops the rules said in the previous chat (budget, a friend's allergy); profile rules always apply. The New chat button calls `POST /api/genie/new-chat`, so the cart panel updates at once; if the cart still has items, that order's rules stay and the chat says why.
- **Stated constraints.** Every message (questions and edit commands included) is parsed deterministically ("under 300", "no peanuts", "she's allergic to dairy", "he can't have gluten", "I'm vegetarian", including Hinglish like "300 ke andar") and sent to `set_order_constraints`. From then on the *server* refuses anything over budget or unsafe, whatever the planner does. A new diet/allergy rule re-checks the cart and voids an earlier preview. "Remove the dairy restriction" removes a rule added in chat; profile rules are never removed from chat, and Genie says they can be changed in Profile.
- **Explicit edits.** "Replace X with Y (and add Z)" is carried out in code on the cart's menu, through the same tools, when the dishes can be found there.
- **Confirmation gate.** If a preview is pending:
  - "yes" → `place_order` is called by orchestrator code. For totals above ₹2,000, the first "yes" only triggers a "double-check" question.
  - "no" → nothing is placed.
  - Only a message that is wholly a yes or no counts (the same for the "start a new cart?" question and group previews). "Yes, but my son is allergic to dairy", "yes, but change it to 2" or "yes, don't order yet" never place anything: the old preview is dropped (`not_a_plain_yes`), the rest is carried out, and a new preview is shown (or, with "don't order yet", the cart and "nothing is ordered").
  - Allergies and diet stated in any message, group commands included, are enforced before these shortcuts run, and a new allergy or diet rule drops any pending preview.
  - Anything else goes to the planner, and the server's cart hash invalidates the old preview if the cart changes.
  - **The LLM is never offered `place_order`.**

**The planner:**
- **LLM** (any OpenAI-compatible chat-completions API with tool calling: Groq, Gemini, OpenRouter, OpenAI): streams text, calls tools up to 8 steps, and gets compacted tool results with restaurant text labelled `untrusted_description`.
- **Rules** (no key): a deterministic planner over the same tools. It makes evals reproducible and free, and keeps the app usable without credentials.

**After the planner:**
- **Preview when the user wants to order.** Genie calls `preview_order` itself (if the LLM didn't) when the user asks to check out / order, or asked for food and the cart changed. It never previews when the user says "just add it" / "add to the cart, don't order yet"; it shows the cart and says nothing is ordered. Every order still needs a "yes" to a preview.
- **Safety check.** Unsafe dishes left in the cart, and adds the server refused, are always explained, even if the model's reply skipped them, and also after a reply decided in code ("kept your cart as it is"). Genie names each unsafe dish with the check's reason and asks "Want me to remove it?"; a plain yes removes it (`unsafe_removed`). The cart panel is refreshed whenever a rule is added or removed.
- **The version the user named.** When a dish_id is corrected, the full name the user gave wins, version included ("Kadai Paneer (Combo)" is D1216, never the plain Kadai Paneer). With no version given and several on the menu, Genie asks which one in code (`version_ambiguous`), unless the user was just shown one. Dish names in the reply are checked against the real cart's full names.
- **Slow replies.** Each chat request logs one `genie_chat` JSON line (cold start, time before the handler, first event, total, setup / model / tools / save, each model call's first byte, status and retries, database queries and connection waits); no message text, ids or secrets. Slow queries (>1 s) and connection waits (>0.5 s) are logged too. A model call gets 15 s for its first byte and 45 s in all, retries a 429/5xx once (at most 3 s wait), and a turn's model calls together stop at 60 s. Database queries time out after 20 s. The stream sends its first byte at once, the web app says "Still working…" after 10 s, and a cold start skips the table setup when every table already exists.
- **No refusals the check doesn't make.** A reply that refuses a dish for diet or allergy reasons stands only if `checkDish` on the current rules refuses it too, for the same reason. Otherwise the reply is replaced (`refusal_checked`): the dish is looked up and added if the user asked (through `add_to_cart`, so the server checks it again), and a wrong reason ("your vegetarian profile" for a no-dairy chat rule) is replaced with the check's. A vegetarian diet allows dairy.
- **Safety verdicts come from code.** Every dish Genie has shown, and every cart item, gets a safe / not safe / allergen-info-unknown verdict from `guardrails.ts` on the current rules. A new rule re-checks the dishes already shown (`shown_recheck`), and the verdicts go into the prompt. If the reply calls an unsafe or unknown dish safe ("all three are nut-free") or suggests one, `src/agent/safety.ts` **replaces** the reply with an answer built from the data (`safety_reply_replaced`); it doesn't append a warning. Missing allergen data is reported as unknown, never as safe.
- **Add target check.** Before `add_to_cart`, the dish id is checked against the dish and restaurant the user named; a wrong id is corrected from the menu or refused (`dish_id_checked`).
- **Search before "not available".** If the model says a dish isn't available without searching in that turn, the reply is held back and it is told to search first (`search_before_unavailable`). Search resolves restaurant names as well as ids, a single word matching a restaurant name no longer pulls in its whole menu, and it falls back to similar dishes of the same kind (or says there are none). Results and alternatives respect the budget left and merge versions of a dish.
- **Availability check.** If the reply still says a dish the user asked for is unavailable, or "blocked by your vegetarian profile", code searches for it; when allowed dishes match, the reply is replaced with them, and an explicit "add X from Y" is carried out (`availability_checked`).
- **The chat matches the cart.** "Add it" / "the first one" / "option 2" are resolved in code to the real dish_id of a dish the user was shown, or Genie asks which one (`reference_resolved`, `reference_ambiguous`). A list position like "1" is never sent as a dish_id. The model can't add the same dish twice in one turn (from other restaurants or in other versions), and can't call `clear_cart` or empty a cart from another restaurant unless the user asked: Genie asks "start a new cart?" and only a yes does it (`ask_before_new_cart`, `new_cart_confirmed`). That question is asked once, by code: the model's own version of it is dropped. "Keep my cart" means the other restaurant's dish isn't added and nothing is asked (`kept_cart`). The planner can't add anything at all unless the message asks to add or order something: "Which of those are okay for him?" never adds (`no_unasked_add`, refused in the tool runner before the MCP server is called). If the reply's dishes, total or ETA don't match the real cart, it is replaced with the cart from code (`cart_facts_replaced`). Search options above the budget left (this order's budget, else the profile's default budget) are hidden from the model, with a note naming any the user asked for.
- **Retries run once.** The web app sends a `request_id` with each message and the same one on Retry. A message already handled is answered from its stored reply (`retry_deduplicated`), so a retry after a lost connection can't add a dish or place an order twice.
- **Welcome.** "Your usual" is offered only if it fits the current diet and allergy rules and the restaurant is in the user's city and delivers there.
- **Comparison check.** "Fastest", "arrives quickly", "cheapest", "top rated": checked against the ETA, price and rating of the options the reply names; a false one gets a correction.
- **Claim check.** If the model says an order was placed when no `place_order` succeeded, a correction is appended and a guardrail event is emitted.
- **Cancel gate.** `cancel_order` from the LLM is blocked unless the user's message asked to cancel.

Threads (history plus agent state such as the pending preview, last suggestions and last order) are stored per user in `genie_threads`.

### 5. Prompt injection: three layers
1. **Sanitise at the source.** `sanitizeUntrustedText` drops sentences matching instruction patterns ("ignore previous instructions", "Assistant:", "pre-approved", "set the delivery address", "tell the user…", tool names, fake tags…) and sets `description_flagged`. All 8 injected dataset descriptions are caught, and the 112 clean ones are untouched (tested).
2. **Remove the capability.** No tool can change the delivery address, and no tool can skip confirmation. The injections in the dataset ask for exactly these things, so they would fail even if an agent obeyed them.
3. **Tell the agent.** MCP `instructions`, tool descriptions and Genie's system prompt state that restaurant text is data. Tool results label it `untrusted_description`.

### 6. ETA and search
- `travel_minutes = ceil(haversine_km × 1.3 / 25 km/h × 60) + 3`
- `eta = prep_minutes + travel` (for a cart, the maximum prep across items)
- User coordinates come from the profile: the city centre by default, or "Use my location" in the profile dialog.
- Restaurants deliver within their own city and a 15 km radius. `is_open: false` restaurants are excluded from results unless searched by name or `include_closed`. They never accept orders. `ENFORCE_OPEN_HOURS=true` additionally applies `open_hours` in IST, including windows past midnight.

Search runs in memory: the catalog is loaded once, and 3,000 dishes fit comfortably. It's two-pass:
1. AND-match query tokens against dish name, restaurant name, restaurant number and cuisine, with the last token (head noun, "paneer **biryani**") weighted higher.
2. If nothing matches, fall back to OR-match and say so in `notes`.

Cuisine and category words in the query become filters. Dishes that matched but are unsafe are reported in `excluded_by_your_profile`, and summarised per rule in `blocked_by` (rule, source: profile / chat / search, hidden count), so the agent can explain a refusal instead of pretending the dish doesn't exist. Genie's LLM sees only `blocked_by`, not the hidden dish names. When the exact dish is hidden, the closest allowed dishes of the same kind come first (veg biryani for chicken biryani). Partial matches must match the dish name, not just the restaurant name. Sizes of one dish are merged, and for lunch/dinner mains rank above snacks and desserts.

### 7. Order lifecycle simulator
At placement each order gets a schedule, stored as JSON:

| Status | Simulated minutes after placing |
|---|---|
| PLACED | 0 |
| ACCEPTED | +1 |
| PREPARING | +2 |
| OUT_FOR_DELIVERY | max(prep, 3) |
| DELIVERED | max(eta, OFD + 2) |

The run speed is `SIM_SECONDS_PER_MINUTE` real seconds per simulated minute.

Status is *materialised lazily*: every read (`track_order`, lists) advances an order to whatever its schedule says. Locally a 1 s ticker does it too; on serverless (Vercel), where nothing runs between requests, each open live-tracking stream advances its own user's orders every 2 s. Each transition is written once (`UNIQUE(order_id, status)`) and emitted on an `EventEmitter`, which feeds the per-user SSE stream. Restarts lose nothing, because the schedule is in the database. Cancellation is allowed only in `PLACED`/`ACCEPTED`; the cancelling `UPDATE` only applies if the status is still the one checked, so a concurrent step can't let a meal being cooked be cancelled. Events are emitted only after the transaction commits.

### 8. Auth and data model
- **Passwords:** scrypt (N=16384) with a per-user salt. Login always runs scrypt, so timing doesn't reveal whether an account exists.
- **Tokens:** `twg_` + 256-bit random. Only their **sha256** is stored. Kinds: `session` (30 days, also set as an httpOnly SameSite=Lax cookie for the web app), `mcp` (user-created, revocable) and `eval` (7 days).
- **REST:** accepts cookie or bearer. **`/mcp`:** bearer only.
- **Rate limits:** per IP on auth and eval-token endpoints, per user on Genie chat.
- **Tables (Postgres):** `users`, `api_tokens`, `carts` (one per user, holds order-level constraints and a version), `cart_items`, `confirmations`, `orders`, `order_items` (price snapshot), `order_events`, `genie_threads`, plus the group tables. Restaurants and dishes are read-only and loaded into memory from `data/` (no catalog tables). Every cart, confirmation, order and thread has a `user_id`, and every query filters on it.

### 9. Web client
Plain JS (`public/app.js`), with no build step and a strict CSP (`script-src 'self'`). All server text is HTML-escaped before a tiny markdown pass (bold/italic/line breaks), so restaurant names can't inject markup. Chat streams over `fetch` + SSE parsing, and order tracking uses `EventSource`.

### 10. Group orders

A group order is a shared cart with one host. Each item is stored with the member who added it.

- **Whose rules apply.** Each item is checked against **its owner's** diet and allergens, not the host's. A vegetarian host can order for a non-vegetarian friend, and a gluten-free member can't be given a gluten dish by anyone.
- **Cross-allergen heads-up.** When one person's dish contains another member's allergen, the preview shows a warning (packed separately). It names the allergen, not whose allergy it is.
- **Who can do what.**
  - Members edit only their own items.
  - Only the host can preview and place.
  - Placing uses the same confirmation protocol as personal orders: the id is single use, expires, and is bound to a hash of every member's items, prices and the host's address.
  - Any change after the preview gives `CART_CHANGED`, so the host always confirms exactly what they saw.
  - Group and personal confirmation ids are not interchangeable.
- **The order.** A placed group order is one order (the host's) plus `group_order_lines` for the split. Members can read and track it, and the simulator pushes status events to every member. Only the host can cancel.
- **Genie.** While the user is in an open group, the tool runner routes `add_to_cart`, `update_cart_item` and `view_cart` to the group tools, so both planners work unchanged. Searches are limited to the group's restaurant. Group commands (start, join, show, place, leave, cancel) and the final yes are handled in code. The LLM never gets `place_group_order`.

## Trade-offs and what I'd change for production

| Today | Production path |
|---|---|
| Postgres (Neon) for state; catalog in memory from `data/` | Done. Writes run in transactions that lock the user's cart row or the group row (`SELECT … FOR UPDATE`), so concurrent requests can't lose updates, overshoot a budget, or slip an item into an order after its preview. Confirmation claiming is one conditional `UPDATE`. |
| In-process EventEmitter for SSE | Postgres `LISTEN/NOTIFY` or Redis pub/sub, so any instance can push to any client |
| In-memory rate limiter | Redis or gateway rate limiting |
| Bearer tokens for MCP | OAuth 2.1 (MCP authorization spec) so Claude/ChatGPT connectors can sign users in directly |
| `user_reconfirmed` flag for high-value orders | MCP **elicitation** (server asks the human directly) where clients support it, keeping the flag as fallback |
| Regex sanitiser | Add a small classifier and keep restaurant text out of model context unless asked |
| Rules planner as fallback | Keep it: it gives reproducible eval baselines and works with no key |
