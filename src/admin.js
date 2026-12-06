import { json, error, readLimited, digestHex, timingSafeEqual, encryptSecret, decryptSecret, assertPublicHost, validateBaseUrl } from "./http.js";
import { discoverModels } from "./providers/gemini.js";
import { stateRequest, SESSION_TTL_MS } from "./state/gateway-state.js";
import { refreshModelCatalog } from "./models.js";
import {
  DEFAULT_TENANT_ID,
  SESSION_COOKIE,
  randomTokenHex,
  hashPassword,
  sessionCookieHeader,
  isSameOrigin,
  configuredAdminPin,
  configuredClientApiKey,
  parseSessionCookie,
  generateTenantGatewayKey,
  ensureTenantGatewayKey,
} from "./auth.js";

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
}

async function authenticateAdmin(request, env, url) {
  if (!isSameOrigin(request, url)) return null;

  const parsed = parseSessionCookie(request.headers.get("Cookie"));
  if (parsed) {
    const tokenHash = await digestHex(parsed.token);
    const verified = await stateRequest(env, "/auth/verify", {
      method: "POST",
      body: { tokenHash },
      tenantId: parsed.tenantId,
    });
    if (verified.ok && verified.data?.valid === true) {
      return { tenantId: parsed.tenantId, authMethod: "session" };
    }
  }

  // Optional headless automation fallback for owner ("default") if ADMIN_SECRET (>=32 chars) is configured.
  const secret = env.ADMIN_SECRET;
  if (
    typeof secret === "string" &&
    secret.length >= 32 &&
    secret !== env.PROVIDER_ENCRYPTION_KEY &&
    secret !== env.GATEWAY_API_KEY
  ) {
    const received = request.headers.get("Authorization") || "";
    if (received && await timingSafeEqual(received, `Bearer ${secret}`)) {
      return { tenantId: DEFAULT_TENANT_ID, authMethod: "secret" };
    }
  }

  return null;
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
    const check = await stateRequest(env, "/auth/check", {
      method: "POST",
      body: { ip },
      tenantId: DEFAULT_TENANT_ID,
    });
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
      const failed = await stateRequest(env, "/auth/failure", {
        method: "POST",
        body: { ip },
        tenantId: DEFAULT_TENANT_ID,
      });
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
      tenantId: DEFAULT_TENANT_ID,
    });
    if (!created.ok) return error("Could not create session.", "service_unavailable", 503);

    return json(
      { authenticated: true, expiresAt: created.data.expiresAt },
      200,
      { "set-cookie": sessionCookieHeader(`${DEFAULT_TENANT_ID}.${token}`, url, Math.floor(SESSION_TTL_MS / 1000)) },
    );
  } catch {
    return error("Auth storage is unavailable.", "service_unavailable", 503);
  }
}

async function handleLogout(request, env, url) {
  if (!isSameOrigin(request, url)) {
    return error("Cross-origin request is not allowed.", "authentication_error", 403);
  }
  const parsed = parseSessionCookie(request.headers.get("Cookie"));
  if (parsed) {
    try {
      const tokenHash = await digestHex(parsed.token);
      await stateRequest(env, "/auth/session", {
        method: "DELETE",
        body: { tokenHash },
        tenantId: parsed.tenantId,
      });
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

  const session = await authenticateAdmin(request, env, url);
  if (!session) {
    return error("Sign in to access your gateway.", "authentication_error", 401);
  }
  const { tenantId } = session;

  if (request.method === "GET" && url.pathname === "/admin/settings") {
    try {
      const state = await stateRequest(env, "/admin/state?secrets=1", { tenantId });
      if (!state.ok) return error("Key storage is unavailable.", "service_unavailable", 503);

      const envClientKey = tenantId === DEFAULT_TENANT_ID ? configuredClientApiKey(env) : null;
      let clientApiKey = envClientKey;
      let canRotateClientKey = false;
      let clientApiKeySource = "env";

      if (!clientApiKey) {
        try {
          clientApiKey = await ensureTenantGatewayKey(tenantId, env, state.data.encryptedGatewayKey || "");
          canRotateClientKey = true;
          clientApiKeySource = "tenant";
        } catch {
          clientApiKey = null;
        }
      }

      const safeKeys = (state.data.keys || []).map(({ encryptedKey, legacy, ...rest }) => rest);
      return json({
        baseUrl: state.data.baseUrl,
        keys: safeKeys,
        clientApiKey,
        clientApiKeySource,
        canRotateClientKey,
        user: state.data.user || null,
        tenantId,
        modelCount: state.data.modelCount,
        modelsUpdatedAt: state.data.modelsUpdatedAt,
      });
    } catch {
      return error("Key storage is unavailable.", "service_unavailable", 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/admin/gateway-key/rotate") {
    if (tenantId === DEFAULT_TENANT_ID && configuredClientApiKey(env)) {
      return error("Owner gateway key is managed via the GATEWAY_API_KEY Worker secret.", "invalid_request_error", 400);
    }
    try {
      const generated = await generateTenantGatewayKey(tenantId, env);
      const saved = await stateRequest(env, "/admin/gateway-key", {
        method: "PUT",
        body: { tokenHash: generated.tokenHash, encryptedKey: generated.encryptedKey },
        tenantId,
      });
      if (!saved.ok) return error("Could not regenerate gateway key.", "service_unavailable", 503);
      return json({ rotated: true, clientApiKey: generated.apiKey });
    } catch {
      return error("Could not regenerate gateway key.", "service_unavailable", 503);
    }
  }

  if (request.method === "POST" && url.pathname === "/admin/password") {
    let body;
    try {
      const raw = await readLimited(request, 4096);
      if (raw === null) return error("Request body too large.", "invalid_request_error", 413);
      body = JSON.parse(raw);
    } catch {
      return error("Invalid JSON.", "invalid_request_error", 400);
    }
    const password = typeof body?.password === "string" ? body.password : "";
    if (password.length < 8 || password.length > 128) {
      return error("Password must be between 8 and 128 characters.", "invalid_request_error", 400);
    }
    try {
      const passwordHash = await hashPassword(password);
      const ownerEmail = tenantId === DEFAULT_TENANT_ID && typeof env?.OWNER_EMAIL === "string" ? env.OWNER_EMAIL : undefined;
      const saved = await stateRequest(env, "/auth/password", {
        method: "PUT",
        body: { passwordHash, ...(ownerEmail ? { email: ownerEmail } : {}) },
        tenantId,
      });
      if (!saved.ok) return error("Could not update password.", "service_unavailable", 503);
      return json({ saved: true });
    } catch {
      return error("Could not update password.", "service_unavailable", 503);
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
      const saved = await stateRequest(env, "/admin/base-url", {
        method: "PUT",
        body: { baseUrl },
        tenantId,
      });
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
      const state = await stateRequest(env, "/admin/state", { tenantId });
      if (!state.ok) return error("Could not securely save this key.", "service_unavailable", 503);
      const id = crypto.randomUUID();
      const encryptedKey = await encryptSecret(apiKey, env, id);
      await assertPublicHost(new URL(state.data.baseUrl).hostname);
      const models = await discoverModels(state.data.baseUrl, apiKey);
      const added = await stateRequest(env, "/admin/keys", {
        method: "POST",
        body: { id, encryptedKey, models },
        tenantId,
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
        tenantId,
      });
      if (!result.ok) return error("Could not import keys.", "service_unavailable", 503);
      let modelsCount = 0;
      try {
        const refreshed = await refreshModelCatalog(env, tenantId);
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
        tenantId,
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
        tenantId,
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
      const models = await refreshModelCatalog(env, tenantId);
      return json({ refreshed: true, count: Array.isArray(models) ? models.length : 0 });
    } catch {
      return error("Could not refresh models.", "service_unavailable", 503);
    }
  }

  return error("Not found.", "not_found", 404);
}

export { adminRoutes, SESSION_COOKIE };
