const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const TRUSTED_PUBLIC_HOSTS = new Set(["generativelanguage.googleapis.com"]);
const DNS_CACHE_TTL_MS = 300_000;
const MAX_DNS_CACHE_ENTRIES = 64;

const cryptoKeyCache = new Map();
const dnsHostCache = new Map();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function error(message, type, status, headers = {}) {
  return json({ error: { message, type } }, status, headers);
}

function schedule(ctx, promise) {
  const safe = Promise.resolve(promise).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(safe);
  return safe;
}

async function readLimited(request, max) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function base64ToBytes(value) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function digestHex(value) {
  const bytes = await digest(value);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function timingSafeEqual(received, expected) {
  const [a, b] = await Promise.all([digest(received), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0 && received.length === expected.length;
}

async function importAesKey(secret) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("Encryption is not configured");
  }
  const cached = cryptoKeyCache.get(secret);
  if (cached) return cached;
  const key = await crypto.subtle.importKey(
    "raw",
    await digest(secret),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  if (cryptoKeyCache.size >= 4) cryptoKeyCache.clear();
  cryptoKeyCache.set(secret, key);
  return key;
}

async function encryptSecret(value, env, id) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`shade-google-key:${id}:v1`);
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    await importAesKey(env.PROVIDER_ENCRYPTION_KEY),
    new TextEncoder().encode(value),
  );
  return `v1.${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(data))}`;
}

async function decryptWithSecret(secret, iv, data, aad) {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    await importAesKey(secret),
    data,
  );
  return new TextDecoder().decode(plain);
}

async function decryptSecret(value, env, id, legacy = false) {
  const [version, ivB64, dataB64] = String(value || "").split(".");
  if (version !== "v1" || !ivB64 || !dataB64) {
    throw new Error("Invalid encrypted key");
  }
  const iv = base64ToBytes(ivB64);
  const data = base64ToBytes(dataB64);
  const aad = new TextEncoder().encode(legacy ? `shade-provider:${id}:v1` : `shade-google-key:${id}:v1`);
  try {
    return await decryptWithSecret(env.PROVIDER_ENCRYPTION_KEY, iv, data, aad);
  } catch (primaryError) {
    if (typeof env.PROVIDER_ENCRYPTION_KEY_PREVIOUS === "string" && env.PROVIDER_ENCRYPTION_KEY_PREVIOUS.length >= 32) {
      return decryptWithSecret(env.PROVIDER_ENCRYPTION_KEY_PREVIOUS, iv, data, aad);
    }
    throw primaryError;
  }
}

function isPublicIPv4(value) {
  const parts = String(value).split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isPublicIPv6(value) {
  const host = String(value).toLowerCase();
  if (!/^[0-9a-f:]+$/.test(host) || host.includes("::ffff:")) return false;
  const first = parseInt(host.split(":")[0] || "0", 16);
  return first >= 0x2000 && first <= 0x3fff && !host.startsWith("2001:db8:") && !host.startsWith("2002:") && !host.startsWith("3fff:");
}

async function assertPublicHost(hostname, { bypassCache = false } = {}) {
  const host = String(hostname || "").toLowerCase();
  if (!bypassCache && TRUSTED_PUBLIC_HOSTS.has(host)) return;
  const now = Date.now();
  if (!bypassCache) {
    const cachedUntil = dnsHostCache.get(host);
    if (cachedUntil && cachedUntil > now) return;
  }
  const lookups = await Promise.all(["A", "AAAA"].map(async type => {
    const query = new URL("https://cloudflare-dns.com/dns-query");
    query.searchParams.set("name", host);
    query.searchParams.set("type", type);
    const response = await fetch(query.toString(), {
      headers: { accept: "application/dns-json" },
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error("DNS safety check unavailable");
    const payload = await response.json();
    if (payload.Status !== 0 && payload.Status !== 3) throw new Error("DNS safety check unavailable");
    const recordType = type === "A" ? 1 : 28;
    return (payload.Answer || []).filter(item => Number(item.type) === recordType).map(item => item.data);
  }));
  const addresses = lookups.flat();
  if (!addresses.length || addresses.some(address => address.includes(":") ? !isPublicIPv6(address) : !isPublicIPv4(address))) {
    dnsHostCache.delete(host);
    throw new Error("Provider hostname must resolve only to public IP addresses");
  }
  if (dnsHostCache.size >= MAX_DNS_CACHE_ENTRIES) dnsHostCache.clear();
  dnsHostCache.set(host, now + DNS_CACHE_TTL_MS);
}

function validateBaseUrl(value) {
  if (typeof value !== "string" || value.length > 500) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !url.hostname.includes(".") || url.hostname.endsWith(".")) {
      return null;
    }
    if (url.port && url.port !== "443") return null;
    const host = url.hostname.toLowerCase();
    if (/(^|\.)(localhost|local|internal|lan|metadata|instance-data|test|invalid|example)(\.|$)/.test(host)) {
      return null;
    }
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":")) return null;
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function clearCachesForTests() {
  dnsHostCache.clear();
  cryptoKeyCache.clear();
}

export {
  DEFAULT_BASE_URL,
  json,
  error,
  schedule,
  readLimited,
  digest,
  digestHex,
  timingSafeEqual,
  encryptSecret,
  decryptSecret,
  assertPublicHost,
  validateBaseUrl,
  clearCachesForTests,
};
