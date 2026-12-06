import { DEFAULT_BASE_URL, json, error, timingSafeEqual } from "../http.js";
import { normalizeModelId } from "../providers/gemini.js";

const LEASE_TTL_MS = 180_000;
const THOUGHT_SIGNATURE_TTL_SECONDS = 1800;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const IP_LOCKOUT_THRESHOLD = 5;
const GLOBAL_LOCKOUT_THRESHOLD = 15;
const IP_LOCKOUT_BACKOFF_SECONDS = [60, 300, 900, 3600];

class GatewayState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.leases = new Map();
    this.lastPruneAt = 0;
    this.#initSchema();
  }

  #initSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_keys (
        id TEXT PRIMARY KEY,
        encrypted_key TEXT NOT NULL,
        legacy INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS key_cooldowns (
        key_id TEXT NOT NULL,
        model TEXT NOT NULL,
        until_ms INTEGER NOT NULL,
        PRIMARY KEY (key_id, model)
      );
      CREATE TABLE IF NOT EXISTS key_quarantine (
        key_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        until_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_catalog (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        base_url TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thought_signatures (
        hash TEXT PRIMARY KEY,
        signature TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_attempts (
        scope TEXT PRIMARY KEY,
        failures INTEGER NOT NULL,
        locked_until INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cooldowns_until ON key_cooldowns (until_ms);
      CREATE INDEX IF NOT EXISTS idx_signatures_expires ON thought_signatures (expires_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON admin_sessions (expires_at);
    `);
  }

  #getSetting(key, fallback = null) {
    const rows = this.sql.exec("SELECT value FROM settings WHERE key = ?", key).toArray();
    return rows.length ? rows[0].value : fallback;
  }

  #setSetting(key, value) {
    this.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      String(value),
    );
  }

  #getBaseUrl() {
    return (this.#getSetting("base_url", DEFAULT_BASE_URL) || DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  #nextRotation() {
    const current = Number(this.#getSetting("rotation_index", "0")) || 0;
    const next = (current + 1) % 1_000_000_000;
    this.#setSetting("rotation_index", String(next));
    return current;
  }

  #pruneExpired(now) {
    for (const [leaseId, lease] of this.leases) {
      if (lease.expiresAt <= now) this.leases.delete(leaseId);
    }
    if (now - this.lastPruneAt < 30_000) return;
    this.lastPruneAt = now;
    this.sql.exec("DELETE FROM key_cooldowns WHERE until_ms <= ?", now);
    this.sql.exec("DELETE FROM key_quarantine WHERE until_ms <= ?", now);
    this.sql.exec("DELETE FROM thought_signatures WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM admin_sessions WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM auth_attempts WHERE locked_until <= ? AND updated_at <= ?", now, now - ATTEMPT_WINDOW_MS);
  }

  #inFlightCounts(now) {
    const counts = new Map();
    for (const [leaseId, lease] of this.leases) {
      if (lease.expiresAt <= now) {
        this.leases.delete(leaseId);
        continue;
      }
      counts.set(lease.keyId, (counts.get(lease.keyId) || 0) + 1);
    }
    return counts;
  }

  #handleHealth() {
    const row = this.sql.exec("SELECT COUNT(*) AS count FROM provider_keys").toArray()[0];
    return json({ status: "ok", storage: "sqlite-do", configuredKeys: Number(row?.count || 0) });
  }

  #handleAuthCheck(body) {
    const now = Date.now();
    this.#pruneExpired(now);
    const ipScope = `ip:${String(body?.ip || "unknown").slice(0, 64)}`;
    const rows = this.sql.exec(
      "SELECT scope, locked_until FROM auth_attempts WHERE scope IN (?, 'global') AND locked_until > ?",
      ipScope,
      now,
    ).toArray();
    if (rows.length) {
      const maxLockedUntil = Math.max(...rows.map(r => Number(r.locked_until)));
      const retryAfter = Math.max(1, Math.ceil((maxLockedUntil - now) / 1000));
      return json({ allowed: false, retryAfter });
    }
    return json({ allowed: true, retryAfter: 0 });
  }

  #recordScopeFailure(scope, now, threshold, lockSecondsFn) {
    const rows = this.sql.exec(
      "SELECT failures, locked_until, updated_at FROM auth_attempts WHERE scope = ?",
      scope,
    ).toArray();
    let failures = 1;
    if (rows.length && now - Number(rows[0].updated_at) <= ATTEMPT_WINDOW_MS) {
      failures = Number(rows[0].failures) + 1;
    }
    let lockedUntil = 0;
    if (failures >= threshold) {
      lockedUntil = now + lockSecondsFn(failures) * 1000;
    }
    this.sql.exec(
      `INSERT INTO auth_attempts (scope, failures, locked_until, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET failures = excluded.failures, locked_until = MAX(auth_attempts.locked_until, excluded.locked_until), updated_at = excluded.updated_at`,
      scope,
      failures,
      lockedUntil,
      now,
    );
    return { failures, lockedUntil };
  }

  #handleAuthFailure(body) {
    const now = Date.now();
    const ipScope = `ip:${String(body?.ip || "unknown").slice(0, 64)}`;
    const ipState = this.#recordScopeFailure(ipScope, now, IP_LOCKOUT_THRESHOLD, failures => {
      const idx = Math.min(IP_LOCKOUT_BACKOFF_SECONDS.length - 1, failures - IP_LOCKOUT_THRESHOLD);
      return IP_LOCKOUT_BACKOFF_SECONDS[idx];
    });
    const globalState = this.#recordScopeFailure("global", now, GLOBAL_LOCKOUT_THRESHOLD, () => 900);
    const maxLockedUntil = Math.max(ipState.lockedUntil, globalState.lockedUntil);
    const retryAfter = maxLockedUntil > now ? Math.max(1, Math.ceil((maxLockedUntil - now) / 1000)) : 0;
    return json({ locked: retryAfter > 0, retryAfter, failures: ipState.failures });
  }

  #handleCreateSession(body) {
    const tokenHash = typeof body?.tokenHash === "string" ? body.tokenHash : "";
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) {
      return error("Invalid session hash.", "invalid_request_error", 400);
    }
    const now = Date.now();
    const ttlMs = Math.max(60_000, Math.min(7 * 24 * 60 * 60 * 1000, Number(body?.ttlMs) || SESSION_TTL_MS));
    const expiresAt = now + ttlMs;
    if (body?.ip) {
      const ipScope = `ip:${String(body.ip).slice(0, 64)}`;
      this.sql.exec("DELETE FROM auth_attempts WHERE scope = ?", ipScope);
    }
    if (typeof body?.user?.email === "string" && body.user.email.trim()) {
      this.#setSetting("user_email", body.user.email.trim().slice(0, 200));
    }
    if (typeof body?.user?.name === "string" && body.user.name.trim()) {
      this.#setSetting("user_name", body.user.name.trim().slice(0, 120));
    }
    this.sql.exec("DELETE FROM admin_sessions WHERE expires_at <= ?", now);
    this.sql.exec(
      "INSERT INTO admin_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)",
      tokenHash,
      expiresAt,
      now,
    );
    return json({ ok: true, expiresAt });
  }

  #handleVerifySession(body) {
    const tokenHash = typeof body?.tokenHash === "string" ? body.tokenHash : "";
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) return json({ valid: false });
    const now = Date.now();
    const rows = this.sql.exec(
      "SELECT expires_at FROM admin_sessions WHERE token_hash = ? AND expires_at > ?",
      tokenHash,
      now,
    ).toArray();
    return json({ valid: rows.length > 0 });
  }

  #handleDeleteSession(body) {
    const tokenHash = typeof body?.tokenHash === "string" ? body.tokenHash : "";
    if (/^[0-9a-f]{64}$/.test(tokenHash)) {
      this.sql.exec("DELETE FROM admin_sessions WHERE token_hash = ?", tokenHash);
    }
    return json({ ok: true });
  }

  #handleRegisterAccount(body) {
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 200) : "";
    const passwordHash = typeof body?.passwordHash === "string" ? body.passwordHash.trim() : "";
    if (!email || !passwordHash.startsWith("pbkdf2_sha256$")) {
      return error("Invalid account registration payload.", "invalid_request_error", 400);
    }
    const existing = this.#getSetting("password_hash", "");
    if (existing) {
      return error("An account with this email already exists. Sign in instead.", "conflict_error", 409);
    }
    this.#setSetting("user_email", email);
    this.#setSetting("password_hash", passwordHash);
    if (typeof body?.name === "string" && body.name.trim()) {
      this.#setSetting("user_name", body.name.trim().slice(0, 120));
    }
    return json({ registered: true }, 201);
  }

  #handleGetCredentials() {
    const passwordHash = this.#getSetting("password_hash", "") || null;
    const email = this.#getSetting("user_email", "") || null;
    return json({ exists: Boolean(passwordHash), passwordHash, email });
  }

  #handleSetPassword(body) {
    const passwordHash = typeof body?.passwordHash === "string" ? body.passwordHash.trim() : "";
    if (!passwordHash.startsWith("pbkdf2_sha256$")) {
      return error("Invalid password hash.", "invalid_request_error", 400);
    }
    this.#setSetting("password_hash", passwordHash);
    if (typeof body?.email === "string" && body.email.trim()) {
      this.#setSetting("user_email", body.email.trim().toLowerCase().slice(0, 200));
    }
    return json({ saved: true });
  }

  async #verifyGatewayKeyHash(tokenHash) {
    if (typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) return false;
    const expected = this.#getSetting("gateway_api_key_hash", "");
    if (!expected || !/^[0-9a-f]{64}$/.test(expected)) return false;
    return timingSafeEqual(tokenHash, expected);
  }

  async #handleVerifyApiKey(body) {
    const valid = await this.#verifyGatewayKeyHash(body?.tokenHash);
    return json({ valid });
  }

  #handleSetGatewayKey(body) {
    const tokenHash = typeof body?.tokenHash === "string" ? body.tokenHash : "";
    const encryptedKey = typeof body?.encryptedKey === "string" ? body.encryptedKey : "";
    if (!/^[0-9a-f]{64}$/.test(tokenHash) || !encryptedKey.startsWith("v1.")) {
      return error("Invalid gateway key payload.", "invalid_request_error", 400);
    }
    this.#setSetting("gateway_api_key_hash", tokenHash);
    this.#setSetting("gateway_api_key_enc", encryptedKey);
    return json({ saved: true });
  }

  async #handleChatPlan(body) {
    if (body?.authTokenHash !== undefined && body?.authTokenHash !== null) {
      if (!await this.#verifyGatewayKeyHash(body.authTokenHash)) {
        return error("A valid API key is required.", "authentication_error", 401);
      }
    }
    const now = Date.now();
    this.#pruneExpired(now);

    const model = normalizeModelId(body?.model);
    const baseUrl = this.#getBaseUrl();
    const allKeys = this.sql.exec(
      "SELECT id, encrypted_key, legacy FROM provider_keys ORDER BY created_at ASC, id ASC",
    ).toArray();

    const activeCooldowns = new Map(
      this.sql.exec(
        "SELECT key_id, until_ms FROM key_cooldowns WHERE model = ? AND until_ms > ?",
        model,
        now,
      ).toArray().map(row => [row.key_id, Number(row.until_ms)]),
    );

    const activeQuarantines = new Map(
      this.sql.exec(
        "SELECT key_id, until_ms FROM key_quarantine WHERE until_ms > ?",
        now,
      ).toArray().map(row => [row.key_id, Number(row.until_ms)]),
    );

    const ready = [];
    let soonestAvailable = Infinity;

    for (const row of allKeys) {
      const blockedUntil = Math.max(activeCooldowns.get(row.id) || 0, activeQuarantines.get(row.id) || 0);
      if (blockedUntil > now) {
        if (blockedUntil < soonestAvailable) soonestAvailable = blockedUntil;
        continue;
      }
      ready.push({
        id: row.id,
        encryptedKey: row.encrypted_key,
        legacy: Boolean(row.legacy),
      });
    }

    let orderedKeys = [];
    let leaseId = null;
    if (ready.length) {
      const inFlight = this.#inFlightCounts(now);
      const offset = this.#nextRotation() % ready.length;
      const rotated = [...ready.slice(offset), ...ready.slice(0, offset)];
      orderedKeys = rotated.sort((a, b) => (inFlight.get(a.id) || 0) - (inFlight.get(b.id) || 0));
      leaseId = crypto.randomUUID();
      this.leases.set(leaseId, { keyId: orderedKeys[0].id, expiresAt: now + LEASE_TTL_MS });
    }

    const signatures = {};
    const hashes = Array.isArray(body?.signatureHashes)
      ? [...new Set(body.signatureHashes.filter(h => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)))].slice(0, 64)
      : [];
    if (hashes.length) {
      const placeholders = hashes.map(() => "?").join(", ");
      const rows = this.sql.exec(
        `SELECT hash, signature FROM thought_signatures WHERE expires_at > ? AND hash IN (${placeholders})`,
        now,
        ...hashes,
      ).toArray();
      for (const row of rows) signatures[row.hash] = row.signature;
    }

    const retryAfter = Number.isFinite(soonestAvailable)
      ? Math.max(1, Math.ceil((soonestAvailable - now) / 1000))
      : 60;

    return json({
      leaseId,
      baseUrl,
      totalKeys: allKeys.length,
      orderedKeys,
      retryAfter,
      signatures,
    });
  }

  #handleChatRelease(body) {
    if (typeof body?.leaseId === "string") this.leases.delete(body.leaseId);
    return json({ ok: true });
  }

  #handleCooldown(body) {
    const keyId = typeof body?.keyId === "string" ? body.keyId : "";
    const model = normalizeModelId(body?.model);
    if (!keyId || !model) return error("Missing keyId or model.", "invalid_request_error", 400);
    const seconds = Math.max(60, Math.min(3600, Math.ceil(Number(body?.seconds) || 60)));
    const until = Date.now() + seconds * 1000;
    this.sql.exec(
      `INSERT INTO key_cooldowns (key_id, model, until_ms) VALUES (?, ?, ?)
       ON CONFLICT(key_id, model) DO UPDATE SET until_ms = MAX(key_cooldowns.until_ms, excluded.until_ms)`,
      keyId,
      model,
      until,
    );
    return json({ ok: true, until });
  }

  #handleQuarantine(body) {
    const keyId = typeof body?.keyId === "string" ? body.keyId : "";
    if (!keyId) return error("Missing keyId.", "invalid_request_error", 400);
    const seconds = Math.max(60, Math.min(86400, Math.ceil(Number(body?.seconds) || 3600)));
    const reason = typeof body?.reason === "string" ? body.reason.slice(0, 64) : "auth_invalid";
    const until = Date.now() + seconds * 1000;
    this.sql.exec(
      `INSERT INTO key_quarantine (key_id, reason, until_ms) VALUES (?, ?, ?)
       ON CONFLICT(key_id) DO UPDATE SET reason = excluded.reason, until_ms = MAX(key_quarantine.until_ms, excluded.until_ms)`,
      keyId,
      reason,
      until,
    );
    return json({ ok: true, until });
  }

  #handleKeyReset(body) {
    const keyId = typeof body?.keyId === "string" ? body.keyId : "";
    if (!keyId) return error("Missing keyId.", "invalid_request_error", 400);
    const exists = this.sql.exec("SELECT id FROM provider_keys WHERE id = ?", keyId).toArray();
    if (!exists.length) return error("Key not found.", "not_found", 404);
    this.sql.exec("DELETE FROM key_cooldowns WHERE key_id = ?", keyId);
    this.sql.exec("DELETE FROM key_quarantine WHERE key_id = ?", keyId);
    return json({ reset: true, id: keyId });
  }

  #handleSaveSignatures(body) {
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    const now = Date.now();
    this.#pruneExpired(now);
    let saved = 0;
    for (const entry of entries.slice(0, 64)) {
      if (
        typeof entry?.hash !== "string" ||
        !/^[0-9a-f]{64}$/.test(entry.hash) ||
        typeof entry?.signature !== "string" ||
        !entry.signature ||
        entry.signature.length > 16384
      ) {
        continue;
      }
      const ttl = Math.max(60, Math.min(7200, Number(entry.ttlSeconds) || THOUGHT_SIGNATURE_TTL_SECONDS));
      this.sql.exec(
        `INSERT INTO thought_signatures (hash, signature, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(hash) DO UPDATE SET signature = excluded.signature, expires_at = excluded.expires_at`,
        entry.hash,
        entry.signature,
        now + ttl * 1000,
      );
      saved++;
    }
    return json({ saved });
  }

  #handleGetModels() {
    const baseUrl = this.#getBaseUrl();
    const rows = this.sql.exec("SELECT base_url, data_json, updated_at FROM model_catalog WHERE id = 1").toArray();
    if (!rows.length || rows[0].base_url !== baseUrl) {
      return json({ baseUrl, updatedAt: 0, data: [] });
    }
    let data = [];
    try {
      data = JSON.parse(rows[0].data_json);
    } catch {
      data = [];
    }
    return json({ baseUrl, updatedAt: Number(rows[0].updated_at || 0), data: Array.isArray(data) ? data : [] });
  }

  #handlePutModels(body) {
    const baseUrl = (typeof body?.baseUrl === "string" && body.baseUrl ? body.baseUrl : this.#getBaseUrl()).replace(/\/+$/, "");
    const data = Array.isArray(body?.data) ? body.data.slice(0, 1000) : [];
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO model_catalog (id, base_url, data_json, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url, data_json = excluded.data_json, updated_at = excluded.updated_at`,
      baseUrl,
      JSON.stringify(data),
      now,
    );
    return json({ saved: true, count: data.length, updatedAt: now });
  }

  #handleAdminState(includeSecrets = false) {
    const now = Date.now();
    this.#pruneExpired(now);
    const baseUrl = this.#getBaseUrl();
    const rows = this.sql.exec(
      "SELECT id, encrypted_key, legacy, created_at FROM provider_keys ORDER BY created_at ASC, id ASC",
    ).toArray();

    const cooldownRows = this.sql.exec(
      "SELECT key_id, MAX(until_ms) AS max_until, COUNT(*) AS model_count FROM key_cooldowns WHERE until_ms > ? GROUP BY key_id",
      now,
    ).toArray();
    const cooldowns = new Map(cooldownRows.map(r => [r.key_id, { until: Number(r.max_until), models: Number(r.model_count) }]));

    const quarantineRows = this.sql.exec(
      "SELECT key_id, reason, until_ms FROM key_quarantine WHERE until_ms > ?",
      now,
    ).toArray();
    const quarantines = new Map(quarantineRows.map(r => [r.key_id, { reason: r.reason, until: Number(r.until_ms) }]));

    const keys = rows.map((row, index) => {
      const q = quarantines.get(row.id);
      const c = cooldowns.get(row.id);
      const status = q ? "quarantined" : c ? "cooldown" : "ready";
      return {
        id: row.id,
        label: `Key ${index + 1}`,
        configured: Boolean(row.encrypted_key),
        status,
        cooldownUntil: c?.until || 0,
        cooldownModels: c?.models || 0,
        quarantinedUntil: q?.until || 0,
        quarantineReason: q?.reason || null,
        ...(includeSecrets ? { encryptedKey: row.encrypted_key, legacy: Boolean(row.legacy) } : {}),
      };
    });

    const catalogRows = this.sql.exec("SELECT base_url, data_json, updated_at FROM model_catalog WHERE id = 1").toArray();
    let modelCount = 0;
    let modelsUpdatedAt = 0;
    if (catalogRows.length && catalogRows[0].base_url === baseUrl) {
      modelsUpdatedAt = Number(catalogRows[0].updated_at || 0);
      try {
        const parsed = JSON.parse(catalogRows[0].data_json);
        modelCount = Array.isArray(parsed) ? parsed.length : 0;
      } catch {
        modelCount = 0;
      }
    }

    const email = this.#getSetting("user_email", "") || null;
    const name = this.#getSetting("user_name", "") || null;
    const encryptedGatewayKey = includeSecrets ? (this.#getSetting("gateway_api_key_enc", "") || "") : undefined;
    return json({
      baseUrl,
      keys,
      modelCount,
      modelsUpdatedAt,
      user: email ? { email, name } : null,
      ...(includeSecrets ? { encryptedGatewayKey } : {}),
    });
  }

  #handleSetBaseUrl(body) {
    const baseUrl = typeof body?.baseUrl === "string" ? body.baseUrl.replace(/\/+$/, "") : "";
    if (!baseUrl) return error("Missing baseUrl.", "invalid_request_error", 400);
    const previous = this.#getBaseUrl();
    this.#setSetting("base_url", baseUrl);
    if (previous !== baseUrl) {
      this.sql.exec("DELETE FROM model_catalog");
    }
    return json({ saved: true, baseUrl });
  }

  #handleAddKey(body) {
    const id = typeof body?.id === "string" && body.id ? body.id : crypto.randomUUID();
    const encryptedKey = typeof body?.encryptedKey === "string" ? body.encryptedKey : "";
    if (!encryptedKey) return error("Missing encryptedKey.", "invalid_request_error", 400);
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO provider_keys (id, encrypted_key, legacy, created_at) VALUES (?, ?, 0, ?)",
      id,
      encryptedKey,
      now,
    );
    if (Array.isArray(body?.models) && body.models.length) {
      const baseUrl = this.#getBaseUrl();
      const existingRows = this.sql.exec("SELECT base_url, data_json FROM model_catalog WHERE id = 1").toArray();
      const merged = new Map();
      if (existingRows.length && existingRows[0].base_url === baseUrl) {
        try {
          for (const item of JSON.parse(existingRows[0].data_json)) {
            if (item?.id) merged.set(item.id, item);
          }
        } catch {}
      }
      for (const item of body.models) {
        if (item?.id) merged.set(item.id, { ...merged.get(item.id), ...item });
      }
      this.sql.exec(
        `INSERT INTO model_catalog (id, base_url, data_json, updated_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url, data_json = excluded.data_json, updated_at = excluded.updated_at`,
        baseUrl,
        JSON.stringify([...merged.values()].slice(0, 1000)),
        now,
      );
    }
    const total = Number(this.sql.exec("SELECT COUNT(*) AS count FROM provider_keys").toArray()[0]?.count || 1);
    return json({
      key: {
        id,
        label: `Key ${total}`,
        configured: true,
        status: "ready",
        cooldownUntil: 0,
        cooldownModels: 0,
        quarantinedUntil: 0,
        quarantineReason: null,
      },
      discoveredModels: Array.isArray(body?.models) ? body.models.length : 0,
    }, 201);
  }

  #handleImportKeys(body) {
    const items = Array.isArray(body?.keys) ? body.keys.slice(0, 100) : [];
    const now = Date.now();
    let imported = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const id = typeof item?.id === "string" && /^[a-z0-9-]{1,80}$/i.test(item.id) ? item.id : "";
      const encryptedKey = typeof item?.encryptedKey === "string" ? item.encryptedKey : "";
      if (!id || !encryptedKey) continue;
      const legacy = item.legacy ? 1 : 0;
      const exists = this.sql.exec("SELECT id FROM provider_keys WHERE id = ?", id).toArray();
      if (exists.length) continue;
      this.sql.exec(
        "INSERT INTO provider_keys (id, encrypted_key, legacy, created_at) VALUES (?, ?, ?, ?)",
        id,
        encryptedKey,
        legacy,
        now + i,
      );
      imported++;
    }
    const total = Number(this.sql.exec("SELECT COUNT(*) AS count FROM provider_keys").toArray()[0]?.count || 0);
    return json({ imported, total });
  }

  #handleDeleteKey(body) {
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id) return error("Missing id.", "invalid_request_error", 400);
    const exists = this.sql.exec("SELECT id FROM provider_keys WHERE id = ?", id).toArray();
    if (!exists.length) return error("Key not found.", "not_found", 404);
    this.sql.exec("DELETE FROM provider_keys WHERE id = ?", id);
    this.sql.exec("DELETE FROM key_cooldowns WHERE key_id = ?", id);
    this.sql.exec("DELETE FROM key_quarantine WHERE key_id = ?", id);
    for (const [leaseId, lease] of this.leases) {
      if (lease.keyId === id) this.leases.delete(leaseId);
    }
    const remaining = Number(this.sql.exec("SELECT COUNT(*) AS count FROM provider_keys").toArray()[0]?.count || 0);
    if (remaining === 0) this.sql.exec("DELETE FROM model_catalog");
    return json({ deleted: true, remaining });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;
    let body = null;
    if (method !== "GET" && method !== "HEAD") {
      try {
        body = await request.json();
      } catch {
        body = {};
      }
    }
    if (method === "GET" && url.pathname === "/health") return this.#handleHealth();
    if (method === "POST" && url.pathname === "/auth/check") return this.#handleAuthCheck(body);
    if (method === "POST" && url.pathname === "/auth/failure") return this.#handleAuthFailure(body);
    if (method === "POST" && url.pathname === "/auth/session") return this.#handleCreateSession(body);
    if (method === "POST" && url.pathname === "/auth/verify") return this.#handleVerifySession(body);
    if (method === "DELETE" && url.pathname === "/auth/session") return this.#handleDeleteSession(body);
    if (method === "POST" && url.pathname === "/auth/register") return this.#handleRegisterAccount(body);
    if (method === "GET" && url.pathname === "/auth/credentials") return this.#handleGetCredentials();
    if (method === "PUT" && url.pathname === "/auth/password") return this.#handleSetPassword(body);
    if (method === "POST" && url.pathname === "/auth/api-key") return this.#handleVerifyApiKey(body);
    if (method === "POST" && url.pathname === "/chat/plan") return this.#handleChatPlan(body);
    if (method === "POST" && url.pathname === "/chat/release") return this.#handleChatRelease(body);
    if (method === "POST" && url.pathname === "/keys/cooldown") return this.#handleCooldown(body);
    if (method === "POST" && url.pathname === "/keys/quarantine") return this.#handleQuarantine(body);
    if (method === "POST" && url.pathname === "/keys/reset") return this.#handleKeyReset(body);
    if (method === "POST" && url.pathname === "/signatures") return this.#handleSaveSignatures(body);
    if (method === "GET" && url.pathname === "/models") return this.#handleGetModels();
    if (method === "PUT" && url.pathname === "/models") return this.#handlePutModels(body);
    if (method === "GET" && url.pathname === "/admin/state") {
      return this.#handleAdminState(url.searchParams.get("secrets") === "1");
    }
    if (method === "PUT" && url.pathname === "/admin/base-url") return this.#handleSetBaseUrl(body);
    if (method === "PUT" && url.pathname === "/admin/gateway-key") return this.#handleSetGatewayKey(body);
    if (method === "POST" && url.pathname === "/admin/keys") return this.#handleAddKey(body);
    if (method === "POST" && url.pathname === "/admin/keys/import") return this.#handleImportKeys(body);
    if (method === "DELETE" && url.pathname === "/admin/keys") return this.#handleDeleteKey(body);
    return error("Not found.", "not_found", 404);
  }
}

function getStateStub(env, tenantId = "default") {
  if (!env?.GATEWAY_STATE) throw new Error("GATEWAY_STATE Durable Object binding is not configured");
  const safeTenant = typeof tenantId === "string" && /^(default|u_[0-9a-f]{24})$/.test(tenantId) ? tenantId : "default";
  const id = env.GATEWAY_STATE.idFromName(safeTenant);
  return env.GATEWAY_STATE.get(id);
}

async function stateRequest(env, path, { method = "GET", body, tenantId = "default" } = {}) {
  const stub = getStateStub(env, tenantId);
  const init = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await stub.fetch(`https://gateway-state.internal${path}`, init);
  const payload = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data: payload };
}

export { GatewayState, stateRequest, SESSION_TTL_MS };
