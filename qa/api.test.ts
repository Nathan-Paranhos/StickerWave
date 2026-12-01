import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDistributionServer, createDistributionServer } from '../scripts/serve.mjs';
import { handleApiCore, handleWebApiRequest, runGatewayKeepalive } from '../server/api.mjs';
import { createBlobsStore } from '../server/stores.mjs';

function createMemoryBlobs() {
  const entries = new Map<string, { json: string; etag: string }>();
  let seq = 0;
  return {
    async list({ prefix = '' } = {}) {
      const blobs = [...entries.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, etag: value.etag }));
      return { blobs, directories: [] };
    },
    async get(key: string) {
      const item = entries.get(key);
      return item ? JSON.parse(item.json) : null;
    },
    async getWithMetadata(key: string) {
      const item = entries.get(key);
      return item ? { data: JSON.parse(item.json), etag: item.etag, metadata: {} } : null;
    },
    async setJSON(key: string, data: unknown, options: { onlyIfNew?: boolean; onlyIfMatch?: string } = {}) {
      const current = entries.get(key);
      if (options.onlyIfNew && current) return { modified: false };
      if (options.onlyIfMatch !== undefined && (!current || current.etag !== options.onlyIfMatch)) {
        return { modified: false };
      }
      const etag = `etag-${++seq}`;
      entries.set(key, { json: JSON.stringify(data), etag });
      return { modified: true, etag };
    },
    async delete(key: string) {
      entries.delete(key);
    },
  };
}

function extractCookie(response) {
  const setCookie = response.headers.get('set-cookie');
  if (!setCookie) return '';
  return setCookie.split(';')[0];
}

test('auth, sessions, optimistic concurrency and multi-user isolation work via Prisma SQLite', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stickerwave-prisma-'));
  const dbPath = join(dir, 'test.db').replace(/\\/g, '/');
  const server = createDistributionServer({ databaseUrl: `file:${dbPath}` });
  t.after(async () => {
    await closeDistributionServer(server);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  // Health & protected route enforcement
  const health = await fetch(origin + '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(origin + '/api/projects')).status, 401);
  assert.equal((await fetch(origin + '/api/favorites')).status, 401);

  // Registration validation & duplicate check
  const badReg = await fetch(origin + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'A', email: 'bad', password: '123' }),
  });
  assert.equal(badReg.status, 400);

  const badConfirm = await fetch(origin + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Alice', email: 'alice-mismatch@example.com', password: 'secret123', confirmPassword: 'different' }),
  });
  assert.equal(badConfirm.status, 400);
  assert.equal((await badConfirm.json()).code, '7005');

  const regA = await fetch(origin + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Alice Silva', email: 'alice@example.com', password: 'secret123' }),
  });
  assert.equal(regA.status, 201);
  const cookieA = extractCookie(regA);
  assert.match(cookieA, /^sw_session=/);
  const aliceBody = await regA.json();
  assert.equal(aliceBody.user.email, 'alice@example.com');
  assert.equal('passwordHash' in aliceBody.user, false);

  const dupReg = await fetch(origin + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Outra Alice', email: 'ALICE@example.com', password: 'secret123' }),
  });
  assert.equal(dupReg.status, 409);

  // Wrong password -> 401; /api/auth/me -> Alice
  const badLogin = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'alice@example.com', password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  const meA = await fetch(origin + '/api/auth/me', { headers: { Cookie: cookieA } });
  assert.equal((await meA.json()).user.name, 'Alice Silva');

  // Create & update project + optimistic locking
  const projectId = crypto.randomUUID();
  const baseProject = {
    schemaVersion: 2,
    id: projectId,
    revision: 0,
    name: 'Figurinha da Alice',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const save1 = await fetch(`${origin}/api/projects/${projectId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({ expectedRevision: null, project: baseProject }),
  });
  assert.equal(save1.status, 200);
  const saved1 = (await save1.json()).project;
  assert.equal(saved1.revision, 1);

  const staleSave = await fetch(`${origin}/api/projects/${projectId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({ expectedRevision: 0, project: saved1 }),
  });
  assert.equal(staleSave.status, 409);

  // Favorites per user
  const favPut = await fetch(`${origin}/api/favorites/pop`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({ favorite: true }),
  });
  assert.equal(favPut.status, 200);
  assert.deepEqual(await (await fetch(origin + '/api/favorites', { headers: { Cookie: cookieA } })).json(), { favorites: ['pop'] });

  // Register User B -> verify strict isolation
  const regB = await fetch(origin + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Bruno Souza', email: 'bruno@example.com', password: 'secret456' }),
  });
  assert.equal(regB.status, 201);
  const cookieB = extractCookie(regB);
  assert.deepEqual((await (await fetch(origin + '/api/projects', { headers: { Cookie: cookieB } })).json()).projects, []);
  assert.deepEqual(await (await fetch(origin + '/api/favorites', { headers: { Cookie: cookieB } })).json(), { favorites: [] });
  assert.equal((await fetch(`${origin}/api/projects/${projectId}`, { headers: { Cookie: cookieB } })).status, 404);
  assert.equal((await fetch(`${origin}/api/projects/${projectId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieB },
    body: JSON.stringify({ expectedRevision: 1, project: saved1 }),
  })).status, 403);

  // Logout invalidates session
  const logoutA = await fetch(origin + '/api/auth/logout', { method: 'POST', headers: { Cookie: cookieA } });
  assert.equal(logoutA.status, 200);
  assert.equal((await fetch(origin + '/api/projects', { headers: { Cookie: cookieA } })).status, 401);
});

test('Netlify Web API handler and Blobs store handle auth, rewritten paths, projects and favorites', async () => {
  const store = createBlobsStore(createMemoryBlobs());
  const callApi = (path: string, init: RequestInit = {}) =>
    handleWebApiRequest(new Request(`https://stickerwave.netlify.app${path}`, init), store);

  assert.equal((await callApi('/api/health')).status, 200);
  assert.equal((await callApi('/api/projects')).status, 401);

  const crossOrigin = await callApi('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ name: 'Eva', email: 'eva@example.com', password: 'secret123', confirmPassword: 'secret123' }),
  });
  assert.equal(crossOrigin.status, 403);

  // Supports Netlify _redirects rewritten path (/.netlify/functions/api/:splat)
  const reg = await callApi('/.netlify/functions/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://stickerwave.netlify.app' },
    body: JSON.stringify({ name: 'Clara', email: 'clara@example.com', password: 'secret123', confirmPassword: 'secret123' }),
  });
  assert.equal(reg.status, 201);
  const setCookie = reg.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /Secure/);
  const cookieClara = setCookie.split(';')[0];

  const dup = await callApi('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Clara 2', email: 'CLARA@example.com', password: 'secret123', confirmPassword: 'secret123' }),
  });
  assert.equal(dup.status, 409);

  const projectId = crypto.randomUUID();
  const baseProject = {
    schemaVersion: 2,
    id: projectId,
    revision: 0,
    name: 'Figurinha Blobs',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const put1 = await callApi(`/.netlify/functions/api/projects/${projectId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieClara },
    body: JSON.stringify({ expectedRevision: null, project: baseProject }),
  });
  assert.equal(put1.status, 200);
  const saved = (await put1.json()).project;
  assert.equal(saved.revision, 1);

  const stale = await callApi(`/api/projects/${projectId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieClara },
    body: JSON.stringify({ expectedRevision: 0, project: saved }),
  });
  assert.equal(stale.status, 409);

  await callApi('/api/favorites/clap', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieClara },
    body: JSON.stringify({ favorite: true }),
  });
  assert.deepEqual(await (await callApi('/api/favorites', { headers: { Cookie: cookieClara } })).json(), { favorites: ['clap'] });

  const reg2 = await callApi('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Daniel', email: 'daniel@example.com', password: 'secret456' }),
  });
  const cookieDaniel = (reg2.headers.get('set-cookie') ?? '').split(';')[0];
  assert.equal((await callApi(`/api/projects/${projectId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookieDaniel },
    body: JSON.stringify({ expectedRevision: 1, project: saved }),
  })).status, 403);

  assert.equal((await callApi('/api/projects', { method: 'DELETE', headers: { Cookie: cookieClara } })).status, 200);
  assert.deepEqual((await (await callApi('/api/projects', { headers: { Cookie: cookieClara } })).json()).projects, []);
  assert.deepEqual(await (await callApi('/api/favorites', { headers: { Cookie: cookieClara } })).json(), { favorites: [] });

});

test('login attempts are rate limited by client and account identifier', async () => {
  const store = createBlobsStore(createMemoryBlobs());
  const weakRegistration = await handleApiCore({
    method: 'POST',
    pathname: '/api/auth/register',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    bodyText: JSON.stringify({ name: 'Weak Password', email: 'weak@example.test', password: 'seven77' }),
    requestUrl: 'https://stickerwave.example/api/auth/register',
    clientIp: '203.0.113.176',
    store,
  });
  assert.equal(weakRegistration.status, 400);

  const request = () => handleApiCore({
    method: 'POST',
    pathname: '/api/auth/login',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    bodyText: JSON.stringify({ email: 'rate-limit@example.test', password: 'incorrect-password' }),
    requestUrl: 'https://stickerwave.example/api/auth/login',
    clientIp: '203.0.113.177',
    store,
  });

  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await request()).status, 401);
  }
  const limited = await request();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['Retry-After']) > 0);
});

test('Cloud media discovery reads only operator configuration and rejects browser writes', async (t) => {
  const blobs = createMemoryBlobs();
  await blobs.setJSON('config/whatsapp-gateway', { gatewayUrl: 'https://legacy.example.com' });
  const store = createBlobsStore(blobs);
  const gatewayConfigUrl = 'https://stickerwave.netlify.app/api/gateway/config';
  const readConfig = () => handleWebApiRequest(new Request(gatewayConfigUrl), store);
  const updateConfig = () => handleWebApiRequest(new Request(gatewayConfigUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: 'https://stickerwave.netlify.app' },
    body: JSON.stringify({ gatewayUrl: 'https://other.example.com', adminSecret: 'synthetic-test-value' }),
  }), store);
  const outbound = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Gateway configuration must not initiate outbound requests');
  });
  const previous = process.env.WHATSAPP_GATEWAY_URL;
  try {
    delete process.env.WHATSAPP_GATEWAY_URL;
    assert.deepEqual(await (await readConfig()).json(), { gatewayUrl: null, source: 'none' });
    assert.equal((await updateConfig()).status, 403);
    process.env.WHATSAPP_GATEWAY_URL = 'https://cloud.example.com/';
    assert.deepEqual(await (await readConfig()).json(), { gatewayUrl: 'https://cloud.example.com', source: 'env' });
    assert.equal((await updateConfig()).status, 403);
    assert.equal(outbound.mock.callCount(), 0);
  } finally {
    if (previous === undefined) delete process.env.WHATSAPP_GATEWAY_URL;
    else process.env.WHATSAPP_GATEWAY_URL = previous;
  }
});

test('Netlify scheduled gateway-keepalive skips invalid/unconfigured targets and pings /health cleanly', async () => {
  const keepaliveMod = await import('../netlify/functions/gateway-keepalive.mjs');
  assert.equal(keepaliveMod.config?.schedule, '*/10 * * * *');
  assert.equal(typeof keepaliveMod.default, 'function');

  assert.deepEqual(await runGatewayKeepalive({ env: {} }), {
    ok: true,
    skipped: true,
    reason: 'unconfigured',
  });
  assert.deepEqual(await runGatewayKeepalive({ env: { WHATSAPP_GATEWAY_URL: 'https://169.254.169.254' } }), {
    ok: true,
    skipped: true,
    reason: 'invalid_gateway_url',
  });
  assert.deepEqual(
    await runGatewayKeepalive({ env: { WHATSAPP_GATEWAY_URL: 'http://127.0.0.1:3001' }, allowLocalHttp: false }),
    { ok: true, skipped: true, reason: 'invalid_gateway_url' },
  );

  const configured = await runGatewayKeepalive({
    env: { WHATSAPP_GATEWAY_URL: 'https://cloud.example.com/' },
    fetchImpl: (async (url: string, options: RequestInit) => {
      assert.equal(url, 'https://cloud.example.com/health');
      assert.equal(options.redirect, 'error');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  assert.deepEqual(configured, {
    ok: true,
    skipped: false,
    status: 200,
    targetHost: 'cloud.example.com',
  });

  const envFail = await runGatewayKeepalive({
    env: { WHATSAPP_GATEWAY_URL: 'https://stickerwave-gateway.onrender.com/' },
    fetchImpl: (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch,
  });
  assert.deepEqual(envFail, {
    ok: false,
    skipped: false,
    targetHost: 'stickerwave-gateway.onrender.com',
    error: 'ECONNREFUSED',
  });
});

test('Legacy gateway proxy forwards only public gateway routes and keeps app cookies private', async (t) => {
  const requests: { url?: string; cookie?: string; authorization?: string }[] = [];
  const gateway = createServer((request, response) => {
    requests.push({ url: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization });
    response.writeHead(200, { 'Set-Cookie': 'gateway_test=synthetic' }).end('gateway');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const gatewayAddress = gateway.address();
  assert.ok(gatewayAddress && typeof gatewayAddress !== 'string');
  const temp = await mkdtemp(join(tmpdir(), 'stickerwave-proxy-'));
  const web = createDistributionServer({
    databaseUrl: `file:${join(temp, 'proxy.db')}`,
    gatewayUrl: `http://127.0.0.1:${gatewayAddress.port}`,
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(async () => {
    await Promise.all([
      closeDistributionServer(web),
      new Promise(resolve => gateway.close(resolve)),
    ]);
    await rm(temp, { recursive: true, force: true });
  });

  const webAddress = web.address();
  assert.ok(webAddress && typeof webAddress !== 'string');
  const base = `http://127.0.0.1:${webAddress.port}`;
  const result = await fetch(`${base}/gateway/api/v1/capabilities?format=webp`, {
    headers: { Cookie: 'sw_session=synthetic', Authorization: 'Bearer synthetic-gateway-token' },
  });
  assert.equal(result.status, 200);
  assert.equal(await result.text(), 'gateway');
  assert.equal(result.headers.get('set-cookie'), null);
  assert.equal((await fetch(`${base}/gateway/internal/user-whatsapp/status`)).status, 404);
  assert.deepEqual(requests, [{
    url: '/api/v1/capabilities?format=webp',
    cookie: undefined,
    authorization: 'Bearer synthetic-gateway-token',
  }]);
});
