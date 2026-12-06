import { json, error, readLimited, digest, digestHex, timingSafeEqual, encryptSecret, decryptSecret } from "./http.js";
import { stateRequest } from "./state/gateway-state.js";

const DEFAULT_TENANT_ID = "default";
const SESSION_COOKIE = "shade_session";
const OAUTH_COOKIE = "shade_oauth";
const USER_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const PBKDF2_ITERATIONS = 100_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DUMMY_PASSWORD_HASH = "pbkdf2_sha256$100000$000102030405060708090a0b0c0d0e0f$0000000000000000000000000000000000000000000000000000000000000000";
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

function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function derivePbkdf2Hex(password, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hashHex = await derivePbkdf2Hex(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${hashHex}`;
}

async function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 100_000) return false;
  const salt = hexToBytes(parts[2]);
  if (!salt || salt.length < 16 || !/^[0-9a-f]{64}$/.test(parts[3])) return false;
  const derived = await derivePbkdf2Hex(password, salt, iterations);
  return timingSafeEqual(derived, parts[3]);
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip")
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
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

function isGitHubOAuthConfigured(env) {
  const clientId = typeof env?.GITHUB_CLIENT_ID === "string" ? env.GITHUB_CLIENT_ID.trim() : "";
  const clientSecret = typeof env?.GITHUB_CLIENT_SECRET === "string" ? env.GITHUB_CLIENT_SECRET.trim() : "";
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

async function resolveTenantIdForEmail(email, env) {
  const normalized = normalizeEmail(email);
  const owner = normalizeEmail(env?.OWNER_EMAIL);
  if (owner && normalized === owner) {
    return DEFAULT_TENANT_ID;
  }
  const hash = await digestHex(`email:${normalized}`);
  return `u_${hash.slice(0, 24)}`;
}

async function resolveTenantIdForGitHubUser(githubId, verifiedEmail, env) {
  const owner = normalizeEmail(env?.OWNER_EMAIL);
  if (owner && verifiedEmail && normalizeEmail(verifiedEmail) === owner) {
    return DEFAULT_TENANT_ID;
  }
  const hash = await digestHex(`github:${String(githubId || "").trim()}`);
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

  // Multi-tenant email/password auth is always enabled, so only fail-closed on 503 if encryption is missing.
  if (!legacySecret && !isGoogleOAuthConfigured(env) && !(typeof env?.PROVIDER_ENCRYPTION_KEY === "string" && env.PROVIDER_ENCRYPTION_KEY.length >= 32)) {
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
        ttlMs: USER_SESSION_TTL_MS,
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
      sessionCookieHeader(cookieValue, url, Math.floor(USER_SESSION_TTL_MS / 1000)),
    ]);
  } catch {
    return redirectWithCookies("/?auth_error=session_failed", [clearOAuth]);
  }
}

function githubRedirectUri(url) {
  return `${url.origin}/auth/github/callback`;
}

async function handleGitHubStart(env, url) {
  if (!isGitHubOAuthConfigured(env)) {
    return error("GitHub Sign-In is not configured on this Worker.", "configuration_error", 503);
  }
  const state = randomTokenHex(24);
  const payload = JSON.stringify({
    provider: "github",
    state,
    exp: Date.now() + OAUTH_STATE_TTL_MS,
  });

  let encrypted;
  try {
    encrypted = await encryptSecret(payload, env, "github-oauth-state");
  } catch {
    return error("OAuth encryption is not configured.", "configuration_error", 503);
  }

  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID.trim());
  authUrl.searchParams.set("redirect_uri", githubRedirectUri(url));
  authUrl.searchParams.set("scope", "read:user user:email");
  authUrl.searchParams.set("state", state);

  return redirectWithCookies(authUrl.toString(), [
    oauthCookieHeader(encrypted, url, Math.floor(OAUTH_STATE_TTL_MS / 1000)),
  ]);
}

async function handleGitHubCallback(request, env, url) {
  const clearOAuth = oauthCookieHeader("", url, 0);
  if (!isGitHubOAuthConfigured(env)) {
    return redirectWithCookies("/?auth_error=not_configured", [clearOAuth]);
  }

  if (url.searchParams.get("error")) {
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
    saved = JSON.parse(await decryptSecret(encryptedState, env, "github-oauth-state"));
  } catch {
    return redirectWithCookies("/?auth_error=invalid_state", [clearOAuth]);
  }

  if (
    !saved ||
    saved.provider !== "github" ||
    typeof saved.state !== "string" ||
    Date.now() > Number(saved.exp || 0) ||
    !await timingSafeEqual(state, saved.state)
  ) {
    return redirectWithCookies("/?auth_error=invalid_state", [clearOAuth]);
  }

  let tokenData;
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "shade-ai-gateway",
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID.trim(),
        client_secret: env.GITHUB_CLIENT_SECRET.trim(),
        code,
        redirect_uri: githubRedirectUri(url),
      }),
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

  const ghHeaders = {
    authorization: `Bearer ${accessToken}`,
    accept: "application/vnd.github+json",
    "user-agent": "shade-ai-gateway",
  };

  let profile;
  let verifiedEmail = "";
  try {
    const [userRes, emailsRes] = await Promise.all([
      fetch("https://api.github.com/user", { headers: ghHeaders }),
      fetch("https://api.github.com/user/emails", { headers: ghHeaders }),
    ]);
    if (!userRes.ok) {
      return redirectWithCookies("/?auth_error=profile_failed", [clearOAuth]);
    }
    profile = await userRes.json();
    if (emailsRes.ok) {
      const emails = await emailsRes.json();
      if (Array.isArray(emails)) {
        const owner = normalizeEmail(env?.OWNER_EMAIL);
        const ownerMatch = owner && emails.find(e => e?.verified === true && normalizeEmail(e?.email) === owner);
        const primaryVerified = emails.find(e => e?.verified === true && e?.primary === true);
        const anyVerified = emails.find(e => e?.verified === true);
        verifiedEmail = normalizeEmail((ownerMatch || primaryVerified || anyVerified)?.email);
      }
    }
  } catch {
    return redirectWithCookies("/?auth_error=profile_failed", [clearOAuth]);
  }

  const githubId = profile?.id !== undefined && profile?.id !== null ? String(profile.id).trim() : "";
  const login = typeof profile?.login === "string" ? profile.login.trim().slice(0, 80) : "";
  const name = typeof profile?.name === "string" && profile.name.trim() ? profile.name.trim().slice(0, 120) : login;
  const displayIdentity = verifiedEmail || (login ? `@${login}` : "");
  if (!githubId || !displayIdentity) {
    return redirectWithCookies("/?auth_error=profile_failed", [clearOAuth]);
  }

  const allowlistConfigured = typeof env?.ALLOWED_EMAILS === "string" && env.ALLOWED_EMAILS.trim() && env.ALLOWED_EMAILS.trim() !== "*";
  if (allowlistConfigured) {
    if (!verifiedEmail || !isAllowedEmail(verifiedEmail, env)) {
      return redirectWithCookies("/?auth_error=not_allowed", [clearOAuth]);
    }
  }

  try {
    const tenantId = await resolveTenantIdForGitHubUser(githubId, verifiedEmail, env);
    const token = randomTokenHex(32);
    const tokenHash = await digestHex(token);
    const created = await stateRequest(env, "/auth/session", {
      method: "POST",
      body: {
        tokenHash,
        ttlMs: USER_SESSION_TTL_MS,
        user: { email: displayIdentity, name },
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

    return redirectWithCookies("/", [
      clearOAuth,
      sessionCookieHeader(`${tenantId}.${token}`, url, Math.floor(USER_SESSION_TTL_MS / 1000)),
    ]);
  } catch {
    return redirectWithCookies("/?auth_error=session_failed", [clearOAuth]);
  }
}

async function handlePasswordSignup(request, env, url) {
  if (!isSameOrigin(request, url)) {
    return error("Cross-origin signup is not allowed.", "authentication_error", 403);
  }
  let body;
  try {
    const raw = await readLimited(request, 4096);
    if (raw === null) return error("Request body too large.", "invalid_request_error", 413);
    body = JSON.parse(raw);
  } catch {
    return error("Invalid JSON.", "invalid_request_error", 400);
  }

  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || email.length > 200 || !EMAIL_RE.test(email)) {
    return error("Enter a valid email address.", "invalid_request_error", 400);
  }
  if (password.length < 8 || password.length > 128) {
    return error("Password must be between 8 and 128 characters.", "invalid_request_error", 400);
  }
  if (!isAllowedEmail(email, env)) {
    return error("This email is not on the allowlist for this gateway.", "authentication_error", 403);
  }

  const owner = normalizeEmail(env?.OWNER_EMAIL);
  if (owner && email === owner) {
    return error("This email is reserved for the workspace owner. Sign in with your owner PIN.", "authentication_error", 403);
  }

  const tenantId = await resolveTenantIdForEmail(email, env);
  const ip = clientIp(request);

  try {
    const check = await stateRequest(env, "/auth/check", {
      method: "POST",
      body: { ip },
      tenantId,
    });
    if (!check.ok) return error("Auth storage is unavailable.", "service_unavailable", 503);
    if (!check.data.allowed) {
      const retryAfter = Number(check.data.retryAfter || 60);
      return error(
        `Too many attempts. Try again in ${retryAfter}s.`,
        "rate_limit_error",
        429,
        { "retry-after": String(retryAfter) },
      );
    }

    const passwordHash = await hashPassword(password);
    const registered = await stateRequest(env, "/auth/register", {
      method: "POST",
      body: { email, passwordHash },
      tenantId,
    });
    if (registered.status === 409) {
      return error("An account with this email already exists. Sign in instead.", "conflict_error", 409);
    }
    if (!registered.ok) return error("Could not create account.", "service_unavailable", 503);

    const token = randomTokenHex(32);
    const tokenHash = await digestHex(token);
    const created = await stateRequest(env, "/auth/session", {
      method: "POST",
      body: { tokenHash, ip, ttlMs: USER_SESSION_TTL_MS, user: { email } },
      tenantId,
    });
    if (!created.ok) return error("Could not start session.", "service_unavailable", 503);

    await ensureTenantGatewayKey(tenantId, env, "");

    return json(
      { authenticated: true, email, tenantId, expiresAt: created.data.expiresAt },
      201,
      { "set-cookie": sessionCookieHeader(`${tenantId}.${token}`, url, Math.floor(USER_SESSION_TTL_MS / 1000)) },
    );
  } catch {
    return error("Auth storage is unavailable.", "service_unavailable", 503);
  }
}

async function handlePasswordLogin(request, env, url) {
  if (!isSameOrigin(request, url)) {
    return error("Cross-origin login is not allowed.", "authentication_error", 403);
  }
  let body;
  try {
    const raw = await readLimited(request, 4096);
    if (raw === null) return error("Request body too large.", "invalid_request_error", 413);
    body = JSON.parse(raw);
  } catch {
    return error("Invalid JSON.", "invalid_request_error", 400);
  }

  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || email.length > 200 || !EMAIL_RE.test(email) || !password || password.length > 128) {
    return error("Enter your email and password.", "invalid_request_error", 400);
  }
  if (!isAllowedEmail(email, env)) {
    return error("Invalid email or password.", "authentication_error", 401);
  }

  const tenantId = await resolveTenantIdForEmail(email, env);
  const ip = clientIp(request);

  try {
    const check = await stateRequest(env, "/auth/check", {
      method: "POST",
      body: { ip },
      tenantId,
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

    const creds = await stateRequest(env, "/auth/credentials", { tenantId });
    if (!creds.ok) return error("Auth storage is unavailable.", "service_unavailable", 503);

    const storedHash = creds.data?.passwordHash || DUMMY_PASSWORD_HASH;
    const passwordMatches = await verifyPassword(password, storedHash);
    const valid = Boolean(creds.data?.exists) && passwordMatches;

    if (!valid) {
      const failed = await stateRequest(env, "/auth/failure", {
        method: "POST",
        body: { ip },
        tenantId,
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
      return error("Invalid email or password.", "authentication_error", 401);
    }

    const token = randomTokenHex(32);
    const tokenHash = await digestHex(token);
    const created = await stateRequest(env, "/auth/session", {
      method: "POST",
      body: { tokenHash, ip, ttlMs: USER_SESSION_TTL_MS, user: { email } },
      tenantId,
    });
    if (!created.ok) return error("Could not start session.", "service_unavailable", 503);

    if (tenantId !== DEFAULT_TENANT_ID || !configuredClientApiKey(env)) {
      const state = await stateRequest(env, "/admin/state?secrets=1", { tenantId });
      if (state.ok) {
        await ensureTenantGatewayKey(tenantId, env, state.data?.encryptedGatewayKey || "");
      }
    }

    return json(
      { authenticated: true, email, tenantId, expiresAt: created.data.expiresAt },
      200,
      { "set-cookie": sessionCookieHeader(`${tenantId}.${token}`, url, Math.floor(USER_SESSION_TTL_MS / 1000)) },
    );
  } catch {
    return error("Auth storage is unavailable.", "service_unavailable", 503);
  }
}

async function authRoutes(request, env, url) {
  if (request.method === "GET" && url.pathname === "/auth/config") {
    return json({
      passwordEnabled: true,
      githubEnabled: isGitHubOAuthConfigured(env),
      googleEnabled: isGoogleOAuthConfigured(env),
      pinEnabled: Boolean(configuredAdminPin(env)),
      multiTenant: true,
    });
  }
  if (request.method === "POST" && url.pathname === "/auth/signup") {
    return handlePasswordSignup(request, env, url);
  }
  if (request.method === "POST" && url.pathname === "/auth/login") {
    return handlePasswordLogin(request, env, url);
  }
  if (request.method === "GET" && url.pathname === "/auth/github") {
    return handleGitHubStart(env, url);
  }
  if (request.method === "GET" && url.pathname === "/auth/github/callback") {
    return handleGitHubCallback(request, env, url);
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
  USER_SESSION_TTL_MS,
  isValidTenantId,
  parseCookies,
  randomTokenHex,
  hashPassword,
  verifyPassword,
  sessionCookieHeader,
  isSameOrigin,
  configuredAdminPin,
  configuredClientApiKey,
  isGoogleOAuthConfigured,
  isGitHubOAuthConfigured,
  isAllowedEmail,
  resolveTenantIdForGoogleUser,
  resolveTenantIdForEmail,
  resolveTenantIdForGitHubUser,
  parseSessionCookie,
  generateTenantGatewayKey,
  ensureTenantGatewayKey,
  resolveClientAuth,
  authRoutes,
};
