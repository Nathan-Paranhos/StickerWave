import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDistributionServer, createDistributionServer } from '../scripts/serve.mjs';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function stop(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

test('the web app proxies only authenticated WhatsApp sessions and binds identity to its cookie', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stickerwave-web-hosted-test-'));
  const serviceSecret = 'synthetic-hosted-proxy-service-token';
  const previousUrl = process.env.WA_USER_GATEWAY_URL;
  const previousSecret = process.env.WA_USER_GATEWAY_SECRET;
  const previousNodeEnv = process.env.NODE_ENV;
  const calls: Array<{ route?: string; owner: string; validServiceAuth: boolean; unexpectedHeader: boolean; body: Buffer }> = [];
  const receiptOwners = new Map<string, string>();
  const upstream = createServer(async (request, response) => {
    const bytes: Buffer[] = [];
    for await (const chunk of request) bytes.push(Buffer.from(chunk));
    const owner = String(request.headers['x-stickerwave-user']);
    const body = Buffer.concat(bytes);
    calls.push({
      route: request.url, owner, body,
      validServiceAuth: request.headers.authorization === `Bearer ${serviceSecret}`,
      unexpectedHeader: Boolean(request.headers.cookie || request.headers.origin),
    });
    let result: Record<string, string> = { status: 'DISCONNECTED' };
    let statusCode = 200;
    const receiptKey = request.url?.match(/\/receipts\/([^/]+)$/)?.[1];
    if (request.url?.endsWith('/send')) {
      receiptOwners.set(String(request.headers['idempotency-key']), owner);
      result = { status: 'RELAYED' };
    } else if (receiptKey) {
      statusCode = receiptOwners.get(receiptKey) === owner ? 200 : 404;
      result = { status: statusCode === 200 ? 'RELAYED' : 'NOT_FOUND' };
    }
    response.writeHead(statusCode, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result));
  });
  const filename = join(directory, 'web.db').replace(/\\/g, '/');
  const frontend = createDistributionServer({ databaseUrl: `file:${filename}` });
  t.after(async () => {
    for (const [key, previous] of Object.entries({
      WA_USER_GATEWAY_URL: previousUrl,
      WA_USER_GATEWAY_SECRET: previousSecret,
      NODE_ENV: previousNodeEnv,
    })) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    await Promise.all([closeDistributionServer(frontend), stop(upstream)]);
    await rm(directory, { recursive: true, force: true });
  });
  process.env.NODE_ENV = 'test';
  process.env.WA_USER_GATEWAY_URL = await listen(upstream);
  process.env.WA_USER_GATEWAY_SECRET = serviceSecret;
  const origin = await listen(frontend);
  const route = `${origin}/api/user/whatsapp`;

  async function register(label: string) {
    const response = await fetch(`${origin}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ name: `Fixture ${label}`, email: `${label}@example.test`, password: 'synthetic-password' }),
    });
    assert.equal(response.status, 201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const payload = await response.json() as { user: { id: string } };
    return { cookie, id: payload.user.id };
  }

  const userA = await register('first');
  const userB = await register('second');
  assert.equal((await fetch(`${route}/status`, {
    headers: { Authorization: `Bearer ${serviceSecret}`, 'X-Stickerwave-User': userA.id },
  })).status, 401);
  assert.equal((await fetch(`${route}/connect`, {
    method: 'POST', headers: { Cookie: userA.cookie, Origin: 'https://example.test' },
  })).status, 403);
  assert.equal(calls.length, 0);

  const status = await fetch(`${route}/status`, {
    headers: { Cookie: userA.cookie, 'X-Stickerwave-User': userB.id },
  });
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.equal(calls.at(-1)?.owner, userA.id);
  assert.equal(calls.at(-1)?.route, '/internal/user-whatsapp/status');
  assert.equal((await fetch(`${route}/connect`, {
    method: 'POST', headers: { Cookie: userB.cookie, Origin: origin },
  })).status, 200);
  assert.equal(calls.at(-1)?.owner, userB.id);
  assert.equal(calls.at(-1)?.route, '/internal/user-whatsapp/connect');

  const key = randomUUID();
  const visualMarker = 'synthetic-upload-bytes';
  const composition = new FormData();
  composition.set('visual', new Blob([visualMarker], { type: 'image/png' }), 'fixture.png');
  composition.set('kind', 'sticker');
  composition.set('recipient', '+12025550103');
  const send = await fetch(`${route}/send`, {
    method: 'POST',
    headers: { Cookie: userA.cookie, Origin: origin, 'Idempotency-Key': key },
    body: composition,
  });
  assert.equal(send.status, 200);
  assert.equal(calls.at(-1)?.owner, userA.id);
  assert.ok(calls.at(-1)?.body.includes(Buffer.from(visualMarker)));
  assert.equal((await fetch(`${route}/receipts/${key}`, { headers: { Cookie: userA.cookie } })).status, 200);
  assert.equal((await fetch(`${route}/receipts/${key}`, { headers: { Cookie: userB.cookie } })).status, 404);
  assert.ok(calls.every(call => call.validServiceAuth && !call.unexpectedHeader));
});
