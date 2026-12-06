import { json, error, timingSafeEqual, validateBaseUrl } from "./http.js";
import { GatewayState, stateRequest } from "./state/gateway-state.js";
import { adminRoutes } from "./admin.js";
import { handleModels } from "./models.js";
import { handleChat } from "./chat.js";
import { isQuotaFailure, isAuthFailure, retryAfterSeconds, classifyUpstreamError } from "./providers/gemini.js";

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function cors(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map(v => v.trim()).filter(Boolean);
  const headers = {
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type",
    "access-control-expose-headers": "x-ai-gateway-model, retry-after, x-upstream-status",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
  if (origin && (allowed.includes("*") || allowed.includes(origin))) {
    headers["access-control-allow-origin"] = origin;
  }
  return headers;
}

function withCors(response, request, env, extra = {}) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors(request, env))) headers.set(k, v);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

async function isClientAuthorized(request, env) {
  const secret = env.GATEWAY_API_KEY;
  if (
    typeof secret !== "string" ||
    secret.length < 32 ||
    secret === env.ADMIN_PIN ||
    secret === env.ADMIN_SECRET ||
    secret === env.PROVIDER_ENCRYPTION_KEY
  ) {
    return null;
  }
  const received = request.headers.get("Authorization") || "";
  return timingSafeEqual(received, `Bearer ${secret}`);
}

async function health(env) {
  try {
    const result = await stateRequest(env, "/health");
    if (!result.ok) return json({ status: "degraded", storage: "unavailable" }, 503);
    return json(result.data);
  } catch {
    return json({ status: "degraded", storage: "unavailable" }, 503);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (url.pathname.startsWith("/admin")) {
        return new Response(null, { status: 204, headers: { "cache-control": "no-store", vary: "Origin" } });
      }
      return new Response(null, { status: 204, headers: cors(request, env) });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return health(env);
    }

    if (url.pathname.startsWith("/admin/")) {
      return adminRoutes(request, env, url);
    }

    if (url.pathname.startsWith("/v1/")) {
      const authorized = await isClientAuthorized(request, env);
      if (authorized === null) {
        return error("Client API key is not configured correctly.", "configuration_error", 503, cors(request, env));
      }
      if (!authorized) {
        return error("A valid API key is required.", "authentication_error", 401, {
          ...cors(request, env),
          "www-authenticate": "Bearer",
        });
      }
    }

    if (url.pathname === "/v1/models" && request.method === "GET") {
      return withCors(await handleModels(request, env, ctx), request, env);
    }

    if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
      return withCors(await handleChat(request, env, ctx), request, env, {
        "x-content-type-options": "nosniff",
      });
    }

    if (url.pathname.startsWith("/v1/")) {
      return error("Not found.", "not_found", 404, cors(request, env));
    }

    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(request);
      const headers = new Headers(response.headers);
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "no-referrer");
      headers.set("content-security-policy", CSP);
      headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
      headers.set("cache-control", url.pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      return new Response(response.body, { status: response.status, headers });
    }

    return error("Dashboard assets are not configured.", "configuration_error", 503);
  },
};

export {
  GatewayState,
  validateBaseUrl,
  isQuotaFailure,
  isAuthFailure,
  retryAfterSeconds,
  classifyUpstreamError,
};
