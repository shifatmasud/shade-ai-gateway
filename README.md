# Shade AI Gateway

A 100% Cloudflare-native, OpenAI-compatible gateway for a private pool of Google AI Studio API keys.

Chat completions are proxied to Google's OpenAI-compatible Gemini endpoint (`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`) with lightweight Gemini compatibility shims (`prompt_cache_key` stripping, empty assistant tool-call content cleanup, SSE `finish_reason` normalization, and non-blocking `thought_signature` caching). All gateway state lives inside a single **Cloudflare SQLite-backed Durable Object (`GatewayState`)**—zero external databases or Redis tokens required.

## Architecture

- **`src/index.js`** — Worker entrypoint (`fetch(request, env, ctx)`), CORS, client auth, route dispatch, and selective static asset handling.
- **`src/state/gateway-state.js`** — SQLite-backed Durable Object (`GatewayState`) with separate tables for encrypted provider keys, per-`(key, model)` cooldowns, dead-key quarantines, a single global TTL-cached model catalog, batched thought signatures, admin sessions, and PIN brute-force rate limits.
- **`src/providers/gemini.js`** — Isolated Gemini OpenAI-compatibility layer (request normalization, non-blocking SSE transformer, error classifier, and model discovery).
- **`src/chat.js`** — Single-hop DO planning, in-flight-aware rotating key selection, idle-reset streaming timeouts, and `ctx.waitUntil()` background signature persistence.
- **`src/models.js`** — Global model catalog with 30-minute TTL and stale-while-revalidate refresh via `ctx.waitUntil()`.
- **`src/admin.js`** — PIN-based manager login (`HttpOnly; Secure; SameSite=Strict` cookie sessions), brute-force lockout, and key-pool CRUD.
- **`src/http.js`** — AES-GCM encryption with cached `CryptoKey` and `PROVIDER_ENCRYPTION_KEY_PREVIOUS` rotation fallback, timing-safe auth checks, and cached SSRF host validation.

## Client configuration

Use one base URL in your app:

```js
baseURL: "https://shade-ai-gateway.shifatmasud.workers.dev/v1",
apiKey: "YOUR_SHADE_API_KEY"
```

Every `/v1/*` request requires `GATEWAY_API_KEY` in `Authorization: Bearer`. Use a model ID returned by `GET /v1/models` (for example, `gemini-2.5-flash`). Provider keys stay encrypted server-side.

## Manager (PIN login)

The manager is served at `/`. Sign in using the `ADMIN_PIN` Worker secret:

- `POST /admin/login` validates the PIN in constant time and issues a 12-hour `HttpOnly; Secure; SameSite=Strict` session cookie (`shade_session`) stored as a SHA-256 hash inside `GatewayState`.
- Failed PIN attempts are enforced atomically in `GatewayState`: per-IP escalating lockout after 5 failures (1m → 5m → 15m → 1h) plus a global burst lockout after 15 failures in 15 minutes.
- `POST /admin/logout` revokes the server-side session and clears the cookie.
- Upstream provider keys are encrypted with AES-GCM before being saved to SQLite and are never returned to the browser.

## Key rotation & failover

- Eligible keys are selected by lowest active in-flight count, breaking ties with an atomic rotating counter.
- An upstream `429` (or explicit quota `403`) cools down only that **`(key, model)`** pair using `Retry-After` (1–60 minutes), so a rate-limited Pro model does not block Flash on the same key.
- An upstream `401` or invalid/revoked key `403` quarantines that key and automatically fails over to the next healthy key; quarantined or cooling keys can be restored anytime via the dashboard `Reset` action.
- Ambiguous network errors, timeouts, and generic `5xx` responses are never retried to avoid duplicate model spend.

## Endpoints

- `GET /health` — gateway and Durable Object SQLite health.
- `GET /v1/models` — globally cached model list (SWR); requires `GATEWAY_API_KEY`.
- `POST /v1/chat/completions` — OpenAI-compatible chat completions; requires `GATEWAY_API_KEY`.
- `POST /admin/login` / `POST /admin/logout` — PIN session lifecycle.
- `GET|PUT /admin/settings` — manager settings & key-pool status.
- `POST /admin/keys`, `DELETE /admin/keys/:id`, `POST /admin/keys/:id/reset` — key-pool management.
- `POST /admin/models/refresh` — manually refresh the global model catalog.

## Cloudflare configuration

Required Worker secrets:
- `ADMIN_PIN` — admin login PIN (4–64 characters; use at least 6–8 digits/characters). Keep it different from `GATEWAY_API_KEY` and `PROVIDER_ENCRYPTION_KEY`.
- `PROVIDER_ENCRYPTION_KEY` — stable random encryption secret (at least 32 characters).
- `GATEWAY_API_KEY` — shared client API key (at least 32 characters).

Optional Worker secrets:
- `PROVIDER_ENCRYPTION_KEY_PREVIOUS` — previous encryption secret to allow zero-downtime key rotation.
- `ADMIN_SECRET` — optional 32+ char bearer token for headless automation against `/admin/*`.

Worker variables:
- `PROVIDER_TIMEOUT_MS` (default `120000`) — maximum wait for upstream headers or idle time between stream chunks (reset on every chunk).
- `ALLOWED_ORIGINS` (default `*`)

Deploy directly with Wrangler (Durable Object SQLite migration is declared in `wrangler.toml`):

```sh
npm run build
npx wrangler deploy
```

## Local checks

```sh
npm test
npm run check
```
