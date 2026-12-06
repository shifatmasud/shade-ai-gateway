import { json, error, schedule, decryptSecret, assertPublicHost } from "./http.js";
import { discoverModels } from "./providers/gemini.js";
import { stateRequest } from "./state/gateway-state.js";

const MODEL_CATALOG_TTL_MS = 30 * 60 * 1000;

async function refreshModelCatalog(env, tenantId = "default") {
  const state = await stateRequest(env, "/admin/state?secrets=1", { tenantId });
  if (!state.ok) return null;
  const { baseUrl, keys } = state.data;
  if (!Array.isArray(keys) || !keys.length) return [];

  await assertPublicHost(new URL(baseUrl).hostname);
  const ordered = [
    ...keys.filter(key => key.status === "ready"),
    ...keys.filter(key => key.status !== "ready"),
  ];

  for (const key of ordered) {
    let apiKey;
    try {
      apiKey = await decryptSecret(key.encryptedKey, env, key.id, Boolean(key.legacy));
    } catch {
      continue;
    }
    const discovered = await discoverModels(baseUrl, apiKey);
    if (discovered.length) {
      await stateRequest(env, "/models", {
        method: "PUT",
        body: { baseUrl, data: discovered },
        tenantId,
      });
      return discovered;
    }
  }
  return [];
}

async function handleModels(request, env, ctx, { tenantId = "default", authTokenHash = null } = {}) {
  try {
    if (authTokenHash) {
      const verified = await stateRequest(env, "/auth/api-key", {
        method: "POST",
        body: { tokenHash: authTokenHash },
        tenantId,
      });
      if (!verified.ok) return error("Model registry unavailable.", "service_unavailable", 503);
      if (!verified.data?.valid) {
        return error("A valid API key is required.", "authentication_error", 401, {
          "www-authenticate": "Bearer",
        });
      }
    }
    const cached = await stateRequest(env, "/models", { tenantId });
    if (!cached.ok) return error("Model registry unavailable.", "service_unavailable", 503);

    const { data, updatedAt } = cached.data;
    if (Array.isArray(data) && data.length) {
      if (Date.now() - Number(updatedAt || 0) > MODEL_CATALOG_TTL_MS) {
        schedule(ctx, refreshModelCatalog(env, tenantId));
      }
      return json({ object: "list", data });
    }

    const refreshed = await refreshModelCatalog(env, tenantId);
    return json({ object: "list", data: Array.isArray(refreshed) ? refreshed : [] });
  } catch {
    return error("Model registry unavailable.", "service_unavailable", 503);
  }
}

export { MODEL_CATALOG_TTL_MS, refreshModelCatalog, handleModels };
