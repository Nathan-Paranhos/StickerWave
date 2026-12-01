import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DisconnectReason, proto } from '@whiskeysockets/baileys';
import { createGatewayRuntime, type GatewayRuntime } from '../../src/http/server.js';
import type { GatewayConfig } from '../../src/config.js';
import type { MinimalWASocket } from '../../src/whatsapp/connection-manager.js';
import { verifyEncodedSoundStickerMessage } from '../../src/whatsapp/sound-sticker-protocol.js';

class TestSocket implements MinimalWASocket {
  readonly events = new EventEmitter();
  readonly ev = this.events as unknown as MinimalWASocket['ev'];
  readonly messages: proto.IMessage[] = [];
  user?: { id: string };
  failedRelay = false;
  loggedOut = false;

  waUploadToServer: MinimalWASocket['waUploadToServer'] = async (_path, { mediaType }) => ({
    mediaUrl: `https://example.test/${mediaType}`,
    directPath: `/${mediaType}`,
  });

  relayMessage: MinimalWASocket['relayMessage'] = async (_jid, message, { messageId }) => {
    if (this.failedRelay) throw new Error('synthetic relay failure');
    this.messages.push(message);
    return messageId;
  };

  sendMessage: MinimalWASocket['sendMessage'] = async () => {
    throw new Error('No text or audio fallback should run');
  };

  onWhatsApp: MinimalWASocket['onWhatsApp'] = async (...phones) => phones.map(phone => ({
    jid: `${phone.replace(/\D/g, '')}@s.whatsapp.net`,
    exists: true,
  }));

  logout = async () => {
    this.loggedOut = true;
  };

  end = () => {};

  open(account: string) {
    this.user = { id: account };
    this.events.emit('connection.update', { connection: 'open' });
  }
}

interface HostedStatus {
  status: string;
  linked: boolean;
  qrCodeDataUrl?: string | null;
  qrExpiresAt?: string | null;
  capabilities: { sticker: boolean; soundSticker: string };
}

const callerSecret = 'synthetic-test-only-server-auth-key';
const visual = await readFile(new URL('../../../../qa/fixtures/transparency.png', import.meta.url));
const accountA = '12025550101:1@s.whatsapp.net';
const accountB = '12025550102:1@s.whatsapp.net';

function headers(owner: string) {
  return { Authorization: `Bearer ${callerSecret}`, 'X-Stickerwave-User': owner };
}

function composition(kind: 'sticker' | 'sound' = 'sticker', content: Uint8Array = visual) {
  const form = new FormData();
  form.set('recipient', '+12025550103');
  form.set('kind', kind);
  form.set('visual', new Blob([new Uint8Array(content)], { type: 'image/png' }), 'visual.png');
  return form;
}

async function json<T>(response: Response): Promise<T> {
  assert.ok(response.ok, `Unexpected HTTP status ${response.status}`);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  return await response.json() as T;
}

async function waitForState(status: () => Promise<HostedStatus>, expected: string) {
  const deadline = performance.now() + 6000;
  let snapshot = await status();
  while (snapshot.status !== expected && performance.now() < deadline) {
    await delay(100);
    snapshot = await status();
  }
  assert.equal(snapshot.status, expected);
  return snapshot;
}

test('hosted WhatsApp isolates account lifecycle, QR and receipts across users and restart', { timeout: 180_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'stickerwave-hosted-test-'));
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const key = randomUUID();
  const sockets: TestSocket[] = [];
  let runtime: GatewayRuntime | undefined;
  let origin = '';

  const config: Partial<GatewayConfig> = {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    sessionDir: join(directory, 'sessions'),
    dbPath: join(directory, 'test.db'),
    sessionSecret: 'synthetic-test-only-encryption-key',
    userGatewaySecret: callerSecret,
    enableWaBot: false,
    enableWaUserSessions: true,
    enableSoundStickers: true,
    maxVisualUploadBytes: 2 * 1024 * 1024,
    enableExperimentalWaSoundSend: false,
    rateLimitMaxRequests: 1000,
    logLevel: 'silent',
  };

  async function start() {
    runtime = createGatewayRuntime(config, {
      socketFactory: ({ auth }) => {
        const socket = new TestSocket();
        sockets.push(socket);
        const previousAccount = auth.creds.me?.id;
        if (previousAccount) setImmediate(() => socket.open(previousAccount));
        return socket;
      },
    });
    origin = `http://127.0.0.1:${(await runtime.start()).port}`;
  }

  t.after(async () => {
    await runtime?.stop();
    await rm(directory, { recursive: true, force: true });
  });

  function request(route: string, owner: string, init?: RequestInit) {
    return fetch(`${origin}/internal/user-whatsapp/${route}`, {
      ...init,
      headers: { ...headers(owner), ...init?.headers },
      signal: AbortSignal.timeout(60_000),
    });
  }

  const snapshot = (owner: string) => request('status', owner).then(json<HostedStatus>);
  const connect = (owner: string) => request('connect', owner, { method: 'POST' }).then(json<HostedStatus>);
  const unlink = (owner: string) => request('unlink', owner, { method: 'POST' });
  const send = (owner: string, idempotencyKey: string, body: FormData) => request('send', owner, {
    method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body,
  });

  await start();
  const unauthorized = await fetch(`${origin}/internal/user-whatsapp/status`, {
    headers: { 'X-Stickerwave-User': ownerA },
  });
  assert.equal(unauthorized.status, 401);
  assert.equal((await request('status', 'missing-user-uuid')).status, 401);
  assert.equal((await request('status', ownerA, { headers: { Origin: 'http://127.0.0.1:5173' } })).status, 401);
  assert.equal((await snapshot(ownerA)).linked, false);
  assert.equal(sockets.length, 0);

  await Promise.all([connect(ownerA), connect(ownerA)]);
  assert.equal(sockets.length, 1);
  const first = sockets[0]!;
  first.events.emit('connection.update', { qr: 'synthetic-qr-fixture-one' });
  const qrA = await waitForState(() => snapshot(ownerA), 'WAITING_QR');
  assert.ok(qrA.qrCodeDataUrl?.startsWith('data:image/png;base64,'));
  assert.ok(qrA.qrExpiresAt && Date.parse(qrA.qrExpiresAt) > Date.now());
  assert.ok(!(await snapshot(ownerB)).qrCodeDataUrl);

  t.mock.timers.enable({ apis: ['Date'], now: new Date(qrA.qrExpiresAt) });
  try {
    assert.ok(!(await snapshot(ownerA)).qrCodeDataUrl);
    await connect(ownerA);
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(sockets.length, 2);
  const renewed = sockets[1]!;
  renewed.events.emit('connection.update', { qr: 'synthetic-qr-fixture-two' });
  const renewedQr = await waitForState(() => snapshot(ownerA), 'WAITING_QR');
  assert.notEqual(qrA.qrCodeDataUrl, renewedQr.qrCodeDataUrl);
  renewed.open(accountA);
  assert.equal((await waitForState(() => snapshot(ownerA), 'CONNECTED')).linked, true);
  assert.ok(!(await snapshot(ownerA)).qrCodeDataUrl);

  await connect(ownerB);
  const second = sockets[2]!;
  second.open(accountB);
  assert.equal((await waitForState(() => snapshot(ownerB), 'CONNECTED')).linked, true);

  const unsupported = await send(ownerA, randomUUID(), composition('sound'));
  assert.equal(unsupported.status, 422);
  assert.equal((await snapshot(ownerA)).capabilities.soundSticker, 'unverified');
  assert.equal((await send(ownerA, randomUUID(), composition('sticker', new Uint8Array(2 * 1024 * 1024 + 1)))).status, 413);
  assert.equal(renewed.messages.length, 0);
  const invalid = await send(ownerA, randomUUID(), composition('sticker', new Uint8Array([1, 2, 3])));
  assert.equal((await json<{ status: string }>(invalid)).status, 'FAILED');
  assert.equal(renewed.messages.length, 0);

  const simultaneous = await Promise.all([send(ownerA, key, composition()), send(ownerA, key, composition())]);
  assert.ok(simultaneous.some(response => response.ok));
  const ownerReceipt = await request(`receipts/${key}`, ownerA);
  assert.equal((await json<{ status: string }>(ownerReceipt)).status, 'RELAYED');
  assert.equal(renewed.messages.length, 1);
  assert.ok(renewed.messages[0]?.stickerMessage);
  assert.equal(second.messages.length, 0);
  assert.equal((await request(`receipts/${key}`, ownerB)).status, 404);

  renewed.failedRelay = true;
  const failedKey = randomUUID();
  const failedSend = await send(ownerA, failedKey, composition());
  assert.equal((await json<{ status: string }>(failedSend)).status, 'UNKNOWN');
  const failedReceipt = await json<{ status: string }>(await request(`receipts/${failedKey}`, ownerA));
  assert.ok(['FAILED', 'UNKNOWN'].includes(failedReceipt.status));
  assert.equal(renewed.messages.length, 1);

  assert.ok(runtime);
  await runtime.stop();
  config.enableExperimentalWaSoundSend = true;
  await start();
  assert.equal((await snapshot(ownerA)).linked, true);
  assert.equal((await snapshot(ownerB)).linked, true);
  await Promise.all([connect(ownerA), connect(ownerB)]);
  await waitForState(() => snapshot(ownerA), 'CONNECTED');
  await waitForState(() => snapshot(ownerB), 'CONNECTED');
  assert.equal(sockets.length, 5);
  const restoredA = sockets.find((socket, index) => index >= 3 && socket.user?.id === accountA)!;
  const restoredB = sockets.find((socket, index) => index >= 3 && socket.user?.id === accountB)!;
  assert.ok(restoredA && restoredB);
  assert.ok((await send(ownerA, key, composition())).ok);
  assert.equal(restoredA.messages.length, 0);

  await t.test('experimental path emits one native wire envelope per composition through the socket', async () => {
    assert.equal((await snapshot(ownerB)).capabilities.soundSticker, 'experimental');
    const wav = await readFile(new URL('../../../../public/sounds/pop.wav', import.meta.url));
    const separateAudio = composition('sound');
    separateAudio.set('audio', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
    const video = await readFile(new URL('../../../../qa/fixtures/video.webm', import.meta.url));
    const originalVideoAudio = composition('sound');
    originalVideoAudio.set('visual', new Blob([new Uint8Array(video)], { type: 'video/webm' }), 'clip.webm');
    for (const form of [separateAudio, originalVideoAudio]) {
      const receipt = await json<{ status: string }>(await send(ownerB, randomUUID(), form));
      assert.equal(receipt.status, 'RELAYED');
    }
    assert.equal(restoredB.messages.length, 2);
    for (const message of restoredB.messages) {
      const wire = verifyEncodedSoundStickerMessage(proto.Message.encode(message).finish());
      assert.equal(wire.valid, true, wire.reason);
      assert.ok(wire.embeddedAudioBytes);
    }
  });

  restoredA.events.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } }, date: new Date() },
  });
  assert.equal((await waitForState(() => snapshot(ownerA), 'LOGGED_OUT')).linked, false);
  assert.equal((await snapshot(ownerB)).status, 'CONNECTED');
  assert.ok((await unlink(ownerB)).ok);
  assert.equal(restoredB.loggedOut, true);
  assert.equal((await snapshot(ownerB)).linked, false);
});
