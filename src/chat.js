import { error, schedule, readLimited, assertPublicHost, decryptSecret } from "./http.js";
import { stateRequest } from "./state/gateway-state.js";
import {
  classifyUpstreamError,
  thoughtSignatureHash,
  collectMissingThoughtCallIds,
  normalizeChatRequest,
  extractThoughtSignatures,
  normalizeToolCallStream,
  summarizeUpstreamError,
} from "./providers/gemini.js";

const MAX_BODY_BYTES = 1048576;

function persistSignatures(env, ctx, captured, tenantId = "default") {
  if (!captured.length) return;
  schedule(ctx, (async () => {
    const entries = await Promise.all(captured.map(async item => ({
      hash: await thoughtSignatureHash(item.model, item.toolCallId),
      signature: item.signature,
    })));
    await stateRequest(env, "/signatures", { method: "POST", body: { entries }, tenantId });
  })());
}

function responseWithCleanup(response, model, timeout, onDone) {
  const headers = new Headers(response.headers);
  for (const name of [
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "content-length", "set-cookie",
  ]) {
    headers.delete(name);
  }
  headers.set("cache-control", "no-store");
  headers.set("x-ai-gateway-model", model);
  headers.set("x-upstream-status", String(response.status));

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    timeout.clear();
    onDone?.();
  };

  if (!response.body) {
    cleanup();
    return new Response(null, { status: response.status, statusText: response.statusText, headers });
  }

  const reader = response.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          cleanup();
          controller.close();
        } else {
          timeout.reset();
          controller.enqueue(result.value);
        }
      } catch (cause) {
        cleanup();
        controller.error(cause);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        cleanup();
      }
    },
  });

  return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}

async function handleChat(request, env, ctx, { tenantId = "default", authTokenHash = null } = {}) {
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return error("Request body too large.", "invalid_request_error", 413);
  }

  let raw;
  let body;
  try {
    raw = await readLimited(request, MAX_BODY_BYTES);
    if (raw === null) return error("Request body too large.", "invalid_request_error", 413);
    body = JSON.parse(raw);
  } catch {
    return error("Request body must be valid JSON.", "invalid_request_error", 400);
  }

  if (!body || !Array.isArray(body.messages) || typeof body.model !== "string" || !body.model.trim()) {
    return error("Expected a model name and messages array.", "invalid_request_error", 400);
  }

  const missingIds = [...new Set(collectMissingThoughtCallIds(body))];
  const idByHash = new Map();
  const signatureHashes = await Promise.all(missingIds.map(async id => {
    const hash = await thoughtSignatureHash(body.model, id);
    idByHash.set(hash, id);
    return hash;
  }));

  let plan;
  try {
    const planned = await stateRequest(env, "/chat/plan", {
      method: "POST",
      body: {
        model: body.model,
        signatureHashes,
        ...(authTokenHash ? { authTokenHash } : {}),
      },
      tenantId,
    });
    if (planned.status === 401) {
      return error("A valid API key is required.", "authentication_error", 401, {
        "www-authenticate": "Bearer",
      });
    }
    if (!planned.ok) return error("Key storage unavailable.", "service_unavailable", 503);
    plan = planned.data;
  } catch {
    return error("Key storage unavailable.", "service_unavailable", 503);
  }

  const releaseLease = () => {
    if (plan?.leaseId) {
      schedule(ctx, stateRequest(env, "/chat/release", {
        method: "POST",
        body: { leaseId: plan.leaseId },
        tenantId,
      }));
      plan.leaseId = null;
    }
  };

  if (!plan.totalKeys) {
    return error("No Google AI Studio keys are configured.", "provider_not_configured", 503);
  }
  if (!plan.orderedKeys.length) {
    return error(
      "All Google AI Studio keys are cooling down or quarantined. Retry later.",
      "provider_exhausted",
      503,
      { "retry-after": String(plan.retryAfter || 60) },
    );
  }

  let upstreamUrl;
  try {
    const base = new URL(plan.baseUrl);
    await assertPublicHost(base.hostname);
    base.pathname = base.pathname.replace(/\/+$/, "") + "/chat/completions";
    upstreamUrl = base.toString();
  } catch (cause) {
    releaseLease();
    console.error(JSON.stringify({
      event: "provider_url_invalid",
      provider: "google",
      message: String(cause?.message || cause).slice(0, 160),
    }));
    return error("Configured provider URL is invalid or unavailable.", "configuration_error", 503);
  }

  const signaturesById = new Map();
  for (const [hash, signature] of Object.entries(plan.signatures || {})) {
    const id = idByHash.get(hash);
    if (id && typeof signature === "string") signaturesById.set(id, signature);
  }

  const {
    upstreamBody,
    strippedFields,
    restoredThoughtSignatures,
    missingThoughtSignatures,
  } = normalizeChatRequest(body, raw, signaturesById);

  const timeoutMs = Math.max(1000, Math.min(120000, Number(env.PROVIDER_TIMEOUT_MS) || 120000));
  let soonestRetry = plan.retryAfter || 60;

  for (const key of plan.orderedKeys) {
    let apiKey;
    try {
      apiKey = await decryptSecret(key.encryptedKey, env, key.id, Boolean(key.legacy));
    } catch (cause) {
      console.error(JSON.stringify({
        event: "provider_key_decrypt_failed",
        provider: "google",
        keyId: key.id,
        message: String(cause?.message || cause).slice(0, 160),
      }));
      schedule(ctx, stateRequest(env, "/keys/quarantine", {
        method: "POST",
        body: { keyId: key.id, reason: "decrypt_failed", seconds: 3600 },
        tenantId,
      }));
      continue;
    }

    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), timeoutMs);
    const timeout = {
      reset() {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), timeoutMs);
      },
      clear() {
        clearTimeout(timer);
      },
    };

    let response;
    try {
      response = await fetch(upstreamUrl, {
        method: "POST",
        headers: {
          "content-type": request.headers.get("content-type") || "application/json",
          authorization: `Bearer ${apiKey}`,
          accept: request.headers.get("accept") || (body.stream ? "text/event-stream" : "application/json"),
        },
        body: upstreamBody,
        signal: controller.signal,
        redirect: "manual",
      });
    } catch (cause) {
      timeout.clear();
      releaseLease();
      console.error(JSON.stringify({
        event: "upstream_fetch_failed",
        provider: "google",
        model: body.model,
        requestId: request.headers.get("cf-ray") || crypto.randomUUID(),
        errorName: cause?.name || "Error",
        message: String(cause?.message || cause).replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").slice(0, 200),
      }));
      return error(
        "Upstream connection failed; request was not retried to avoid duplicate usage.",
        "upstream_error",
        502,
      );
    }

    if (response.ok) {
      timeout.reset();
      if (body.stream === true) {
        response = normalizeToolCallStream(response, body.model, captured => {
          persistSignatures(env, ctx, captured, tenantId);
        });
      } else {
        const cloned = response.clone();
        schedule(ctx, cloned.json().then(payload => {
          const { captured } = extractThoughtSignatures(payload, body.model);
          persistSignatures(env, ctx, captured, tenantId);
        }).catch(() => {}));
      }
      return responseWithCleanup(response, body.model, timeout, releaseLease);
    }

    let detail = "";
    try {
      detail = await response.clone().text();
    } catch {}

    console.error(JSON.stringify({
      event: "upstream_http_error",
      provider: "google",
      model: body.model,
      keyId: key.id,
      status: response.status,
      requestId: request.headers.get("cf-ray") || crypto.randomUUID(),
      upstreamRequestId: response.headers.get("x-request-id") || response.headers.get("x-goog-request-id") || "",
      retryAfter: response.headers.get("retry-after") || "",
      stream: body.stream === true,
      strippedFields,
      restoredThoughtSignatures,
      missingThoughtSignatures,
      ...summarizeUpstreamError(detail),
    }));

    const decision = classifyUpstreamError(response.status, detail, response.headers);
    if (decision.action === "cooldown") {
      timeout.clear();
      soonestRetry = Math.min(soonestRetry, decision.seconds);
      try {
        await stateRequest(env, "/keys/cooldown", {
          method: "POST",
          body: { keyId: key.id, model: body.model, seconds: decision.seconds },
          tenantId,
        });
      } catch {
        releaseLease();
        return error("Key rotation state unavailable.", "service_unavailable", 503);
      }
      continue;
    }

    if (decision.action === "quarantine") {
      timeout.clear();
      soonestRetry = Math.min(soonestRetry, decision.seconds);
      try {
        await stateRequest(env, "/keys/quarantine", {
          method: "POST",
          body: { keyId: key.id, reason: decision.reason, seconds: decision.seconds },
          tenantId,
        });
      } catch {
        releaseLease();
        return error("Key rotation state unavailable.", "service_unavailable", 503);
      }
      continue;
    }

    timeout.reset();
    return responseWithCleanup(response, body.model, timeout, releaseLease);
  }

  releaseLease();
  return error(
    "Every available Google AI Studio key is rate-limited, out of quota, or quarantined.",
    "provider_exhausted",
    503,
    { "retry-after": String(Math.max(1, soonestRetry)) },
  );
}

export { handleChat };
