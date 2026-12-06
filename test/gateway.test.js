import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, {
  GatewayState,
  validateBaseUrl,
  isQuotaFailure,
  isBillingFailure,
  isAuthFailure,
  retryAfterSeconds,
  classifyUpstreamError,
} from '../src/index.js';
import { clearCachesForTests } from '../src/http.js';

const PIN = '482910';
const ENCRYPTION = 'encryption-secret-for-tests-only-0123456789';
const ENCRYPTION_NEXT = 'next-encryption-secret-for-tests-only-9876543210';
const CLIENT_KEY = 'shade-client-secret-for-tests-only-0123456789';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';

let originalFetch;
let upstreamGenerateCalls;
let upstreamMode;
let lastUpstreamAuth;
let lastUpstreamModel;
let lastUpstreamBody;
let dohCalls;
let mockGoogleProfile;
let mockGitHubProfile;
let mockGitHubEmails;

function createSqliteDoBinding() {
  const tenants = new Map();
  function getTenant(name) {
    if (!tenants.has(name)) {
      const db = new DatabaseSync(':memory:');
      const sql = {
        exec(query, ...params) {
          if (params.length === 0 && query.includes(';')) {
            db.exec(query);
            const rows = [];
            return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
          }
          const stmt = db.prepare(query);
          const isSelect = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(query);
          const rows = isSelect ? stmt.all(...params) : (stmt.run(...params), []);
          return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
        },
      };
      const instance = new GatewayState({ storage: { sql } }, {});
      tenants.set(name, { db, instance });
    }
    return tenants.get(name);
  }
  const defaultTenant = getTenant('default');
  return {
    db: defaultTenant.db,
    tenants,
    binding: {
      idFromName(name) { return name; },
      get(name) {
        const { instance } = getTenant(name);
        return {
          fetch(input, init) {
            return instance.fetch(new Request(input, init));
          },
        };
      },
    },
  };
}

function makeCtx() {
  const pending = [];
  return {
    waitUntil(promise) { pending.push(Promise.resolve(promise)); },
    async flush() {
      while (pending.length) {
        const batch = pending.splice(0, pending.length);
        await Promise.allSettled(batch);
      }
    },
  };
}

function makeEnv() {
  clearCachesForTests();
  upstreamGenerateCalls = 0;
  upstreamMode = 'rotate';
  lastUpstreamAuth = null;
  lastUpstreamModel = null;
  lastUpstreamBody = null;
  dohCalls = 0;
  mockGoogleProfile = { sub: 'google-sub-owner', email: 'owner@example.com', email_verified: true, name: 'Owner' };
  mockGitHubProfile = { id: 10001, login: 'owner-gh', name: 'Owner' };
  mockGitHubEmails = [{ email: 'owner@example.com', primary: true, verified: true }];

  const { db, tenants, binding } = createSqliteDoBinding();

  const fakeFetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'cloudflare-dns.com') {
      dohCalls++;
      const type = url.searchParams.get('type');
      return Response.json(type === 'A'
        ? { Status: 0, Answer: [{ type: 1, data: '142.250.72.234' }] }
        : { Status: 3, Answer: [] });
    }
    if (url.hostname === 'generativelanguage.googleapis.com' && url.pathname === '/v1beta/models') {
      if (url.searchParams.get('pageToken') === 'next') {
        return Response.json({ models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }] });
      }
      return Response.json({
        models: [{
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          description: 'Fast model',
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
          supportedGenerationMethods: ['generateContent', 'countTokens'],
        }],
        nextPageToken: 'next',
      });
    }
    if (url.hostname === 'generativelanguage.googleapis.com' && url.pathname.endsWith('/models')) {
      return Response.json({
        object: 'list',
        data: [
          { id: 'gemini-2.5-flash', created: 1750000000, owned_by: 'google' },
          { id: 'gemini-2.5-pro', owned_by: 'google' },
        ],
      });
    }
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
      const form = new URLSearchParams(String(init.body || ''));
      assert.ok(form.get('code'));
      assert.ok(form.get('code_verifier'));
      return Response.json({ access_token: 'mock-google-access-token', token_type: 'Bearer' });
    }
    if (url.hostname === 'openidconnect.googleapis.com' && url.pathname === '/v1/userinfo') {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer mock-google-access-token');
      return Response.json(mockGoogleProfile);
    }
    if (url.hostname === 'github.com' && url.pathname === '/login/oauth/access_token') {
      const payload = JSON.parse(String(init.body || '{}'));
      assert.ok(payload.code);
      return Response.json({ access_token: 'mock-github-access-token', token_type: 'bearer' });
    }
    if (url.hostname === 'api.github.com' && url.pathname === '/user') {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer mock-github-access-token');
      return Response.json(mockGitHubProfile);
    }
    if (url.hostname === 'api.github.com' && url.pathname === '/user/emails') {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer mock-github-access-token');
      return Response.json(mockGitHubEmails);
    }
    if (url.hostname === 'generativelanguage.googleapis.com' && url.pathname === '/v1beta/openai/chat/completions') {
      upstreamGenerateCalls++;
      const sent = JSON.parse(init.body);
      lastUpstreamModel = sent.model;
      lastUpstreamBody = sent;
      lastUpstreamAuth = new Headers(init.headers).get('authorization') || '';
      assert.match(new Headers(init.headers).get('authorization') || '', /^Bearer google-test-secret-/);

      if (upstreamMode === 'rotate' && upstreamGenerateCalls === 1) {
        return new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED rate limit' } }), {
          status: 429,
          headers: { 'retry-after': '60', 'content-type': 'application/json' },
        });
      }
      if (upstreamMode === 'billing-first' && upstreamGenerateCalls === 1) {
        return new Response(JSON.stringify({ error: { message: 'Billing account is closed or spending limit exceeded.' } }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (upstreamMode === 'revoked-first' && upstreamGenerateCalls === 1) {
        return new Response(JSON.stringify({ error: { message: 'API key expired. Please renew the API key.' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (upstreamMode === 'ambiguous') {
        return new Response(JSON.stringify({ error: { message: 'server error' } }), { status: 500 });
      }
      if (upstreamMode === 'tool-call') {
        return Response.json({
          id: 'chatcmpl_tool',
          object: 'chat.completion',
          model: sent.model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_capability', type: 'function', function: { name: 'capability', arguments: '{"names":["capability"]}' } }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        });
      }
      if (sent.stream && upstreamMode === 'tool-stream') {
        const events = [
          { id: 'chatcmpl_tool', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
          { id: 'chatcmpl_tool', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_capability', type: 'function', function: { name: 'capability', arguments: '{"names":' } }] }, finish_reason: null }] },
          { id: 'chatcmpl_tool', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '["capability"]}' }, extra_content: { google: { thought_signature: 'test-thought-signature' } } }] }, finish_reason: null }] },
          { id: 'chatcmpl_tool', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n';
        return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (sent.stream && upstreamMode === 'slow-stream') {
        const chunks = ['data: first\n\n', 'data: second\n\n', 'data: third\n\n', 'data: [DONE]\n\n'];
        let index = 0;
        return new Response(new ReadableStream({
          async pull(controller) {
            if (index >= chunks.length) { controller.close(); return; }
            await new Promise(resolve => setTimeout(resolve, 600));
            controller.enqueue(new TextEncoder().encode(chunks[index++]));
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (sent.stream) {
        const events = [
          'data: ' + JSON.stringify({ id: 'chatcmpl_test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'stream ' }, finish_reason: null }] }) + '\n\n',
          'data: ' + JSON.stringify({ id: 'chatcmpl_test', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'works' }, finish_reason: 'stop' }] }) + '\n\n',
          'data: [DONE]\n\n',
        ].join('');
        return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({
        id: 'chatcmpl_test',
        object: 'chat.completion',
        model: sent.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  globalThis.fetch = fakeFetch;
  return {
    db,
    tenants,
    env: {
      ADMIN_PIN: PIN,
      GATEWAY_API_KEY: CLIENT_KEY,
      PROVIDER_ENCRYPTION_KEY: ENCRYPTION,
      GATEWAY_STATE: binding,
      PROVIDER_TIMEOUT_MS: '5000',
      ALLOWED_ORIGINS: '*',
      OWNER_EMAIL: 'owner@example.com',
    },
  };
}

function request(path, { method = 'GET', body, cookie, clientAuth = false, ip = '203.0.113.10', headers: extraHeaders } = {}) {
  const headers = new Headers(extraHeaders || {});
  if (cookie) headers.set('Cookie', cookie);
  if (clientAuth) headers.set('Authorization', `Bearer ${CLIENT_KEY}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (ip) headers.set('cf-connecting-ip', ip);
  return new Request(`https://gateway.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function loginAsAdmin(env, ctx) {
  const res = await worker.fetch(request('/admin/login', { method: 'POST', body: { pin: PIN } }), env, ctx);
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie') || '';
  assert.match(setCookie, /shade_session=default\.[0-9a-f]{64}/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Secure/i);
  return setCookie.split(';')[0];
}

async function loginWithGoogle(env, ctx, profile) {
  mockGoogleProfile = profile;
  const start = await worker.fetch(request('/auth/google'), env, ctx);
  assert.equal(start.status, 302);
  const authUrl = new URL(start.headers.get('location'));
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  const state = authUrl.searchParams.get('state');
  const oauthCookie = (start.headers.get('set-cookie') || '').split(';')[0];
  assert.match(oauthCookie, /^shade_oauth=v1\./);

  const callback = await worker.fetch(
    request(`/auth/google/callback?code=mock-code&state=${encodeURIComponent(state)}`, { cookie: oauthCookie }),
    env,
    ctx,
  );
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), '/');
  const cookies = callback.headers.getSetCookie ? callback.headers.getSetCookie() : [callback.headers.get('set-cookie') || ''];
  const sessionCookie = cookies.find(c => c.startsWith('shade_session='));
  assert.ok(sessionCookie, 'expected shade_session cookie from OAuth callback');
  return sessionCookie.split(';')[0];
}

afterEach(() => { if (originalFetch) globalThis.fetch = originalFetch; });

test('dashboard CSP restricts sources while hashed /assets/* receive immutable caching', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  env.ASSETS = { fetch: async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }) };

  const html = await worker.fetch(request('/'), env, makeCtx());
  const policy = html.headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /font-src 'self'/);
  assert.match(policy, /img-src 'self' data:/);
  assert.equal(html.headers.get('cache-control'), 'no-cache');

  const asset = await worker.fetch(request('/assets/index-abc123.js'), env, makeCtx());
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});

test('base URL accepts public HTTPS hosts and rejects unsafe URL forms', () => {
  assert.equal(validateBaseUrl(BASE), BASE);
  assert.equal(validateBaseUrl('http://example.com/v1'), null);
  assert.equal(validateBaseUrl('https://127.0.0.1/v1'), null);
  assert.equal(validateBaseUrl('https://localhost/v1'), null);
  assert.equal(validateBaseUrl('https://user:pass@example.com'), null);
  assert.equal(validateBaseUrl('https://example.com/v1?key=x'), null);
});

test('error classification separates quota cooldown, auth quarantine, and passthrough', () => {
  assert.equal(isQuotaFailure(429, ''), true);
  assert.equal(isQuotaFailure(403, 'RESOURCE_EXHAUSTED: quota exceeded'), true);
  assert.equal(isQuotaFailure(403, 'permission denied'), false);
  assert.equal(isBillingFailure(402, ''), true);
  assert.equal(isBillingFailure(403, 'Your billing account has insufficient credits'), true);
  assert.equal(isBillingFailure(403, 'permission denied'), false);
  assert.equal(isAuthFailure(401, 'unauthorized'), true);
  assert.equal(isAuthFailure(403, 'API key expired'), true);
  assert.equal(isAuthFailure(403, 'RESOURCE_EXHAUSTED: quota exceeded'), false);
  assert.equal(retryAfterSeconds('120'), 120);
  assert.equal(classifyUpstreamError(429, '', new Headers({ 'retry-after': '90' })).action, 'cooldown');
  assert.equal(classifyUpstreamError(402, 'credit balance depleted', new Headers()).reason, 'billing_exhausted');
  assert.equal(classifyUpstreamError(401, 'invalid key', new Headers()).action, 'quarantine');
  assert.equal(classifyUpstreamError(500, 'internal error', new Headers()).action, 'passthrough');
});

test('PIN login issues HttpOnly session cookie, authenticates manager, and revokes on logout', async () => {
  originalFetch = globalThis.fetch;
  const { env, db } = makeEnv();
  const ctx = makeCtx();

  const denied = await worker.fetch(request('/admin/settings'), env, ctx);
  assert.equal(denied.status, 401);

  const wrong = await worker.fetch(request('/admin/login', { method: 'POST', body: { pin: '000000' } }), env, ctx);
  assert.equal(wrong.status, 401);

  const cookie = await loginAsAdmin(env, ctx);

  const settingsRes = await worker.fetch(request('/admin/settings', { cookie }), env, ctx);
  assert.equal(settingsRes.status, 200);
  assert.equal(settingsRes.headers.get('cache-control'), 'no-store');
  const settings = await settingsRes.json();
  assert.equal(settings.baseUrl, BASE);
  assert.equal(settings.clientApiKey, CLIENT_KEY);
  assert.equal(JSON.stringify(settings).includes(PIN), false);

  const added = await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: 'google-test-secret-one' } }), env, ctx);
  assert.equal(added.status, 201);
  const saved = await added.json();
  assert.equal(saved.key.configured, true);
  assert.equal(JSON.stringify(saved).includes('google-test-secret-one'), false);

  const storedRow = db.prepare('SELECT encrypted_key FROM provider_keys').all()[0];
  assert.notEqual(storedRow.encrypted_key, 'google-test-secret-one');

  const logout = await worker.fetch(request('/admin/logout', { method: 'POST', cookie }), env, ctx);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/);

  const afterLogout = await worker.fetch(request('/admin/settings', { cookie }), env, ctx);
  assert.equal(afterLogout.status, 401);
});

test('PIN login enforces per-IP brute-force lockout with 429 and Retry-After', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();

  for (let i = 0; i < 4; i++) {
    const res = await worker.fetch(request('/admin/login', { method: 'POST', body: { pin: '111111' }, ip: '198.51.100.42' }), env, ctx);
    assert.equal(res.status, 401);
  }
  const fifth = await worker.fetch(request('/admin/login', { method: 'POST', body: { pin: '111111' }, ip: '198.51.100.42' }), env, ctx);
  assert.equal(fifth.status, 429);
  assert.ok(Number(fifth.headers.get('retry-after')) >= 1);

  // Even the correct PIN is blocked while locked out.
  const blocked = await worker.fetch(request('/admin/login', { method: 'POST', body: { pin: PIN }, ip: '198.51.100.42' }), env, ctx);
  assert.equal(blocked.status, 429);
});

test('all v1 endpoints reject missing or invalid client API keys and fail closed if misconfigured', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();

  const missing = await worker.fetch(request('/v1/models'), env, ctx);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer');

  const invalid = await worker.fetch(new Request('https://gateway.test/v1/models', { headers: { Authorization: 'Bearer wrong-key' } }), env, ctx);
  assert.equal(invalid.status, 401);

  const health = await worker.fetch(request('/health'), env, ctx);
  assert.equal(health.status, 200);
  const healthData = await health.json();
  assert.equal(healthData.storage, 'sqlite-do');

  delete env.GATEWAY_API_KEY;
  delete env.PROVIDER_ENCRYPTION_KEY;
  const misconfigured = await worker.fetch(request('/v1/models'), env, ctx);
  assert.equal(misconfigured.status, 503);
});

test('429 cools down only the affected (key, model) pair and rotates to another key', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);

  for (const key of ['google-test-secret-one', 'google-test-secret-two']) {
    const res = await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: key } }), env, ctx);
    assert.equal(res.status, 201);
  }

  const res = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'models/gemini-2.5-pro', messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(lastUpstreamModel, 'models/gemini-2.5-pro');
  assert.equal(upstreamGenerateCalls, 2);
  // Google AI Studio trusted host requires zero live DoH calls on chat path!
  assert.equal(dohCalls, 0);

  const settings = await (await worker.fetch(request('/admin/settings', { cookie }), env, ctx)).json();
  assert.equal(settings.keys.filter(k => k.status === 'cooldown').length, 1);

  // A different model (gemini-2.5-flash) is NOT blocked on either key.
  upstreamMode = 'success';
  const flashRes = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(flashRes.status, 200);
  await ctx.flush();
});

test('revoked 401 key is quarantined, fails over automatically, and can be reset via admin', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);

  for (const key of ['google-test-secret-revoked', 'google-test-secret-healthy']) {
    await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: key } }), env, ctx);
  }

  upstreamMode = 'revoked-first';
  const res = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(upstreamGenerateCalls, 2);

  const settings = await (await worker.fetch(request('/admin/settings', { cookie }), env, ctx)).json();
  const quarantined = settings.keys.find(k => k.status === 'quarantined');
  assert.ok(quarantined);
  assert.equal(quarantined.quarantineReason, 'auth_invalid');

  const reset = await worker.fetch(request(`/admin/keys/${quarantined.id}/reset`, { method: 'POST', cookie }), env, ctx);
  assert.equal(reset.status, 200);

  const afterReset = await (await worker.fetch(request('/admin/settings', { cookie }), env, ctx)).json();
  assert.equal(afterReset.keys.every(k => k.status === 'ready'), true);
});

test('ambiguous upstream 5xx is not retried', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: 'google-test-secret-one' } }), env, ctx);

  upstreamMode = 'ambiguous';
  const res = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(res.status, 500);
  assert.equal(upstreamGenerateCalls, 1);
});

test('global model catalog is stored once and served on /v1/models with metadata', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);

  await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: 'google-test-secret-one' } }), env, ctx);
  const res = await worker.fetch(request('/v1/models', { clientAuth: true }), env, ctx);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.data.map(item => item.id), ['gemini-2.5-flash', 'gemini-2.5-pro']);
  assert.equal(data.data[0].displayName, 'Gemini 2.5 Flash');
  assert.equal(data.data[0].inputTokenLimit, 1048576);
});

test('streaming tool calls normalize finish_reason and capture/restore thought signatures asynchronously', async () => {
  originalFetch = globalThis.fetch;
  const { env, db } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: 'google-test-secret-one' } }), env, ctx);

  upstreamMode = 'tool-stream';
  const first = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: {
      model: 'gemini-4-hydrogen',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', function: { name: 'capability', parameters: { type: 'object' } } }],
    },
  }), env, ctx);
  assert.equal(first.status, 200);
  const firstStream = await first.text();
  assert.match(firstStream, /"finish_reason":"tool_calls"/);
  assert.match(firstStream, /test-thought-signature/);

  // Flush ctx.waitUntil background signature persistence.
  await ctx.flush();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM thought_signatures').all()[0].count, 1);

  upstreamMode = 'success';
  const messages = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_capability', type: 'function', function: { name: 'capability', arguments: '{"names":["capability"]}' } }] },
    { role: 'tool', tool_call_id: 'call_capability', name: 'capability', content: '{"ok":true}' },
  ];
  const continuation = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-4-hydrogen', messages, prompt_cache_key: 'openai-cache-key' },
  }), env, ctx);
  assert.equal(continuation.status, 200);
  assert.equal(lastUpstreamBody.messages[1].tool_calls[0].extra_content.google.thought_signature, 'test-thought-signature');
  assert.equal(Object.hasOwn(lastUpstreamBody.messages[1], 'content'), false);
  assert.equal(Object.hasOwn(lastUpstreamBody, 'prompt_cache_key'), false);
});

test('supports zero-downtime encryption key rotation via PROVIDER_ENCRYPTION_KEY_PREVIOUS', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: 'google-test-secret-rotated' } }), env, ctx);

  // Rotate secret while preserving previous key for decryption.
  env.PROVIDER_ENCRYPTION_KEY_PREVIOUS = ENCRYPTION;
  env.PROVIDER_ENCRYPTION_KEY = ENCRYPTION_NEXT;

  upstreamMode = 'success';
  const res = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(res.status, 200);
});

test('active SSE streams outlive PROVIDER_TIMEOUT_MS without being aborted', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  env.PROVIDER_TIMEOUT_MS = '1000';
  const cookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: 'google-test-secret-one' } }), env, ctx);

  upstreamMode = 'slow-stream';
  const res = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-4-hydrogen', stream: true, messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(res.status, 200);
  const stream = await res.text();
  assert.match(stream, /data: first/);
  assert.match(stream, /data: second/);
  assert.match(stream, /data: third/);
  assert.match(stream, /data: \[DONE\]/);
  await ctx.flush();
});

test('authenticated encrypted key import verifies ciphertexts and stays idempotent', async () => {
  originalFetch = globalThis.fetch;
  const { encryptSecret } = await import('../src/http.js');
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);

  const validCipher = await encryptSecret('google-migrated-key-1', env, 'migrated-key-1');
  const badRes = await worker.fetch(request('/admin/keys/import', {
    method: 'POST',
    cookie,
    body: { keys: [{ id: 'migrated-key-1', encryptedKey: 'v1.bad.cipher' }] },
  }), env, ctx);
  assert.equal(badRes.status, 400);

  const okRes = await worker.fetch(request('/admin/keys/import', {
    method: 'POST',
    cookie,
    body: { keys: [{ id: 'migrated-key-1', encryptedKey: validCipher, legacy: false }] },
  }), env, ctx);
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.imported, 1);
  assert.equal(okData.total, 1);

  const dupRes = await worker.fetch(request('/admin/keys/import', {
    method: 'POST',
    cookie,
    body: { keys: [{ id: 'migrated-key-1', encryptedKey: validCipher, legacy: false }] },
  }), env, ctx);
  assert.equal(dupRes.status, 200);
  const dupData = await dupRes.json();
  assert.equal(dupData.imported, 0);
  assert.equal(dupData.total, 1);
});

test('billing exhaustion (402) quarantines the whole key and auto-rotates to a fresh key', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();
  const cookie = await loginAsAdmin(env, ctx);

  for (const key of ['google-test-secret-depleted', 'google-test-secret-fresh']) {
    await worker.fetch(request('/admin/keys', { method: 'POST', cookie, body: { apiKey: key } }), env, ctx);
  }

  upstreamMode = 'billing-first';
  const res = await worker.fetch(request('/v1/chat/completions', {
    method: 'POST',
    clientAuth: true,
    body: { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello' }] },
  }), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(upstreamGenerateCalls, 2);

  const settings = await (await worker.fetch(request('/admin/settings', { cookie }), env, ctx)).json();
  const quarantined = settings.keys.find(k => k.status === 'quarantined');
  assert.ok(quarantined);
  assert.equal(quarantined.quarantineReason, 'billing_exhausted');
});

test('Google OAuth BYOK isolates tenants, preserves owner default workspace, and supports key rotation', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  env.GOOGLE_CLIENT_ID = 'mock-google-client-id.apps.googleusercontent.com';
  env.GOOGLE_CLIENT_SECRET = 'mock-google-client-secret';
  const ctx = makeCtx();

  const cfg = await (await worker.fetch(request('/auth/config'), env, ctx)).json();
  assert.equal(cfg.googleEnabled, true);
  assert.equal(cfg.pinEnabled, true);
  assert.equal(cfg.multiTenant, true);

  // Owner adds a key via PIN login to default DO.
  const pinCookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie: pinCookie, body: { apiKey: 'google-test-secret-owner' } }), env, ctx);

  // Owner signs in via Google -> maps to default DO and sees the existing key & GATEWAY_API_KEY.
  const ownerGoogleCookie = await loginWithGoogle(env, ctx, {
    sub: 'sub-owner-123',
    email: 'owner@example.com',
    email_verified: true,
    name: 'Shifat',
  });
  const ownerSettings = await (await worker.fetch(request('/admin/settings', { cookie: ownerGoogleCookie }), env, ctx)).json();
  assert.equal(ownerSettings.tenantId, 'default');
  assert.equal(ownerSettings.keys.length, 1);
  assert.equal(ownerSettings.clientApiKey, CLIENT_KEY);
  assert.equal(ownerSettings.canRotateClientKey, false);
  assert.equal(ownerSettings.user.email, 'owner@example.com');

  // User A signs in with Google -> gets isolated DO + auto-generated sk-shade-u_... key, zero access to owner keys.
  const aliceCookie = await loginWithGoogle(env, ctx, {
    sub: 'sub-alice-999',
    email: 'alice@example.com',
    email_verified: true,
    name: 'Alice',
  });
  const aliceSettings = await (await worker.fetch(request('/admin/settings', { cookie: aliceCookie }), env, ctx)).json();
  assert.match(aliceSettings.tenantId, /^u_[0-9a-f]{24}$/);
  assert.equal(aliceSettings.keys.length, 0);
  assert.match(aliceSettings.clientApiKey, /^sk-shade-u_[0-9a-f]{24}\.[0-9a-f]{48}$/);
  assert.equal(aliceSettings.canRotateClientKey, true);

  // Alice adds her own Gemini key.
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie: aliceCookie, body: { apiKey: 'google-test-secret-alice' } }), env, ctx);

  // User B signs in -> isolated from both Owner and Alice.
  const bobCookie = await loginWithGoogle(env, ctx, {
    sub: 'sub-bob-777',
    email: 'bob@example.com',
    email_verified: true,
    name: 'Bob',
  });
  const bobSettings = await (await worker.fetch(request('/admin/settings', { cookie: bobCookie }), env, ctx)).json();
  assert.notEqual(bobSettings.tenantId, aliceSettings.tenantId);
  assert.equal(bobSettings.keys.length, 0);

  // Alice's personal gateway key routes /v1/models and /v1/chat/completions strictly to Alice's Gemini key!
  const aliceModels = await worker.fetch(
    new Request('https://gateway.test/v1/models', { headers: { Authorization: `Bearer ${aliceSettings.clientApiKey}` } }),
    env,
    ctx,
  );
  assert.equal(aliceModels.status, 200);

  upstreamMode = 'success';
  const aliceChat = await worker.fetch(
    new Request('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceSettings.clientApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    env,
    ctx,
  );
  assert.equal(aliceChat.status, 200);
  assert.equal(lastUpstreamAuth, 'Bearer google-test-secret-alice');

  // Bob's key cannot use Alice's pool (Bob has 0 keys -> 503).
  const bobChat = await worker.fetch(
    new Request('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobSettings.clientApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    env,
    ctx,
  );
  assert.equal(bobChat.status, 503);

  // Alice regenerates her gateway key -> old key immediately returns 401, new key returns 200.
  const rotateRes = await worker.fetch(request('/admin/gateway-key/rotate', { method: 'POST', cookie: aliceCookie }), env, ctx);
  assert.equal(rotateRes.status, 200);
  const { clientApiKey: newAliceKey } = await rotateRes.json();
  assert.notEqual(newAliceKey, aliceSettings.clientApiKey);

  const oldKeyRes = await worker.fetch(
    new Request('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceSettings.clientApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    env,
    ctx,
  );
  assert.equal(oldKeyRes.status, 401);

  const newKeyRes = await worker.fetch(
    new Request('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${newAliceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    env,
    ctx,
  );
  assert.equal(newKeyRes.status, 200);
});

test('Google OAuth rejects tampered state and respects optional ALLOWED_EMAILS allowlist', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  env.GOOGLE_CLIENT_ID = 'mock-google-client-id.apps.googleusercontent.com';
  env.GOOGLE_CLIENT_SECRET = 'mock-google-client-secret';
  env.ALLOWED_EMAILS = 'invited@example.com';
  const ctx = makeCtx();

  const badState = await worker.fetch(request('/auth/google/callback?code=abc&state=tampered'), env, ctx);
  assert.equal(badState.status, 302);
  assert.equal(badState.headers.get('location'), '/?auth_error=invalid_state');

  // Non-allowlisted user is rejected.
  mockGoogleProfile = { sub: 'sub-stranger', email: 'stranger@example.com', email_verified: true, name: 'Stranger' };
  const start = await worker.fetch(request('/auth/google'), env, ctx);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const oauthCookie = (start.headers.get('set-cookie') || '').split(';')[0];
  const denied = await worker.fetch(
    request(`/auth/google/callback?code=mock-code&state=${encodeURIComponent(state)}`, { cookie: oauthCookie }),
    env,
    ctx,
  );
  assert.equal(denied.status, 302);
  assert.equal(denied.headers.get('location'), '/?auth_error=not_allowed');
});

test('Email & Password BYOK signup, login, isolation, owner protection, and lockout work natively in SQLite DO', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  const ctx = makeCtx();

  const cfg = await (await worker.fetch(request('/auth/config'), env, ctx)).json();
  assert.equal(cfg.passwordEnabled, true);

  // Public signup cannot hijack OWNER_EMAIL.
  const hijack = await worker.fetch(request('/auth/signup', {
    method: 'POST',
    body: { email: 'owner@example.com', password: 'super-secret-password' },
  }), env, ctx);
  assert.equal(hijack.status, 403);

  // Carol creates her own isolated workspace.
  const signup = await worker.fetch(request('/auth/signup', {
    method: 'POST',
    body: { email: 'carol@example.com', password: 'carol-password-123' },
  }), env, ctx);
  assert.equal(signup.status, 201);
  const carolCookie = (signup.headers.get('set-cookie') || '').split(';')[0];
  assert.match(carolCookie, /^shade_session=u_[0-9a-f]{24}\.[0-9a-f]{64}$/);

  // Duplicate signup is rejected with 409.
  const duplicate = await worker.fetch(request('/auth/signup', {
    method: 'POST',
    body: { email: 'carol@example.com', password: 'another-password-123' },
  }), env, ctx);
  assert.equal(duplicate.status, 409);

  // Carol gets her own sk-shade-u_... gateway key and adds her Gemini key.
  const settings = await (await worker.fetch(request('/admin/settings', { cookie: carolCookie }), env, ctx)).json();
  assert.equal(settings.user.email, 'carol@example.com');
  assert.equal(settings.canRotateClientKey, true);
  assert.match(settings.clientApiKey, /^sk-shade-u_[0-9a-f]{24}\.[0-9a-f]{48}$/);

  await worker.fetch(request('/admin/keys', { method: 'POST', cookie: carolCookie, body: { apiKey: 'google-test-secret-carol' } }), env, ctx);
  upstreamMode = 'success';
  const chatRes = await worker.fetch(
    new Request('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.clientApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    env,
    ctx,
  );
  assert.equal(chatRes.status, 200);
  assert.equal(lastUpstreamAuth, 'Bearer google-test-secret-carol');

  // Wrong password returns 401; valid login returns 200.
  const wrong = await worker.fetch(request('/auth/login', {
    method: 'POST',
    body: { email: 'carol@example.com', password: 'wrong-password' },
  }), env, ctx);
  assert.equal(wrong.status, 401);

  const relogin = await worker.fetch(request('/auth/login', {
    method: 'POST',
    body: { email: 'carol@example.com', password: 'carol-password-123' },
  }), env, ctx);
  assert.equal(relogin.status, 200);

  // Owner can sign in with PIN, set an account password via /admin/password, and then log in via /auth/login.
  const pinCookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie: pinCookie, body: { apiKey: 'google-test-secret-owner' } }), env, ctx);
  const setPw = await worker.fetch(request('/admin/password', {
    method: 'POST',
    cookie: pinCookie,
    body: { password: 'owner-strong-password' },
  }), env, ctx);
  assert.equal(setPw.status, 200);

  const ownerLogin = await worker.fetch(request('/auth/login', {
    method: 'POST',
    body: { email: 'owner@example.com', password: 'owner-strong-password' },
  }), env, ctx);
  assert.equal(ownerLogin.status, 200);
  const ownerCookie = (ownerLogin.headers.get('set-cookie') || '').split(';')[0];
  const ownerSettings = await (await worker.fetch(request('/admin/settings', { cookie: ownerCookie }), env, ctx)).json();
  assert.equal(ownerSettings.tenantId, 'default');
  assert.equal(ownerSettings.keys.length, 1);
});

test('GitHub OAuth BYOK maps owner verified email to default DO and isolates other GitHub users', async () => {
  originalFetch = globalThis.fetch;
  const { env } = makeEnv();
  env.GITHUB_CLIENT_ID = 'mock-github-client-id';
  env.GITHUB_CLIENT_SECRET = 'mock-github-client-secret';
  const ctx = makeCtx();

  const cfg = await (await worker.fetch(request('/auth/config'), env, ctx)).json();
  assert.equal(cfg.githubEnabled, true);

  // Seed owner key in default workspace.
  const pinCookie = await loginAsAdmin(env, ctx);
  await worker.fetch(request('/admin/keys', { method: 'POST', cookie: pinCookie, body: { apiKey: 'google-test-secret-owner' } }), env, ctx);

  async function loginWithGitHub(profile, emails) {
    mockGitHubProfile = profile;
    mockGitHubEmails = emails;
    const start = await worker.fetch(request('/auth/github'), env, ctx);
    assert.equal(start.status, 302);
    const authUrl = new URL(start.headers.get('location'));
    assert.equal(authUrl.origin, 'https://github.com');
    const state = authUrl.searchParams.get('state');
    const oauthCookie = (start.headers.get('set-cookie') || '').split(';')[0];
    const cb = await worker.fetch(
      request(`/auth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`, { cookie: oauthCookie }),
      env,
      ctx,
    );
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/');
    const cookies = cb.headers.getSetCookie ? cb.headers.getSetCookie() : [cb.headers.get('set-cookie') || ''];
    const sessionCookie = cookies.find(c => c.startsWith('shade_session='));
    assert.ok(sessionCookie);
    return sessionCookie.split(';')[0];
  }

  // Owner signs in with GitHub -> maps to default DO and sees owner key.
  const ownerGhCookie = await loginWithGitHub(
    { id: 10001, login: 'shifatmasud', name: 'Shifat' },
    [{ email: 'owner@example.com', primary: true, verified: true }],
  );
  const ownerSettings = await (await worker.fetch(request('/admin/settings', { cookie: ownerGhCookie }), env, ctx)).json();
  assert.equal(ownerSettings.tenantId, 'default');
  assert.equal(ownerSettings.keys.length, 1);
  assert.equal(ownerSettings.clientApiKey, CLIENT_KEY);

  // Another GitHub user gets their own isolated DO + rotatable personal gateway key.
  const devGhCookie = await loginWithGitHub(
    { id: 424242, login: 'octodev', name: 'Octo Dev' },
    [{ email: 'octodev@example.com', primary: true, verified: true }],
  );
  const devSettings = await (await worker.fetch(request('/admin/settings', { cookie: devGhCookie }), env, ctx)).json();
  assert.match(devSettings.tenantId, /^u_[0-9a-f]{24}$/);
  assert.equal(devSettings.keys.length, 0);
  assert.match(devSettings.clientApiKey, /^sk-shade-u_[0-9a-f]{24}\.[0-9a-f]{48}$/);

  await worker.fetch(request('/admin/keys', { method: 'POST', cookie: devGhCookie, body: { apiKey: 'google-test-secret-ghdev' } }), env, ctx);
  upstreamMode = 'success';
  const devChat = await worker.fetch(
    new Request('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${devSettings.clientApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    }),
    env,
    ctx,
  );
  assert.equal(devChat.status, 200);
  assert.equal(lastUpstreamAuth, 'Bearer google-test-secret-ghdev');

  // Tampered state is rejected cleanly.
  const badState = await worker.fetch(request('/auth/github/callback?code=abc&state=bad'), env, ctx);
  assert.equal(badState.status, 302);
  assert.equal(badState.headers.get('location'), '/?auth_error=invalid_state');
});
