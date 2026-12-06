import { json, error, digest, digestHex, timingSafeEqual, encryptSecret, decryptSecret } from "./http.js";
import { stateRequest } from "./state/gateway-state.js";

const DEFAULT_TENANT_ID = "default";
const SESSION_COOKIE = "shade_session";
const OAUTH_COOKIE = "shade_oauth";
const GOOGLE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const TENANT_ID_RE = /^(default|u_[0-9a-f]{24})$/;
const TENANT_API_KEY_RE = /^sk-shade-(default|u_[0-9a-f]{24})\.([0-9a-f]{48,96})$/;
const SESSION_TOKEN_RE = /^(?:(default|u_[0-9a-f]{24})\.)?([0-9a-f]{64})$/;

function isValidTenantId(value) {
  return typeof value === "string" && TENANT_ID_RE.test(value);
}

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

function randomTokenHex(bytes = 32) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buf, b => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function cookieHeader(name, value, url, { path = "/admin", maxAge = 0, sameSite = "Lax" } = {}) {
  const parts = [
    `${name}=${value}`,
    `Path=${path}`,
    "HttpOnly",
    `SameSite=${sameSite}`,
    `Max-Age=${maxAge}`,
  ];
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

function sessionCookieHeader(value, url, maxAgeSeconds) {
  return cookieHeader(SESSION_COOKIE, value, url, {
    path: "/admin",
    maxAge: maxAgeSeconds,
    sameSite: "Lax",
  });
}

function oauthCookieHeader(value, url, maxAgeSeconds) {
  return cookieHeader(OAUTH_COOKIE, value, url, {
    path: "/auth",
    maxAge: maxAgeSeconds,
    sameSite: "Lax",
  });
}

function isSameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return false;
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  return true;
}

function configuredAdminPin(env) {
  const pin = typeof env?.ADMIN_PIN === "string" ? env.ADMIN_PIN.trim() : "";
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
  const secret = env?.GATEWAY_API_KEY;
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

function isGoogleOAuthConfigured(env) {
  const clientId = typeof env?.GOOGLE_CLIENT_ID === "string" ? env.GOOGLE_CLIENT_ID.trim() : "";
  const clientSecret = typeof env?.GOOGLE_CLIENT_SECRET === "string" ? env.GOOGLE_CLIENT_SECRET.trim() : "";
  return Boolean(clientId && clientSecret);
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isAllowedEmail(email, env) {
  const normalized = normalizeEmail(email);
  if (!normalized || !normalized.includes("@")) return false;
  const owner = normalizeEmail(env?.OWNER_EMAIL);
  if (owner && normalized === owner) return true;
  const raw = typeof env?.ALLOWED_EMAILS === "string" ? env.ALLOWED_EMAILS.trim() : "";
  if (!raw || raw === "*") return true;
  const list = raw.split(",").map(normalizeEmail).filter(Boolean);
  return list.includes("*") || list.includes(normalized);
}

async function resolveTenantIdForGoogleUser(sub, email, env) {
  const owner = normalizeEmail(env?.OWNER_EMAIL);
  if (owner && normalizeEmail(email) === owner) {
    return DEFAULT_TENANT_ID;
  }
  const hash = await digestHex(`google:${String(sub || "").trim()}`);
  return `u_${hash.slice(0, 24)}`;
}

function parseSessionCookie(cookieHeaderValue) {
  const cookies = parseCookies(cookieHeaderValue);
  const raw = cookies[SESSION_COOKIE];
  if (typeof raw !== "string") return null;
  const match = raw.match(SESSION_TOKEN_RE);
  if (!match) return null;
  const tenantId = match[1] || DEFAULT_TENANT_ID;
  const token = match[2];
  return { tenantId, token };
}

async function generateTenantGatewayKey(tenantId, env) {
  if (!isValidTenantId(tenantId)) throw new Error("Invalid tenantId");
  const apiKey = `sk-shade-${tenantId}.${randomTokenHex(24)}`;
  const [tokenHash, encryptedKey] = await Promise.all([
    digestHex(apiKey),
    encryptSecret(apiKey, env, `gateway-key:${tenantId}`),
  ]);
  return { apiKey, tokenHash, encryptedKey };
}

async function ensureTenantGatewayKey(tenantId, env, existingEncrypted = "") {
  if (existingEncrypted) {
    try {
      const decrypted = await decryptSecret(existingEncrypted, env, `gateway-key:${tenantId}`);
      if (decrypted && TENANT_API_KEY_RE.test(decrypted)) return decrypted;
    } catch {}
  }
  const generated = await generateTenantGatewayKey(tenantId, env);
  const saved = await stateRequest(env, "/admin/gateway-key", {
    method: "PUT",
    body: { tokenHash: generated.tokenHash, encryptedKey: generated.encryptedKey },
    tenantId,
  });
  if (!saved.ok) throw new Error("Could not persist tenant gateway key");
  return generated.apiKey;
}

async function resolveClientAuth(request, env) {
  const received = request.headers.get("Authorization") || "";
  const bearer = received.startsWith("Bearer ") ? received.slice(7).trim() : "";

  if (bearer) {
    const tenantMatch = bearer.match(TENANT_API_KEY_RE);
    if (tenantMatch) {
      return {
        ok: true,
        tenantId: tenantMatch[1],
        tokenHash: await digestHex(bearer),
        preverified: false,
      };
    }
  }

  const legacySecret = configuredClientApiKey(env);
  if (legacySecret && received && await timingSafeEqual(received, `Bearer ${legacySecret}`)) {
    return {
      ok: true,
      tenantId: DEFAULT_TENANT_ID,
      tokenHash: null,
      preverified: true,
    };
  }

  if (!legacySecret && !isGoogleOAuthConfigured(env)) {
    return { ok: false, status: 503, message: "Client API key is not configured correctly.", type: "configuration_error" };
  }

  return { ok: false, status: 401, message: "A valid API key is required.", type: "authentication_error" };
}

function redirectWithCookies(location, cookies = []) {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
  });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function googleRedirectUri(url) {
  return `${url.origin}/auth/google/callback`;
}

async function handleGoogleStart(env, url) {
  if (!isGoogleOAuthConfigured(env)) {
    return error("Google Sign-In is not configured on this Worker.", "configuration_error", 503);
  }
  const state = randomTokenHex(24);
  const verifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = bytesToBase64Url(await digest(verifier));
  const payload = JSON.stringify({
    state,
    verifier,
    exp: Date.now() + OAUTH_STATE_TTL_MS,
  });

  let encrypted;
  try {
    encrypted = await encryptSecret(payload, env, "google-oauth-state");
  } catch {
    return error("OAuth encryption is not configured.", "configuration_error", 503);
  }

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", env.GOOGLE_CLIENT_ID.trim());
  authUrl.searchParams.set("redirect_uri", googleRedirectUri(url));
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid email profile");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("prompt", "select_account");

  return redirectWithCookies(authUrl.toString(), [
    oauthCookieHeader(encrypted, url, Math.floor(OAUTH_STATE_TTL_MS / 1000)),
  ]);
}

async function handleGoogleCallback(request, env, url) {
  const clearOAuth = oauthCookieHeader("", url, 0);
  if (!isGoogleOAuthConfigured(env)) {
    return redirectWithCookies("/?auth_error=not_configured", [clearOAuth]);
  }

  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    return redirectWithCookies("/?auth_error=cancelled", [clearOAuth]);
  }

  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const cookies = parseCookies(request.headers.get("Cookie"));
  const encryptedState = cookies[OAUTH_COOKIE];
  if (!code || !state || !encryptedState) {
    return redirectWithCookies("/?auth_error=invalid_state", [clearOAuth]);
  }

  let saved;
  try {
    saved = JSON.parse(await decryptSecret(encryptedState, env, "google-oauth-state"));
  } catch {
    return redirectWithCookies("/?auth_error=invalid_state", [clearOAuth]);
  }

  if (
    !saved ||
    typeof saved.state !== "string" ||
    typeof saved.verifier !== "string" ||
    Date.now() > Number(saved.exp || 0) ||
    !await timingSafeEqual(state, saved.state)
  ) {
    return redirectWithCookies("/?auth_error=invalid_state", [clearOAuth]);
  }

  let tokenData;
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET.trim(),
        redirect_uri: googleRedirectUri(url),
        grant_type: "authorization_code",
        code_verifier: saved.verifier,
      }).toString(),
    });
    if (!tokenRes.ok) {
      return redirectWithCookies("/?auth_error=token_exchange_failed", [clearOAuth]);
    }
    tokenData = await tokenRes.json();
  } catch {
    return redirectWithCookies("/?auth_error=token_exchange_failed", [clearOAuth]);
  }

  const accessToken = typeof tokenData?.access_token === "string" ? tokenData.access_token : "";
  if (!accessToken) {
    return redirectWithCookies("/?auth_error=token_exchange_failed", [clearOAuth]);
  }

  let profile;
  try {
    const profileRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!profileRes.ok) {
      return redirectWithCookies("/?auth_error=profile_failed", [clearOAuth]);
    }
    profile = await profileRes.json();
  } catch {
    return redirectWithCookies("/?auth_error=profile_failed", [clearOAuth]);
  }

  const sub = typeof profile?.sub === "string" ? profile.sub.trim() : "";
  const email = normalizeEmail(profile?.email);
  const name = typeof profile?.name === "string" ? profile.name.trim().slice(0, 120) : "";
  if (!sub || !email || profile?.email_verified !== true) {
    return redirectWithCookies("/?auth_error=unverified_email", [clearOAuth]);
  }
  if (!isAllowedEmail(email, env)) {
    return redirectWithCookies("/?auth_error=not_allowed", [clearOAuth]);
  }

  try {
    const tenantId = await resolveTenantIdForGoogleUser(sub, email, env);
    const token = randomTokenHex(32);
    const tokenHash = await digestHex(token);
    const created = await stateRequest(env, "/auth/session", {
      method: "POST",
      body: {
        tokenHash,
        ttlMs: GOOGLE_SESSION_TTL_MS,
        user: { email, name },
      },
      tenantId,
    });
    if (!created.ok) {
      return redirectWithCookies("/?auth_error=session_failed", [clearOAuth]);
    }

    if (tenantId !== DEFAULT_TENANT_ID || !configuredClientApiKey(env)) {
      const state = await stateRequest(env, "/admin/state?secrets=1", { tenantId });
      if (state.ok) {
        await ensureTenantGatewayKey(tenantId, env, state.data?.encryptedGatewayKey || "");
      }
    }

    const cookieValue = `${tenantId}.${token}`;
    return redirectWithCookies("/", [
      clearOAuth,
      sessionCookieHeader(cookieValue, url, Math.floor(GOOGLE_SESSION_TTL_MS / 1000)),
    ]);
  } catch {
    return redirectWithCookies("/?auth_error=session_failed", [clearOAuth]);
  }
}

async function authRoutes(request, env, url) {
  if (request.method === "GET" && url.pathname === "/auth/config") {
    return json({
      googleEnabled: isGoogleOAuthConfigured(env),
      pinEnabled: Boolean(configuredAdminPin(env)),
      multiTenant: true,
    });
  }
  if (request.method === "GET" && url.pathname === "/auth/google") {
    return handleGoogleStart(env, url);
  }
  if (request.method === "GET" && url.pathname === "/auth/google/callback") {
    return handleGoogleCallback(request, env, url);
  }
  return error("Not found.", "not_found", 404);
}

export {
  DEFAULT_TENANT_ID,
  SESSION_COOKIE,
  OAUTH_COOKIE,
  GOOGLE_SESSION_TTL_MS,
  isValidTenantId,
  parseCookies,
  randomTokenHex,
  sessionCookieHeader,
  isSameOrigin,
  configuredAdminPin,
  configuredClientApiKey,
  isGoogleOAuthConfigured,
  isAllowedEmail,
  resolveTenantIdForGoogleUser,
  parseSessionCookie,
  generateTenantGatewayKey,
  ensureTenantGatewayKey,
  resolveClientAuth,
  authRoutes,
};
