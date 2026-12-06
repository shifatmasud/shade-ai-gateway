# Shade AI Gateway

A 100% Cloudflare-native, multi-user BYOK OpenAI-compatible gateway for Google AI Studio (Gemini) API key pools.

Chat completions are proxied to Google's OpenAI-compatible Gemini endpoint (`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`) with lightweight Gemini compatibility shims (`prompt_cache_key` stripping, empty assistant tool-call content cleanup, SSE `finish_reason` normalization, and non-blocking `thought_signature` caching). Each user's state lives in their own isolated **Cloudflare SQLite-backed Durable Object (`GatewayState`)**—zero external databases or Redis required.

## Architecture

- **`src/index.js`** — Worker entrypoint (`fetch(request, env, ctx)`), CORS, multi-tenant client auth dispatch, and selective static asset handling.
- **`src/auth.js`** — Cloudflare-native Email & Password auth (PBKDF2-SHA256 100k iterations), GitHub OAuth 2.0, optional Google OAuth 2.0 + PKCE (`S256`), AES-GCM encrypted state cookies, per-user tenant routing (`OWNER_EMAIL` → `default` DO, every other user → isolated `u_<24-hex>` DO), and per-user gateway keys (`sk-shade-<tenant>.<secret>`).
- **`src/state/gateway-state.js`** — SQLite-backed Durable Object (`GatewayState`) storing encrypted provider keys, per-`(key, model)` cooldowns, whole-key quarantines, a TTL-cached model catalog, batched thought signatures, sessions, and PIN brute-force rate limits.
- **`src/providers/gemini.js`** — Isolated Gemini OpenAI-compatibility layer (request normalization, non-blocking SSE transformer, quota/billing/auth error classifier, and model discovery).
- **`src/chat.js`** — Single-hop DO auth + planning, in-flight-aware rotating key selection, idle-reset streaming timeouts, and `ctx.waitUntil()` background signature persistence.
- **`src/models.js`** — Per-tenant model catalog with 30-minute TTL and stale-while-revalidate refresh via `ctx.waitUntil()`.
- **`src/admin.js`** — Multi-tenant dashboard API (Google session cookies + optional owner PIN fallback), gateway key regeneration, and key-pool CRUD.
- **`src/http.js`** — AES-GCM encryption with cached `CryptoKey` and `PROVIDER_ENCRYPTION_KEY_PREVIOUS` rotation fallback, timing-safe auth checks, and cached SSRF host validation.

## Client configuration

Use one base URL in any OpenAI-compatible client:

```js
baseURL: "https://shade-ai-gateway.shifatmasud.workers.dev/v1",
apiKey: "YOUR_SHADE_API_KEY"
```

- Every Google user receives their own personal gateway key (`sk-shade-u_...`) that routes strictly to their own isolated Gemini key pool and can be regenerated anytime from the dashboard.
- The owner workspace (`OWNER_EMAIL`) continues to support the `GATEWAY_API_KEY` Worker secret.
- Provider keys stay AES-GCM encrypted server-side and are never returned to the browser.

## Sign-in (Email & Password, GitHub OAuth, optional Google OAuth & owner PIN)

Every user gets an isolated Cloudflare SQLite Durable Object (`u_<24-hex>`) and a rotatable personal gateway API key (`sk-shade-u_...`). Sign-in supports Cloudflare-native Email & Password (`POST /auth/signup`, `POST /auth/login` using PBKDF2-SHA256 with brute-force lockouts), **Continue with GitHub** (`GET /auth/github` → `GET /auth/github/callback`), optional **Continue with Google** (`GET /auth/google` → `GET /auth/google/callback`), and the owner PIN fallback (`POST /admin/login`). Setting `ALLOWED_EMAILS` restricts sign-up/sign-in to a comma-separated email list; leaving it unset allows open BYOK access while keeping `OWNER_EMAIL` reserved for the workspace owner.

## Key rotation & failover

- Eligible keys are selected by lowest active in-flight count, breaking ties with an atomic rotating counter.
- An upstream **`429`** (or quota/rate-limit `403`) cools down only that **`(key, model)`** pair using `Retry-After` (1–60 minutes) and automatically rotates to another key.
- An upstream **`402`** or billing/credit/spending-limit `403` immediately quarantines that key (`billing_exhausted`) and automatically fails over to the next fresh key.
- An upstream **`401`** or invalid/revoked key `403` quarantines that key (`auth_invalid`) and automatically fails over; quarantined or cooling keys can be restored anytime via the dashboard `Reset` button.
- Ambiguous network errors, timeouts, and generic `5xx` responses are never retried to avoid duplicate model spend.

## Endpoints

- `GET /health` — gateway and Durable Object SQLite health.
- `GET /auth/config` — enabled sign-in methods (`googleEnabled`, `pinEnabled`, `multiTenant`).
- `GET /auth/google` / `GET /auth/google/callback` — Google OAuth 2.0 + PKCE flow.
- `GET /v1/models` — cached model list (SWR); requires a valid gateway API key.
- `POST /v1/chat/completions` — OpenAI-compatible chat completions; requires a valid gateway API key.
- `POST /admin/login` / `POST /admin/logout` — PIN login & session logout.
- `GET|PUT /admin/settings`, `POST /admin/gateway-key/rotate` — workspace settings & personal key rotation.
- `POST /admin/keys`, `DELETE /admin/keys/:id`, `POST /admin/keys/:id/reset` — key-pool management.
- `POST /admin/models/refresh` — manually refresh the model catalog.

## Cloudflare configuration

Required Worker secrets: `PROVIDER_ENCRYPTION_KEY` (32+ char AES-GCM encryption key) and `GATEWAY_API_KEY` (owner client bearer key, 32+ chars).

Optional OAuth & admin secrets: `GITHUB_CLIENT_ID` & `GITHUB_CLIENT_SECRET` (callback `https://<your-worker-domain>/auth/github/callback`), `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` (callback `https://<your-worker-domain>/auth/google/callback`), `ADMIN_PIN` (owner PIN fallback), `PROVIDER_ENCRYPTION_KEY_PREVIOUS` (zero-downtime key rotation), and `ADMIN_SECRET` (optional headless owner automation token). Worker variables include `OWNER_EMAIL`, `ALLOWED_EMAILS`, `PROVIDER_TIMEOUT_MS` (default `120000`), and `ALLOWED_ORIGINS` (default `*`).

Deploy directly with Wrangler:

```sh
npm run build
npx wrangler deploy
```

## Local checks

```sh
npm test
npm run check
```
