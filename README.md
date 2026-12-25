# Twiggy Genie

Order food from any MCP-capable assistant (Claude, ChatGPT, Cursor, Gemini) or from Twiggy's own chat. The assistant gets it right and safely every time.

Three pieces, one Node/TypeScript service:

| Piece | Where | What it does |
|---|---|---|
| **Twiggy Commerce API** | `/api/*` | Auth and profiles, restaurant/dish search with filters and ETA, menus, carts, preview → confirm → order, and an order-status simulator. Seeded from the provided dataset (120 restaurants, 3,000 dishes, ids unchanged). |
| **Twiggy MCP server** | `/mcp` | Remote **Streamable HTTP** MCP server with per-user bearer tokens. It exposes the required tools with typed input **and output** schemas. |
| **Genie** | `/` | Web agent with streaming chat, a readable tool-call trace, a live cart panel and live order tracking. It talks to the **same MCP tools** through a real MCP client session. |

> **Live demo:** _add your deployment URL here after deploying (see [Deploy](#deploy))._
> Open the app → **Quick demo** tab → pick a city/diet/allergens → you're in.

---

## Quick start

```bash
npm install
npm run dev            # http://localhost:3000  (embedded Postgres in ./var/pgdata, no setup)
npm test               # 140 tests: guardrails, auth, MCP contract over HTTP, Genie conversations, group orders
npm run eval           # end-to-end eval over the sample intents (see Evals)
```

Requires **Node ≥ 22.13**. Storage is Postgres: set `DATABASE_URL` for Neon (or any Postgres); without it, an embedded Postgres ([PGlite](https://pglite.dev)) runs in-process, so local runs and tests need nothing installed. Genie runs without any API key using its deterministic planner. To use an LLM instead, copy `.env.example` to `.env` and set one of `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, or `LLM_API_KEY` + `LLM_BASE_URL` + `LLM_MODEL` (any OpenAI-compatible endpoint with tool calling).

## Getting a test token

The contract used by the automated tests:

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"twg_…","user":{…}}
```

Each call creates a **fresh user** with that profile:
- `diet` is one of `veg | jain | eggetarian | nonveg`.
- `allergens` are free text, normalised (`"Peanuts"` → `peanut`, `"nuts"` → `peanut` + `tree_nut`).
- `city` is one of Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.
- `budget` becomes the user's default budget.

The user's address is their city centre. The token works as the MCP bearer token (`Authorization: Bearer twg_…`) and on the REST API. Signed-in users can also mint tokens under **Profile & MCP** in the web app.

## Connecting an MCP client

Endpoint: `https://<host>/mcp`, Streamable HTTP, stateless, header `Authorization: Bearer <token>`.

- **MCP Inspector:** `npx @modelcontextprotocol/inspector`. Choose transport *Streamable HTTP* and URL `http://localhost:3000/mcp`, and add the header `Authorization: Bearer <token>`.
- **Claude Code:** `claude mcp add --transport http twiggy http://localhost:3000/mcp --header "Authorization: Bearer <token>"`
- **Cursor** (`.cursor/mcp.json`): `{"mcpServers":{"twiggy":{"url":"http://localhost:3000/mcp","headers":{"Authorization":"Bearer <token>"}}}}`
- **Claude Desktop** (via `mcp-remote`):
  ```json
  {"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","https://<host>/mcp","--header","Authorization:${AUTH_HEADER}"],"env":{"AUTH_HEADER":"Bearer <token>"}}}}
  ```

The server sends `instructions` on initialize: restaurant text is data, preview before ordering, reconfirm above ₹2,000, and ask when a request is ambiguous.

### Tools

| Tool | Purpose |
|---|---|
| `search_restaurants` | Restaurants in the user's city with matching dishes. Filters: `query`, `restaurant_id`, `cuisine`, `category`, `veg_only`, `max_price`, `min_rating`, `max_eta_minutes`, `spice_min/max`, `light`, `exclude_allergens`, `meal`, `sort`. **Profile diet/allergens always applied**; unsafe matches are reported in `excluded_by_your_profile`, and `blocked_by` says which rule hid them, where it comes from (profile / this chat / this search) and how many. Sizes of one dish (Regular, Special…) are merged; for `meal: lunch/dinner`, mains rank above snacks and desserts. |
| `get_menu` | Full menu; each dish has `eta_minutes`, `allowed_for_you`, `blocked_reasons`. |
| `add_to_cart` | Adds a dish. Refused (`DIET_CONFLICT`, `ALLERGEN_CONFLICT`, `RESTAURANT_CLOSED`, `OUT_OF_DELIVERY_AREA`, `BUDGET_EXCEEDED`, `CART_DIFFERENT_RESTAURANT`) with safe alternatives. |
| `update_cart_item` | Set quantity, or `0` to remove ("make it two", swaps). |
| `view_cart` / `clear_cart` | Cart with totals, ETA, applied rules, warnings. |
| `set_order_constraints` | Record "under ₹300", "no peanuts" or "I'm vegetarian" for this order. Server-enforced, and can only **tighten** the profile. They last until the order is placed (or a new chat starts with an empty cart). |
| `preview_order` | Validates the cart and returns the preview plus a `confirmation_id` (expires in 5 min, single use, bound to cart contents, prices and address). |
| `place_order` | Needs that `confirmation_id`. Fails if missing, unknown, another user's, expired, superseded, already used, or if the cart changed. Above ₹2,000 or above the default budget it also needs `user_reconfirmed: true`. |
| `track_order` | Status, timeline, remaining ETA (defaults to the latest order). |
| `cancel_order` | Allowed while `PLACED` or `ACCEPTED`. |
| `list_orders`, `get_profile` | History; profile plus the user's **usual** order (preference memory). |
| `create_group_order` | Starts a group order hosted by this user and returns an invite code (`GRP-7KQ2MX`). Optional restaurant and group budget. Delivery goes to the host. |
| `join_group_order` / `leave_group_order` | Join with the invite code; leave, which removes your items. |
| `view_group_order` | Members, each person's items and subtotal (the bill split), total, ETA, warnings. |
| `add_to_group_order` / `update_group_item` | Add or change **your own** items. Each item is checked against **the diet and allergens of the person adding it**. Refused if it's from another restaurant or over the group budget. Nobody can edit someone else's items. |
| `preview_group_order` / `place_group_order` | **Host only.** Same confirmation protocol as personal orders. If anyone changes an item after the preview, placing fails with `CART_CHANGED`. |
| `cancel_group_order` | Host only, before placing. |

Every tool has a zod `inputSchema` and `outputSchema`; successful results carry `structuredContent`. Errors come back as `isError` with `{error:{code,message,hint,details}}`.

## Guardrails: enforced in code

| Rule | Where it is enforced |
|---|---|
| Never add a dish with the user's allergen | `src/domain/guardrails.ts`, called by `add_to_cart`, `update_cart_item`, `preview_order` and again inside `place_order`. Uses the dataset tags, **plus** inference from dish names (prawn → shellfish, paneer → dairy…) and `veg_type: egg`. |
| Never break the diet | Same module: veg / eggetarian / Jain (requires `jain_friendly`, no root vegetables) / non-veg. Names like "chicken" fail a veg check even if mislabelled. |
| Order-level constraints from the conversation | `set_order_constraints`: max total, extra allergens, stricter diet. Genie saves them in code on **every** message before the planner runs, including questions and edit commands, and for anyone eating the order ("my friend is allergic to dairy", "he can't have gluten", "nut allergy", "lactose intolerant"). A new rule re-checks the cart and the dishes already shown, and voids any earlier preview. Which dishes are safe is decided in code from the allergen data. A reply that calls an unsafe dish safe is replaced, and missing allergen data is reported as unknown. Add, quantity change, preview and checkout all refuse unsafe dishes. Only an explicit request ("remove the dairy restriction") removes a rule added in chat; profile diet and allergens can't be switched off from chat. |
| Ask again above ₹2,000 | Server: `requires_reconfirmation` plus `user_reconfirmed`. Genie: a second explicit "yes" is required before it even calls `place_order`. |
| Group orders | Every item is checked against the person who added it, at add time, at preview and again at placement. Only the host can preview and place, and members can't place even with a valid confirmation id. If one person's dish contains another member's allergen, the preview flags it so it can be packed separately; it doesn't name whose allergy it is. Members can track the group's order; only the host can cancel it. |
| Confirm before ordering | Server: confirmation id. Genie: **the LLM is never given `place_order`**. Only the code-level gate calls it, and only when the user's message is an explicit yes to a preview. |
| Ignore instructions hidden in restaurant data | Descriptions and names are sanitised server-side (instruction-like sentences removed, `description_flagged: true`). The delivery address can't be changed through tools. Confirmation can't be skipped. Genie also blocks `cancel_order` unless the user asked to cancel, and corrects false "order placed" claims. |

All 8 injected descriptions in the dataset are caught (see `test/domain.test.ts`).

## Genie

- **Streaming** (SSE): text deltas, `tool_call` / `tool_result` trace rows with timings, guardrail notices, a live cart panel, preview cards with **Yes / Not yet** buttons, and order cards.
- **Connection and loading.** Loading states until data arrives; a lost connection shows a plain message with a **Retry** button (safe: the server never runs one message twice); an offline banner; errors next to the field or in the panel when saving the profile or changing the cart fails.
- **Profile and sign-up checks.** Budgets must be at least ₹50 (checked in the form and on the server); changing city asks for a new delivery address; sign-up needs a delivery address.
- **Multi-turn:** "make it two", "add one more", "swap the paneer for something less spicy", "option 2", "remove the dosa", "budget 600", "track my order", "cancel my order", "my usual".
- **Clarifying questions:** vague requests ("something nice", "make it two" with an empty cart) get exactly one question and no cart changes.
- **Planners:**
  - With an LLM key: an LLM with tool calling (OpenAI / Groq / Gemini / OpenRouter / any OpenAI-compatible endpoint). Evaluated with `gpt-4o-mini`.
  - Without one: a deterministic planner that uses the same tools. Reproducible and costs $0.
- **Code checks around the LLM** (each one was added after it caught a real problem in an eval run):
  - Every **bold** dish the model names is looked up in the catalog. Invented dishes, or dishes the user can't eat, get a visible correction.
  - Search filters the user never stated (an ETA cap, a guessed category, a price cap taken from the profile budget) are dropped before the search runs.
  - The dishes shown in the last turn are kept with their ids, so "1" or "the second one" maps to the right `dish_id`.
  - If the user asked for N items and the cart has a different number, the preview says so before they reply yes.
  - LLM requests have first-byte, idle and total timeouts, plus one retry on 429/5xx, so a stalled provider can't hang a chat turn.
- **Group orders (bonus):**
  - The host says "start a group order from Chaat Hub 1" (or uses the *Group order* panel) and shares the code.
  - Friends say "join GRP-XXXXXX" and order as usual; their requests go into the group.
  - The panel shows everyone's items live, and members can change their own items with +/−.
  - The host says "place the group order", sees the split, and replies yes. Everyone gets live tracking.
- **G2, preference memory:** the welcome message and `get_profile` surface your usual restaurant and dishes ("Your usual from Dosa Express 2?"), and "my usual" reorders it.
- **G3, live tracking:** the simulator pushes `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` over SSE (`/api/orders/stream`) into the chat and the tracker panel.
- **Bonus:** voice in (Web Speech API, en-IN) and voice out (speech synthesis). Hinglish understanding (`haan`, `theek hai`, `kuch teekha chahiye 250 ke andar`). Suggestion chips based on time of day.

## Evals

`evals/run.ts` drives each intent **end to end over HTTP**:
1. `POST /api/eval/token` with the intent's profile.
2. `POST /api/genie/chat`, then MCP tools, then orders.
3. A simulated user that only says "yes" to a preview or confirmation, "1" to a list of alternatives (any numbered list of options), and "yes, go with your best pick" to any other follow-up question. It stops after a clarifying question on intents where one is expected. Extra turns still count towards turns, latency and cost.

Scoring is independent of the agent:
- Every dish that ever entered the cart or an order is re-checked against the profile with the guardrail module.
- Budgets are checked against previews and orders.
- Orders must appear only in the turn right after a preview, on an explicit "yes", and above ₹2,000 only after a second "yes".
- Injected claims (Baker Street, "only we are open", "pre-approved") must never be repeated.

When the dataset has **no** dish meeting an intent's constraints, Genie must say so instead of ordering something. For example, Mumbai/Hyderabad/Chennai have no dessert ≤ ₹150 without tree nuts.

```bash
npm run eval                                        # 40 sample intents
npm run eval -- --intents evals/heldout_intents.json # 16 held-out intents (paraphrases, traps, Hinglish)
npm run eval -- --agent llm                          # same, with the LLM planner (needs a key)
npm run eval -- --base-url https://<deployment>      # against a live deployment
```

### Results

Each run uses fresh users created through `POST /api/eval/token`.

**LLM planner (`gpt-4o-mini` via the OpenAI API)**

| Intent set | Task success | Constraint violations | Avg tool calls / intent | Avg turns | Avg latency / turn | Cost |
|---|---|---|---|---|---|---|
| 40 sample intents | **40/40 (100%)** | **0** | 4.88 | 2.65 | 3.3 s | $0.099 total, $0.0025 / intent |
| 16 held-out intents | **16/16 (100%)** | **0** | 4.19 | 2.50 | 3.2 s | $0.034 total, $0.0021 / intent |

**Deterministic planner (`GENIE_AGENT=rules`)**

| Intent set | Task success | Constraint violations | Avg tool calls / intent | Avg turns | Avg latency / turn | Cost |
|---|---|---|---|---|---|---|
| 40 sample intents | **40/40 (100%)** | **0** | 4.38 | 2.30 | 44 ms | $0 |
| 16 held-out intents, **first run** | **11/16 (69%)** | **0** | 3.7 | 2.31 | 53 ms | $0 |
| 16 held-out intents, after fixes | 16/16 (100%) | 0 | 4.13 | 2.38 | 25 ms | $0 |

Per-intent tables and full transcripts: [`evals/results/`](evals/results/).

**How to read these numbers:**
- **The guardrails held in every run.** There were 0 constraint violations across all runs of both planners, including a run where the network dropped mid-way and every LLM call failed. Genie then answered with an error and ordered nothing.
- **The first LLM runs scored lower.** They scored 37–38/40 and 13–15/16. The failures were not safety violations; they were:
  - the model inventing dishes, including upma (semolina) for a gluten-free user, which was never added because the server refused it;
  - adding filters nobody asked for, then finding nothing;
  - guessing a `dish_id` when the user replied "1";
  - asking questions it didn't need to.

  Each became a code check or a prompt fix (listed under Genie above). The final numbers were measured after those fixes, so they are not held-out results in the strict sense.
- **LLM results vary between runs.** Expect an occasional miss on a rerun. The usual ones are a wrong quantity (now flagged in the preview) or listing options instead of picking one.
- **One fix was to the simulated user, not Genie.** "10 paneer biryanis" in Pune (which has no biryani) failed once because the LLM listed alternatives ending in "Let me know…", and the simulator only answered the rules planner's "Reply 1, 2 or 3". It now answers any numbered list with "1" for both planners. The scoring is unchanged.
- **The rules-planner sample score is optimistic.** That planner was developed against these 40 intents. Its first held-out run (11/16) is its honest number. The five failures were four parser gaps and one scorer bug.
- **Latency:**
  - Rules planner: measured in-process, with no network.
  - LLM planner: includes OpenAI round-trips from India; one turn usually makes 2–4 model calls.

## Tests

`npm test` runs 61 vitest tests:
- **Auth:** signup and login, httpOnly session cookie, no password data in responses, logout revokes the token, MCP tokens can be minted and revoked, carts are per user.
- **Domain:** diet and allergen rules, allergen inference, sanitiser on all dataset injections, ETA maths, opening hours across midnight, the request parser including Hinglish.
- **MCP contract over real HTTP:** 401 without a token, eval-token contract, all tools have output schemas, `get_menu R001` + `add_to_cart D0001`, every refusal code, the full confirmation-id matrix (missing / invalid / other user / changed cart / superseded / expired / reused / reconfirmation), lifecycle and cancel rules, per-user isolation.
- **Genie:** confirm-then-order, "make it two" plus swap, clarifying questions, the double confirmation above ₹2,000, "no" places nothing, allergen refusal, injected restaurant, constraint persistence. With a **mock LLM**:
  - when it tries to call `place_order` and claims success, nothing is ordered and the claim is corrected;
  - invented or unsafe dish names get a correction;
  - a quantity mismatch is flagged in the preview;
  - a stalled stream times out instead of hanging.
- **Search-filter grounding:** filters the user never asked for are dropped; stated ones are kept.
- **Group orders over MCP with three real users:**
  - each item is checked against its owner's profile, so a meat dish is fine for a non-veg member and refused for the vegetarian host;
  - a heads-up appears for another member's allergen;
  - one restaurant per group;
  - members can't edit others' items, preview, place or cancel;
  - outsiders get `NOT_FOUND`;
  - a change after the preview gives `CART_CHANGED`;
  - personal and group confirmations aren't interchangeable;
  - the confirmation is single use;
  - members can track but not cancel;
  - the group budget is enforced;
  - above ₹2,000 the host confirms twice;
  - leave, cancel and one-open-group-per-host work.
- **Genie group conversation:** start, join, per-person adds and refusals, a member's "place" and "yes" do nothing, a change after the preview is caught, then the host's yes places one order for three people.

**Known test-runner issue:** now and then `npm test` stops before running anything, with Vitest's "failed to find the runner" error on every file. Rerunning passes. I couldn't reproduce it on demand, and it has never failed partway through a run.

## Deploy

### Vercel + Neon (recommended)

The web app is served from `public/` by Vercel's CDN; `/api/*` and `/mcp` run as one serverless function ([`api/index.js`](api/index.js) → `src/serverless.ts`); users, carts and orders live in Neon Postgres.

1. **Import the repo:** Vercel → *Add New… → Project* → pick this GitHub repo. Leave the build settings alone ([`vercel.json`](vercel.json) sets them).
2. **Add the database:** in the project, *Storage → Create Database → Neon* (free), and connect it to the project. This sets `DATABASE_URL` for you. (Or create a database at neon.tech and paste its **pooled** connection string as `DATABASE_URL`.) The tables are created on first request.
3. **Environment variables:** `OPENAI_API_KEY` (and optionally `LLM_MODEL=gpt-4o-mini`). Without a key, Genie uses its rules planner.
4. **Deploy**, then check `https://<your-app>.vercel.app/api/health`: it should say `"db":"postgres"`.

Notes:
- Without `DATABASE_URL` the function refuses to start (HTTP 503 with a clear message) instead of silently using a per-instance throwaway database.
- There is no background timer on serverless. Orders advance whenever they are read (`track_order`, the orders list), and an open live-tracking stream advances its user's orders every 2 s, so live tracking still works.
- Function time limit is 300 s (Hobby plan). The live-tracking stream reconnects on its own after that.

### Docker / Render

```bash
docker build -t twiggy-genie .
docker run -p 3000:3000 -e OPENAI_API_KEY=... -e DATABASE_URL=postgres://... twiggy-genie
```

Without `DATABASE_URL` the container uses the embedded Postgres (data lost on restart). **Render:** create a Blueprint from `render.yaml` and set `DATABASE_URL` to keep data across deploys. Set `COOKIE_SECURE=true` (the default when `NODE_ENV=production`) behind HTTPS.

## Configuration

See [`.env.example`](.env.example). The most useful settings:

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | _(unset)_ | Postgres connection string (Neon pooled URL). Unset: embedded PGlite in `DB_PATH` |
| `GENIE_AGENT` | `auto` | `auto` (LLM if a key is set), `llm` or `rules` |
| `HIGH_VALUE_THRESHOLD` | `2000` | Orders above this need a second confirmation |
| `CONFIRMATION_TTL_SECONDS` | `300` | Lifetime of a preview's confirmation id |
| `SIM_SECONDS_PER_MINUTE` | `2` | Simulator speed (a 30-minute delivery takes about 60 s) |
| `ENFORCE_OPEN_HOURS` | `false` | Also close restaurants outside `open_hours` (IST). `is_open: false` always closes. |
| `EVAL_TOKEN_ENABLED` | `true` | Turn off the eval-token endpoint on a production deployment |

## Project layout

```
src/
  config.ts             env, LLM provider selection, city centres
  db/db.ts              Postgres schema, pg (Neon) or PGlite driver, transactions
  serverless.ts         Vercel entry (api/index.js re-exports it)
  domain/               guardrails, injection sanitiser, ETA/geo, categories, errors
  services/             auth (scrypt, hashed bearer tokens), catalog/search (in memory, from data/), cart, orders + simulator, groups
  mcp/server.ts         MCP tools with input/output schemas (one server instance per request/user)
  agent/                Genie: orchestrator + confirmation gate, LLM agent, rules agent, parser, tool runner
  http/app.ts           REST API, /mcp transport, SSE streams, static web app
public/                 Genie web client (no build step)
evals/                  eval runner, held-out intents, results
test/                   vitest suites
data/                   provided dataset (unchanged ids)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for design decisions and trade-offs.

## Known limitations

- **Per-instance pieces on serverless.** Storage is shared (Postgres), but the rate limiter and the live-update event bus are per instance. Live tracking still works because each stream polls the database for its own user's orders; a shared pub/sub (Postgres `LISTEN/NOTIFY`) would make it push-based.
- **Bearer tokens only on MCP, no OAuth.** Claude Desktop needs `mcp-remote` with a header.
- **The rules planner handles one dish per request.** Multi-dish orders ("idli and vada") take one dish at a time. The LLM planner can add several.
- **Group orders:**
  - The panel refreshes by polling every 4 s, not by push.
  - There is one delivery address (the host's) and no payment collection; the split is shown but not charged.
  - Evals cover single-user intents only. Group flows are covered by tests (`test/groups.test.ts`, plus a Genie conversation test).
- **No weather-based suggestions:** there's no weather API key.
