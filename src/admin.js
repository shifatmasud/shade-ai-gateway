import { json, error, readLimited, digestHex, timingSafeEqual, encryptSecret, decryptSecret, assertPublicHost, validateBaseUrl } from "./http.js";
import { discoverModels } from "./providers/gemini.js";
import { stateRequest, SESSION_TTL_MS } from "./state/gateway-state.js";
import { refreshModelCatalog } from "./models.js";

const SESSION_COOKIE = "shade_session";

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = val;
  }
  return cookies;
}

function sessionCookieHeader(value, url, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    "Path=/admin",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

function isSameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return false;
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  return true;
}

function configuredAdminPin(env) {
  const pin = typeof env.ADMIN_PIN === "string" ? env.ADMIN_PIN.trim() : "";
  if (
    pin.length < 4 ||
    pin.length > 64 ||
    pin === env.GATEWAY_API_KEY ||
    pin === env.PROVIDER_ENCRYPTION_KEY
  ) {
    return null;
  }
  return pin;
}

function configuredClientApiKey(env) {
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
  return secret;
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
}

function randomTokenHex(bytes = 32) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buf, b => b.toString(16).padStart(2, "0")).join("");
}

async function isAdminAuthorized(request, env, url) {
  if (!isSameOrigin(request, url)) return false;

  const cookies = parseCookies(request.headers.get("Cookie"));
  const sessionToken = cookies[SESSION_COOKIE];
  if (typeof sessionToken === "string" && /^[0-9a-f]{64}$/.test(sessionToken)) {
    const tokenHash = await digestHex(sessionToken);
    const verified = await stateRequest(env, "/auth/verify", {
      method: "POST",
      body: { tokenHash },
    });
    if (verified.ok && verified.data?.valid === true) return true;
  }

  // Optional headless automation fallback if ADMIN_SECRET (>=32 chars) is configured.
  const secret = env.ADMIN_SECRET;
  if (
    typeof secret === "string" &&
    secret.length >= 32 &&
    secret !== env.PROVIDER_ENCRYPTION_KEY &&
    secret !== env.GATEWAY_API_KEY
  ) {
    const received = request.headers.get("Authorization") || "";
    if (received && await timingSafeEqual(received, `Bearer ${secret}`)) return true;
  }

  return false;
}

async function handleLogin(request, env, url) {
  if (!isSameOrigin(request, url)) {
    return error("Cross-origin login is not allowed.", "authentication_error", 403);
  }
  const expectedPin = configuredAdminPin(env);
  if (!expectedPin) {
    return error("ADMIN_PIN is not configured on this Worker.", "configuration_error", 503);
  }

  let body;
  try {
    const raw = await readLimited(request, 4096);
    if (raw === null) return error("Request body too large.", "invalid_request_error", 413);
    body = JSON.parse(raw);
  } catch {
    return error("Invalid JSON.", "invalid_request_error", 400);
  }

  const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
  if (!pin || pin.length > 64) {
    return error("Enter your admin PIN.", "invalid_request_error", 400);
  }

  const ip = clientIp(request);
  try {
    const check = await stateRequest(env, "/auth/check", { method: "POST", body: { ip } });
    if (!check.ok) return error("Auth storage is unavailable.", "service_unavailable", 503);
    if (!check.data.allowed) {
      const retryAfter = Number(check.data.retryAfter || 60);
      return error(
        `Too many failed attempts. Try again in ${retryAfter}s.`,
        "rate_limit_error",
        429,
        { "retry-after": String(retryAfter) },
      );
    }

    const valid = await timingSafeEqual(pin, expectedPin);
    if (!valid) {
      const failed = await stateRequest(env, "/auth/failure", { method: "POST", body: { ip } });
      if (failed.ok && failed.data?.locked) {
        const retryAfter = Number(failed.data.retryAfter || 60);
        return error(
          `Too many failed attempts. Try again in ${retryAfter}s.`,
          "rate_limit_error",
          429,
          { "retry-after": String(retryAfter) },
        );
      }
      return error("Invalid PIN.", "authentication_error", 401);
    }

    const token = randomTokenHex(32);
    const tokenHash = await digestHex(token);
    const created = await stateRequest(env, "/auth/session", {
      method: "POST",
      body: { tokenHash, ip, ttlMs: SESSION_TTL_MS },
    });
    if (!created.ok) return error("Could not create session.", "service_unavailable", 503);

    return json(
      { authenticated: true, expiresAt: created.data.expiresAt },
      200,
      { "set-cookie": sessionCookieHeader(token, url, Math.floor(SESSION_TTL_MS / 1000)) },
    );
  } catch {
    return error("Auth storage is unavailable.", "service_unavailable", 503);
  }
}

async function handleLogout(request, env, url) {
  if (!isSameOrigin(request, url)) {
    return error("Cross-origin request is not allowed.", "authentication_error", 403);
  }
  const cookies = parseCookies(request.headers.get("Cookie"));
  const sessionToken = cookies[SESSION_COOKIE];
  if (typeof sessionToken === "string" && /^[0-9a-f]{64}$/.test(sessionToken)) {
    try {
      const tokenHash = await digestHex(sessionToken);
      await stateRequest(env, "/auth/session", { method: "DELETE", body: { tokenHash } });
    } catch {}
  }
  return json(
    { authenticated: false },
    200,
    { "set-cookie": sessionCookieHeader("", url, 0) },
  );
}

async function adminRoutes(request, env, url) {
  if (request.method === "POST" && url.pathname === "/admin/login") {
    return handleLogin(request, env, url);
  }
  if (request.method === "POST" && url.pathname === "/admin/logout") {
    return handleLogout(request, env, url);
  }

  if (!await isAdminAuthorized(request, env, url)) {
    return error("Sign in with your PIN to access the manager.", "authentication_error", 401);
  }

  if (request.method === "GET" && url.pathname === "/admin/settings") {
    try {
      const state = await stateRequest(env, "/admin/state");
      if (!state.ok) return error("Key storage is unavailable.", "service_unavailable", 503);
      return json({
        baseUrl: state.data.baseUrl,
        keys: state.data.keys,
        clientApiKey: configuredClientApiKey(env),
        modelCount: state.data.modelCount,
        modelsUpdatedAt: state.data.modelsUpdatedAt,
      });
    } catch {
      return error("Key storage is unavailable.", "service_unavailable", 503);
    }
  }

  if (request.method === "PUT" && url.pathname === "/admin/settings") {
    let body;
    try {
      body = JSON.parse(await readLimited(request, 16384));
    } catch {
      return error("Invalid JSON.", "invalid_request_error", 400);
    }
    const baseUrl = validateBaseUrl(body?.baseUrl);
    if (!baseUrl) return error("Enter a public HTTPS base URL.", "invalid_request_error", 400);
    try {
      await assertPublicHost(new URL(baseUrl).hostname, { bypassCache: true });
      const saved = await stateRequest(env, "/admin/base-url", { method: "PUT", body: { baseUrl } });
      if (!saved.ok) return error("Could not save the base URL.", "service_unavailable", 503);
      return json({ saved: true, baseUrl });
    } catch {
      return error("Could not save the base URL.", "service_unavailable", 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/admin/keys") {
    let body;
    try {
      body = JSON.parse(await readLimited(request, 16384));
    } catch {
      return error("Invalid JSON.", "invalid_request_error", 400);
    }
    const apiKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
    if (!apiKey || apiKey.length > 8192) {
      return error("Enter a valid Google AI Studio API key.", "invalid_request_error", 400);
    }
    try {
      const state = await stateRequest(env, "/admin/state");
      if (!state.ok) return error("Could not securely save this key.", "service_unavailable", 503);
      const id = crypto.randomUUID();
      const encryptedKey = await encryptSecret(apiKey, env, id);
      await assertPublicHost(new URL(state.data.baseUrl).hostname);
      const models = await discoverModels(state.data.baseUrl, apiKey);
      const added = await stateRequest(env, "/admin/keys", {
        method: "POST",
        body: { id, encryptedKey, models },
      });
      if (!added.ok) return error("Could not securely save this key.", "service_unavailable", 503);
      return json(added.data, 201);
    } catch {
      return error("Could not securely save this key.", "service_unavailable", 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/admin/keys/import") {
    let body;
    try {
      const raw = await readLimited(request, 65536);
      if (raw === null) return error("Request body too large.", "invalid_request_error", 413);
      body = JSON.parse(raw);
    } catch {
      return error("Invalid JSON.", "invalid_request_error", 400);
    }
    const incoming = Array.isArray(body?.keys) ? body.keys : [];
    if (!incoming.length || incoming.length > 100) {
      return error("Provide between 1 and 100 encrypted keys.", "invalid_request_error", 400);
    }
    const verified = [];
    for (const item of incoming) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      const encryptedKey = typeof item?.encryptedKey === "string" ? item.encryptedKey.trim() : "";
      const legacy = Boolean(item?.legacy);
      if (!/^[a-z0-9-]{1,80}$/i.test(id) || !encryptedKey.startsWith("v1.")) {
        return error(`Invalid key entry: ${id || "unknown"}.`, "invalid_request_error", 400);
      }
      try {
        const plain = await decryptSecret(encryptedKey, env, id, legacy);
        if (!plain) throw new Error("empty");
      } catch {
        return error(`Could not verify encrypted key: ${id}.`, "invalid_request_error", 400);
      }
      verified.push({ id, encryptedKey, legacy });
    }
    try {
      const result = await stateRequest(env, "/admin/keys/import", {
        method: "POST",
        body: { keys: verified },
      });
      if (!result.ok) return error("Could not import keys.", "service_unavailable", 503);
      let modelsCount = 0;
      try {
        const refreshed = await refreshModelCatalog(env);
        modelsCount = Array.isArray(refreshed) ? refreshed.length : 0;
      } catch {}
      return json({ ...result.data, modelsCount });
    } catch {
      return error("Could not import keys.", "service_unavailable", 503);
    }
  }

  const resetMatch = url.pathname.match(/^\/admin\/keys\/([a-z0-9-]{1,80})\/reset$/i);
  if (request.method === "POST" && resetMatch) {
    try {
      const result = await stateRequest(env, "/keys/reset", {
        method: "POST",
        body: { keyId: resetMatch[1] },
      });
      if (result.status === 404) return error("Key not found.", "not_found", 404);
      if (!result.ok) return error("Could not reset key state.", "service_unavailable", 503);
      return json(result.data);
    } catch {
      return error("Could not reset key state.", "service_unavailable", 503);
    }
  }

  const keyMatch = url.pathname.match(/^\/admin\/keys\/([a-z0-9-]{1,80})$/i);
  if (request.method === "DELETE" && keyMatch) {
    try {
      const result = await stateRequest(env, "/admin/keys", {
        method: "DELETE",
        body: { id: keyMatch[1] },
      });
      if (result.status === 404) return error("Key not found.", "not_found", 404);
      if (!result.ok) return error("Could not remove this key.", "service_unavailable", 503);
      return json(result.data);
    } catch {
      return error("Could not remove this key.", "service_unavailable", 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/admin/models/refresh") {
    try {
      const models = await refreshModelCatalog(env);
      return json({ refreshed: true, count: Array.isArray(models) ? models.length : 0 });
    } catch {
      return error("Could not refresh models.", "service_unavailable", 503);
    }
  }

  return error("Not found.", "not_found", 404);
}

export { adminRoutes, SESSION_COOKIE };
