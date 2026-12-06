import { digestHex } from "../http.js";

const MAX_TOOL_CALL_ID_LENGTH = 256;
const MAX_THOUGHT_SIGNATURE_LENGTH = 16384;

function normalizeModelId(model) {
  return String(model || "").trim().replace(/^models\//, "");
}

function retryAfterSeconds(value) {
  if (!value) return 60;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.max(1, Math.min(3600, Math.ceil(n)));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(1, Math.min(3600, Math.ceil((date - Date.now()) / 1000))) : 60;
}

function isBillingFailure(status, text) {
  if (status === 402) return true;
  if (status !== 403) return false;
  return /(billing|credit|spending.?cap|budget|payment.?required|insufficient.?(funds|credit|balance))/i.test(text || "");
}

function isQuotaFailure(status, text) {
  if (status === 429) return true;
  if (status !== 403 || isBillingFailure(status, text)) return false;
  return /(quota|resource_exhausted|rate.?limit|billing|exceeded.*(limit|quota)|limit.*exceeded)/i.test(text || "");
}

function isAuthFailure(status, text) {
  if (status === 401) return true;
  if (status !== 403 || isQuotaFailure(status, text) || isBillingFailure(status, text)) return false;
  return /(api.?key.?(invalid|expired|not.?valid|revoked|suspended)|invalid.?api.?key|unauthenticated|api_key_invalid|key.?expired|key.?revoked)/i.test(text || "");
}

function classifyUpstreamError(status, detail, headers) {
  if (isBillingFailure(status, detail)) {
    return {
      action: "quarantine",
      reason: "billing_exhausted",
      seconds: 3600,
    };
  }
  if (isQuotaFailure(status, detail)) {
    return {
      action: "cooldown",
      reason: "quota",
      seconds: status === 429 ? retryAfterSeconds(headers?.get?.("retry-after")) : 900,
    };
  }
  if (isAuthFailure(status, detail)) {
    return {
      action: "quarantine",
      reason: "auth_invalid",
      seconds: 3600,
    };
  }
  return { action: "passthrough" };
}

async function thoughtSignatureHash(model, toolCallId) {
  return digestHex(`${normalizeModelId(model)}\n${toolCallId}`);
}

function collectMissingThoughtCallIds(body) {
  const missing = [];
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (
        typeof call?.id === "string" &&
        call.id &&
        call.id.length <= MAX_TOOL_CALL_ID_LENGTH &&
        !call?.extra_content?.google?.thought_signature
      ) {
        missing.push(call.id);
      }
    }
  }
  return missing;
}

function normalizeChatRequest(body, rawBody, signaturesById = new Map()) {
  const strippedFields = [];
  const missingIds = collectMissingThoughtCallIds(body);
  let forwarded = body;
  let restoredCount = 0;

  if (missingIds.length && signaturesById.size) {
    const messages = body.messages.map(message => {
      if (message?.role !== "assistant" || !Array.isArray(message.tool_calls)) return message;
      let changed = false;
      const tool_calls = message.tool_calls.map(call => {
        const signature = signaturesById.get(call?.id);
        if (!signature || call?.extra_content?.google?.thought_signature) return call;
        const extra = call.extra_content && typeof call.extra_content === "object" ? call.extra_content : {};
        const google = extra.google && typeof extra.google === "object" ? extra.google : {};
        changed = true;
        restoredCount++;
        return {
          ...call,
          extra_content: { ...extra, google: { ...google, thought_signature: signature } },
        };
      });
      return changed ? { ...message, tool_calls } : message;
    });
    if (restoredCount > 0) forwarded = { ...forwarded, messages };
  }

  if (Object.prototype.hasOwnProperty.call(forwarded, "prompt_cache_key")) {
    if (forwarded === body) forwarded = { ...forwarded };
    delete forwarded.prompt_cache_key;
    strippedFields.push("prompt_cache_key");
  }

  // Gemini's OpenAI-compat endpoint can reject an empty assistant content field
  // when that same message carries tool_calls. Omit only that empty field.
  const hasEmptyToolContent = Array.isArray(forwarded.messages) && forwarded.messages.some(
    message => message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length && message.content === "",
  );
  if (hasEmptyToolContent) {
    if (forwarded === body) forwarded = { ...forwarded };
    forwarded.messages = forwarded.messages.map(message => {
      if (message?.role !== "assistant" || !Array.isArray(message.tool_calls) || !message.tool_calls.length || message.content !== "") {
        return message;
      }
      const normalized = { ...message };
      delete normalized.content;
      return normalized;
    });
    strippedFields.push("empty_assistant_tool_content");
  }

  return {
    upstreamBody: forwarded === body ? rawBody : JSON.stringify(forwarded),
    strippedFields,
    restoredThoughtSignatures: restoredCount,
    missingThoughtSignatures: missingIds.length - restoredCount,
  };
}

function extractThoughtSignatures(payload, fallbackModel, idsByIndex = new Map()) {
  const captured = [];
  let observed = 0;
  let signatures = 0;
  let idsResolved = 0;
  const effectiveModel = payload?.model || fallbackModel || "";

  for (const choice of Array.isArray(payload?.choices) ? payload.choices : []) {
    const deltaCalls = Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : [];
    const messageCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
    for (const call of [...deltaCalls, ...messageCalls]) {
      observed++;
      if (typeof call?.id === "string" && Number.isInteger(call?.index)) {
        idsByIndex.set(call.index, call.id);
      }
      const id = typeof call?.id === "string"
        ? call.id
        : Number.isInteger(call?.index) ? idsByIndex.get(call.index) : null;
      const signature = call?.extra_content?.google?.thought_signature;
      if (typeof signature === "string" && signature && signature.length <= MAX_THOUGHT_SIGNATURE_LENGTH) {
        signatures++;
        if (id && id.length <= MAX_TOOL_CALL_ID_LENGTH) {
          idsResolved++;
          captured.push({ model: effectiveModel, toolCallId: id, signature });
        }
      }
    }
  }
  return { captured, observed, signatures, idsResolved };
}

function normalizeToolCallStream(response, model, onSignatures) {
  const contentType = response.headers.get("content-type") || "";
  if (!response.body || !/text\/event-stream/i.test(contentType)) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let hasToolCalls = false;
  let ended = false;
  const toolCallIdsByIndex = new Map();

  function transformEvent(event) {
    const lines = event.split(/\r?\n/);
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return event;
    const raw = dataLines.join("\n");
    if (!raw || raw === "[DONE]") return event;

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return event;
    }

    const extracted = extractThoughtSignatures(payload, model, toolCallIdsByIndex);
    if (extracted.captured.length && typeof onSignatures === "function") {
      onSignatures(extracted.captured);
    }

    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    for (const choice of choices) {
      if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length) {
        hasToolCalls = true;
      }
    }
    if (hasToolCalls) {
      let changed = false;
      for (const choice of choices) {
        if (choice?.finish_reason === "stop") {
          choice.finish_reason = "tool_calls";
          changed = true;
        }
      }
      if (changed) {
        const serialized = JSON.stringify(payload);
        let replaced = false;
        return lines.map(line => {
          if (!replaced && line.startsWith("data:")) {
            replaced = true;
            return "data: " + serialized;
          }
          return line;
        }).join("\n");
      }
    }
    return event;
  }

  const stream = new ReadableStream({
    async pull(controller) {
      if (ended) return;
      try {
        while (true) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (match) {
            const end = match.index + match[0].length;
            const event = buffer.slice(0, end);
            buffer = buffer.slice(end);
            controller.enqueue(encoder.encode(transformEvent(event)));
            return;
          }
          const { value, done } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer) controller.enqueue(encoder.encode(transformEvent(buffer)));
            ended = true;
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
        }
      } catch (cause) {
        ended = true;
        controller.error(cause);
      }
    },
    async cancel(reason) {
      ended = true;
      await reader.cancel(reason);
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function normalizeModelRow(row, provider = "google") {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const sourceId = row.id || row.name;
  if (typeof sourceId !== "string" || !sourceId.trim()) return null;
  const id = normalizeModelId(sourceId);
  return { ...row, id, object: row.object || "model", owned_by: row.owned_by || provider };
}

async function fetchModelPage(url, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { headers, signal: controller.signal, redirect: "manual" });
    if (!response.ok) return null;
    const payload = await response.json();
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverModels(baseUrl, apiKey) {
  const headers = { authorization: `Bearer ${apiKey}`, accept: "application/json" };
  const discovered = new Map();

  const compatible = await fetchModelPage(`${baseUrl}/models`, headers);
  const compatibleRows = Array.isArray(compatible?.data)
    ? compatible.data
    : Array.isArray(compatible?.models) ? compatible.models : [];
  for (const row of compatibleRows) {
    const model = normalizeModelRow(row);
    if (model) discovered.set(model.id, model);
  }

  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return [...discovered.values()].slice(0, 1000);
  }

  if (base.hostname === "generativelanguage.googleapis.com") {
    let pageToken = "";
    for (let page = 0; page < 20; page++) {
      const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
      url.searchParams.set("pageSize", "1000");
      url.searchParams.set("key", apiKey);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const payload = await fetchModelPage(url.toString(), { accept: "application/json" });
      if (!payload) break;
      for (const row of Array.isArray(payload.models) ? payload.models : []) {
        const model = normalizeModelRow(row);
        if (model) discovered.set(model.id, { ...discovered.get(model.id), ...model });
      }
      pageToken = typeof payload.nextPageToken === "string" ? payload.nextPageToken : "";
      if (!pageToken) break;
    }
  }
  return [...discovered.values()].slice(0, 1000);
}

function summarizeUpstreamError(detail) {
  try {
    const payload = JSON.parse(detail);
    const root = Array.isArray(payload) ? payload[0] : payload;
    const upstreamError = root?.error || root;
    const providerMessage = typeof upstreamError?.message === "string"
      ? upstreamError.message
      : typeof root?.message === "string" ? root.message : "";
    return {
      bodyFormat: "json",
      upstreamCode: ["number", "string"].includes(typeof upstreamError?.code) ? String(upstreamError.code).slice(0, 64) : undefined,
      upstreamStatus: ["number", "string"].includes(typeof upstreamError?.status) ? String(upstreamError.status).slice(0, 64) : undefined,
      upstreamType: typeof upstreamError?.type === "string" ? upstreamError.type.slice(0, 64) : undefined,
      errorMessage: providerMessage
        ? providerMessage.replace(/["'][^"']{1,80}["']/g, "[value]").replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]").slice(0, 180)
        : undefined,
      reasons: Array.isArray(upstreamError?.details)
        ? upstreamError.details.map(item => item?.reason).filter(value => typeof value === "string").slice(0, 5)
        : undefined,
    };
  } catch {
    return { bodyFormat: "text", bodyLength: detail.length };
  }
}

export {
  normalizeModelId,
  retryAfterSeconds,
  isQuotaFailure,
  isBillingFailure,
  isAuthFailure,
  classifyUpstreamError,
  thoughtSignatureHash,
  collectMissingThoughtCallIds,
  normalizeChatRequest,
  extractThoughtSignatures,
  normalizeToolCallStream,
  discoverModels,
  summarizeUpstreamError,
};
