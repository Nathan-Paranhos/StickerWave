import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  GATEWAY_ERROR_CODES,
  STICKER_LIMITS_PROFILE,
  TERMINAL_JOB_STATUSES,
  type GatewayCapabilitiesResponse,
  type LocalGatewayReadyResponse,
  type LocalGatewayStatusSnapshot,
  type StickerSendJobSummary,
  type UserGatewayConfigResponse,
  type UserGatewayRotateResponse,
} from '@stickerwave/contracts';
import {
  apiFetch,
  extractGatewayErrorCode,
  loginUserViaBrowser,
  registerUserApi,
  registerUserViaBrowser,
} from '../helpers/auth.ts';
import { createTrackedContext, launchE2EBrowser } from '../helpers/browser.ts';
import {
  assertMagicBytes,
  generateMediaFixtures,
  probeMedia,
} from '../helpers/media-fixtures.ts';
import {
  probeLocalGatewayBuilt,
  probeRedesignedWhatsappUi,
  probeUserGatewayApi,
  requireMilestoneReady,
  type SkipCapableTestContext,
} from '../helpers/readiness.ts';
import {
  allocateFreePort,
  cleanupAll,
  createE2EWorkDir,
  startCloudMediaEngine,
  startWebAppServer,
} from '../helpers/servers.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface ControllableAdapterEvents {
  onQr?: (qr: string) => void;
  onPairingCode?: (code: string) => void;
  onAuthenticated?: () => void;
  onAuthFailure?: (message: string) => void;
  onReady?: (info: { phoneDigits: string | null; pushName: string | null }) => void;
  onDisconnected?: (reason: string) => void;
  onStateChanged?: (state: string) => void;
}

interface ControllableSendPayload {
  digits: string;
  visualBuffer: Buffer;
  visualMime: string;
  visualFilename: string;
  audioBuffer?: Buffer | null;
  audioMime?: string | null;
  audioFilename?: string | null;
  title?: string;
  author?: string;
  emojis?: string[];
}

interface ControllableAdapterController {
  events: ControllableAdapterEvents | null;
  sentStickers: ControllableSendPayload[];
  pairingRequests: string[];
  emitQr: (qr?: string) => void;
  emitReady: (phoneDigits?: string, pushName?: string) => void;
  emitDisconnected: (reason?: string) => void;
}

interface LoadedLocalGatewayModule {
  loadLocalGatewayConfig: (opts: {
    argv?: string[];
    configPath?: string;
    envFilePath?: string;
    overrides?: Record<string, unknown>;
  }) => Record<string, unknown>;
  createLocalGatewayRuntime: (
    cfg: Record<string, unknown>,
    deps?: { adapterFactory?: unknown; autoConnect?: boolean },
  ) => {
    config: Record<string, unknown>;
    start: () => Promise<{ host: string; port: number }>;
    stop: () => Promise<void>;
  };
}

async function importLocalGatewayModule(): Promise<LoadedLocalGatewayModule> {
  const probe = probeLocalGatewayBuilt(REPO_ROOT);
  const distIndex = resolve(REPO_ROOT, 'apps', 'local-gateway', 'dist', 'index.js');
  const target = existsSync(distIndex) ? distIndex : probe.entrypoint;
  if (!target) {
    throw new Error(probe.reason || 'Local gateway build output not found.');
  }
  return (await import(pathToFileURL(target).href)) as LoadedLocalGatewayModule;
}

function createControllableAdapterFactory(
  sessionDir: string,
  sessionId: string,
): {
  controller: ControllableAdapterController;
  adapterFactory: () => unknown;
} {
  let msgSeq = 0;
  const controller: ControllableAdapterController = {
    events: null,
    sentStickers: [],
    pairingRequests: [],
    emitQr(qr = `2@E2E_T2_QR_${Date.now()}`) {
      controller.events?.onQr?.(qr);
    },
    emitReady(phoneDigits = '5511988887777', pushName = 'StickerWave T2 User') {
      controller.events?.onAuthenticated?.();
      controller.events?.onReady?.({ phoneDigits, pushName });
    },
    emitDisconnected(reason = 'E2E_DISCONNECT') {
      controller.events?.onDisconnected?.(reason);
    },
  };

  const adapterFactory = () => ({
    getSessionUserDataDir() {
      return join(sessionDir, `session-${sessionId}`);
    },
    async initialize(events: ControllableAdapterEvents, _executablePath: string) {
      controller.events = events;
    },
    async requestPairingCode(digits: string) {
      controller.pairingRequests.push(digits);
      const code = 'T2CD-5678';
      controller.events?.onPairingCode?.(code);
      return code;
    },
    async cancelPairingCode() {
      // no-op
    },
    async sendSticker(payload: ControllableSendPayload) {
      controller.sentStickers.push(payload);
      const hasAudio = Boolean(payload.audioBuffer && payload.audioBuffer.byteLength > 0);
      msgSeq += 1;
      return {
        stickerMessageId: `wwebjs-t2-msg-${msgSeq}`,
        fallbackUsed: hasAudio,
        fallbackMode: hasAudio ? 'sticker-plus-audio-or-mp4' : 'none',
        fallbackMessageId: hasAudio ? `wwebjs-t2-fallback-${msgSeq}` : null,
      };
    },
    async logout() {
      // no-op
    },
    async destroy() {
      // no-op
    },
  });

  return { controller, adapterFactory };
}

async function startControllableLocalGateway(
  workDir: string,
  opts: {
    sessionId: string;
    gatewayToken: string;
    port?: number;
    allowedOrigins?: string[];
    autoConnect?: boolean;
    overrides?: Record<string, unknown>;
  },
) {
  const mod = await importLocalGatewayModule();
  const port = opts.port ?? (await allocateFreePort('127.0.0.1'));
  const sessionDir = join(workDir, `session-${opts.sessionId}`);
  const dataDir = join(workDir, `data-${opts.sessionId}`);
  const cfg = mod.loadLocalGatewayConfig({
    argv: ['--host', '127.0.0.1', '--port', String(port)],
    overrides: {
      host: '127.0.0.1',
      port,
      sessionId: opts.sessionId,
      gatewayToken: opts.gatewayToken,
      dataDir,
      sessionDir,
      ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
      ...(opts.overrides ?? {}),
    },
  });

  const { controller, adapterFactory } = createControllableAdapterFactory(
    String(cfg.sessionDir ?? sessionDir),
    String(cfg.sessionId ?? opts.sessionId),
  );
  const runtime = mod.createLocalGatewayRuntime(cfg, {
    adapterFactory,
    autoConnect: opts.autoConnect,
  });
  const started = await runtime.start();
  return {
    baseUrl: `http://${started.host}:${started.port}`,
    port: started.port,
    sessionDir: String(cfg.sessionDir ?? sessionDir),
    sessionId: String(cfg.sessionId ?? opts.sessionId),
    gatewayToken: String(cfg.gatewayToken ?? opts.gatewayToken),
    controller,
    stop: () => runtime.stop(),
  };
}

async function startSsrfTrapServer(): Promise<{
  url: string;
  hits: () => number;
  stop: () => Promise<void>;
}> {
  let hitCount = 0;
  const server = http.createServer((_req, res) => {
    hitCount += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('TRAP_HIT');
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/ssrf-probe`,
    hits: () => hitCount,
    stop: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

async function rawHttpRequest(
  baseUrl: string,
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const target = new URL(baseUrl);
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        method,
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
}

async function ensureM1M2Ready(
  t: SkipCapableTestContext,
  webBaseUrl: string,
  cookie?: string,
): Promise<boolean> {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return false;
  const m2 = await probeUserGatewayApi(webBaseUrl, cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return false;
  return true;
}

async function configureAndProbeWhatsappPage(
  t: SkipCapableTestContext,
  page: import('playwright').Page,
  webBaseUrl: string,
): Promise<boolean> {
  await page.goto(`${webBaseUrl}/whatsapp`, { waitUntil: 'load', timeout: 30_000 });
  await page.locator('main, .card, form, h1, h2').first().waitFor({ timeout: 15_000 });
  const m3 = await probeRedesignedWhatsappUi(page);
  return requireMilestoneReady(t, m3.ready, 'M3', m3.reason || 'Redesigned /whatsapp UI not ready');
}

function assertErrorEnvelope(body: unknown, expectedCode?: string): void {
  assert.equal(typeof body, 'object');
  assert.ok(body !== null);
  const record = body as Record<string, unknown>;
  assert.equal(record.ok, false);
  const code = extractGatewayErrorCode(body);
  assert.ok(typeof code === 'string' && /^GW-\d{4}$/.test(code), `Invalid error code: ${String(code)}`);
  if (expectedCode) {
    assert.equal(code, expectedCode);
  }
  const msg =
    typeof record.message === 'string'
      ? record.message
      : typeof (record.error as Record<string, unknown> | undefined)?.message === 'string'
        ? String((record.error as Record<string, unknown>).message)
        : '';
  assert.ok(msg.length > 0, 'Expected non-empty error message in error envelope');
}

after(async () => {
  await cleanupAll();
});

// ============================================================================
// F1 Boundaries: Shared Gateway & Local Capability Contracts (T2-F1-01 .. T2-F1-05)
// ============================================================================

test('T2-F1-01: STICKER_LIMITS_PROFILE maintains valid static/animated/upload/duration boundaries', () => {
  const { official, experimentalSoundSticker } = STICKER_LIMITS_PROFILE;
  assert.ok(official.staticMaxBytes < official.animatedMaxBytes);
  assert.equal(official.staticMaxBytes, 102_400);
  assert.equal(official.animatedMaxBytes, 512_000);
  assert.ok(Number.isInteger(experimentalSoundSticker.maxVisualUploadBytes));
  assert.ok(experimentalSoundSticker.maxVisualUploadBytes > 0);
  assert.equal(experimentalSoundSticker.maxVisualUploadBytes, 25 * 1024 * 1024);
  assert.ok(Number.isInteger(experimentalSoundSticker.maxAudioUploadBytes));
  assert.ok(experimentalSoundSticker.maxAudioUploadBytes > 0);
  assert.equal(experimentalSoundSticker.maxAudioUploadBytes, 20 * 1024 * 1024);
  assert.ok(experimentalSoundSticker.gatewayHardMaxDurationMs >= experimentalSoundSticker.maxDurationMs);
});

test('T2-F1-02: Cloud Media Engine rejects unknown CloudMediaFormat (avi, png) with 400 GW-4003', async () => {
  const work = await createE2EWorkDir('sw-t2-f1-02-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);
  const pngBytes = await readFile(fixtures.staticPng);

  for (const invalidFormat of ['avi', 'png']) {
    const form = new FormData();
    form.set('format', invalidFormat);
    form.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    const res = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 400, `Expected 400 for format=${invalidFormat}`);
    assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.INVALID_COMPOSITION);
  }
});

test('T2-F1-03: Gateway 401, 403, 400, and 413 responses conform to standard error envelope across endpoints', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f1-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f103_env',
    gatewayToken: 'swgw_t2_f103_token_1234567890',
    allowedOrigins: ['https://stickerwave.netlify.app'],
    autoConnect: true,
    overrides: { maxVisualUploadBytes: 2048 },
  });

  try {
    gw.controller.emitReady('5511911112222', 'Envelope Tester');

    // 401
    const r401 = await apiFetch(gw.baseUrl, '/api/v1/gateway/status');
    assert.equal(r401.status, 401);
    assertErrorEnvelope(r401.json, GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY);

    // 403
    const r403 = await apiFetch(gw.baseUrl, '/api/v1/gateway/status', {
      headers: {
        Origin: 'https://evil.attacker.example',
        Authorization: `Bearer ${gw.gatewayToken}`,
      },
    });
    assert.equal(r403.status, 403);
    assertErrorEnvelope(r403.json, GATEWAY_ERROR_CODES.FORBIDDEN_ORIGIN);

    // 400
    const r400 = await apiFetch(gw.baseUrl, '/api/v1/gateway/pairing-code', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: { phoneNumber: 'bad' },
    });
    assert.equal(r400.status, 400);
    assertErrorEnvelope(r400.json, GATEWAY_ERROR_CODES.INVALID_PHONE);

    // 413
    const pngBytes = await readFile(fixtures.staticPng);
    const oversizedPng = Buffer.concat([pngBytes, Buffer.alloc(4096, 0)]);
    assert.ok(oversizedPng.byteLength > 2048);
    const bigForm = new FormData();
    bigForm.set('recipientPhone', '+5511988887777');
    bigForm.set('visual', new Blob([oversizedPng], { type: 'image/png' }), 'big.png');
    const r413 = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: bigForm,
    });
    assert.equal(r413.status, 413);
    assertErrorEnvelope(r413.json, GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE);
  } finally {
    await gw.stop();
  }
});

test('T2-F1-04: Cancelling a job already in TERMINAL_JOB_STATUSES returns 409 GW-4090', async () => {
  const work = await createE2EWorkDir('sw-t2-f1-04-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const adminSecret = 't2-f104-admin-secret';
  const sockEv = new EventEmitter();
  const fakeSocket = {
    ev: sockEv,
    user: { id: '5511999990000:1@s.whatsapp.net', name: 'TestBot' },
    async waUploadToServer() {
      return { mediaUrl: 'https://mmg.whatsapp.net/test', directPath: '/test' };
    },
    async relayMessage() {
      return 'wa-msg-t2f104';
    },
    async sendMessage() {
      return { key: { id: 'ack-1' } };
    },
    async onWhatsApp(...phones: string[]) {
      return phones.map((p) => ({ jid: `${p.replace(/\D/g, '')}@s.whatsapp.net`, exists: true }));
    },
    async logout() {},
    end() {},
  };

  const cloud = await startCloudMediaEngine(work.dir, {
    enableWaBot: true,
    enableSoundStickers: true,
    adminSecret,
    socketFactory: () => fakeSocket,
  });

  // Connect fake WhatsApp socket and authorize recipient
  const connRes = await apiFetch(cloud.baseUrl, '/api/v1/admin/whatsapp/connect', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminSecret}` },
    body: {},
  });
  assert.equal(connRes.status, 200);
  sockEv.emit('connection.update', { connection: 'open' });

  const challengeRes = await apiFetch<{ prefilledMessage: string }>(
    cloud.baseUrl,
    '/api/v1/recipients/authorization-request',
    { method: 'POST', body: { phone: '+5511988887777' } },
  );
  assert.equal(challengeRes.status, 200);
  const insecureConfirmRes = await apiFetch(cloud.baseUrl, '/api/v1/recipients/authorization-confirm', {
    method: 'POST',
    body: { phone: '+5511988887777', code: 'ABC234' },
  });
  assert.equal(insecureConfirmRes.status, 403);
  sockEv.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { remoteJid: '5511988887777@s.whatsapp.net', fromMe: false, id: 'auth-t2f104' },
      message: { conversation: challengeRes.json!.prefilledMessage },
    }],
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const [pngBytes, wavBytes] = await Promise.all([
    readFile(fixtures.staticPng),
    readFile(fixtures.toneWav),
  ]);
  const sendForm = new FormData();
  sendForm.set('recipientPhone', '+5511988887777');
  sendForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
  sendForm.set('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'tone.wav');

  const sendRes = await apiFetch<{ ok: boolean; job: StickerSendJobSummary }>(
    cloud.baseUrl,
    '/api/v1/stickers/send',
    { method: 'POST', body: sendForm },
  );
  assert.equal(sendRes.status, 202);
  const jobId = sendRes.json!.job.id;

  // Cancel once (may succeed -> CANCELLED, or if already SENT/PROCESSING return 409)
  const firstCancel = await apiFetch<{ ok: boolean; job?: StickerSendJobSummary }>(
    cloud.baseUrl,
    `/api/v1/stickers/jobs/${jobId}/cancel`,
    { method: 'POST', body: {} },
  );
  if (firstCancel.status === 200) {
    assert.equal(firstCancel.json?.job?.status, 'CANCELLED');
    assert.equal(TERMINAL_JOB_STATUSES.has('CANCELLED'), true);
  } else {
    // Wait briefly until terminal state if it had already entered UPLOADING/SENDING
    for (let i = 0; i < 60; i++) {
      const check = await apiFetch<StickerSendJobSummary>(cloud.baseUrl, `/api/v1/stickers/jobs/${jobId}`);
      if (check.json && TERMINAL_JOB_STATUSES.has(check.json.status)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  // Second cancel against terminal job MUST return 409 GW-4090
  const secondCancel = await apiFetch(cloud.baseUrl, `/api/v1/stickers/jobs/${jobId}/cancel`, {
    method: 'POST',
    body: {},
  });
  assert.equal(secondCancel.status, 409);
  assertErrorEnvelope(secondCancel.json, GATEWAY_ERROR_CODES.JOB_NOT_CANCELLABLE);
});

test('T2-F1-05: Local gateway capabilities explicitly report false for unsupported embedded audio flags', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f1-05-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f105_caps',
    gatewayToken: 'swgw_t2_f105_token_1234567890',
  });
  try {
    const res = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(res.status, 200);
    assert.strictEqual(res.json?.protocolField26Supported, false);
    assert.strictEqual(res.json?.soundStickerEmbeddedSupported, false);
    assert.strictEqual(res.json?.cloudMediaEnabled, false);
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F2 Boundaries: Local Gateway Runtime, Auth, CORS, PNA (T2-F2-01 .. T2-F2-05)
// ============================================================================

test('T2-F2-01: Local gateway rejects missing, empty Bearer, and wrong token with 401 GW-4010 and no leaks', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f2-01-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f201_auth',
    gatewayToken: 'swgw_t2_f201_secret_token_12345',
  });

  try {
    const authVariants: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'no-token', headers: {} },
      { label: 'empty-bearer', headers: { Authorization: 'Bearer ' } },
      { label: 'wrong-token', headers: { Authorization: 'Bearer wrong_token_123' } },
      { label: 'wrong-x-token', headers: { 'X-Gateway-Token': 'wrong_token_123' } },
    ];
    const routes: Array<{ path: string; method: string }> = [
      { path: '/api/v1/gateway/status', method: 'GET' },
      { path: '/api/v1/gateway/qr', method: 'GET' },
      { path: '/api/v1/gateway/connect', method: 'POST' },
      { path: '/api/v1/gateway/events', method: 'GET' },
      { path: '/api/v1/stickers/send', method: 'POST' },
    ];

    for (const variant of authVariants) {
      for (const route of routes) {
        const res = await apiFetch(gw.baseUrl, route.path, {
          method: route.method,
          headers: variant.headers,
          body: route.method === 'POST' && !route.path.includes('send') ? {} : undefined,
        });
        assert.equal(res.status, 401, `${variant.label} ${route.method} ${route.path} expected 401`);
        assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY);
        assert.equal(res.text.includes(gw.sessionId), false);
        assert.equal(res.text.includes(gw.gatewayToken), false);
      }
    }
  } finally {
    await gw.stop();
  }
});

test('T2-F2-02: Local gateway rejects valid token paired with mismatched X-Session-Id header', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f2-02-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_u_alice_01',
    gatewayToken: 'swgw_t2_f202_token_1234567890',
  });

  try {
    const res = await apiFetch(gw.baseUrl, '/api/v1/gateway/status', {
      headers: {
        Authorization: `Bearer ${gw.gatewayToken}`,
        'X-Session-Id': 'sw_u_bob_99',
      },
    });
    assert.equal(res.status, 401);
    const code = extractGatewayErrorCode(res.json);
    assert.ok(
      code === GATEWAY_ERROR_CODES.INVALID_SESSION || code === GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY,
      `Expected GW-4011 or GW-4010, got ${code}`,
    );
    assert.equal(res.text.includes('sw_u_alice_01'), false, 'Must not leak active sessionId');
  } finally {
    await gw.stop();
  }
});

test('T2-F2-03: Local gateway rejects disallowed and null Origins with 403 GW-4030 and omits CORS/PNA headers', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f2-03-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f203_cors',
    gatewayToken: 'swgw_t2_f203_token_1234567890',
    allowedOrigins: ['https://stickerwave.netlify.app'],
  });

  try {
    for (const badOrigin of ['https://evil.attacker.example', 'null']) {
      const getRes = await rawHttpRequest(gw.baseUrl, 'GET', '/api/v1/gateway/status', {
        Origin: badOrigin,
        Authorization: `Bearer ${gw.gatewayToken}`,
      });
      assert.equal(getRes.status, 403, `GET with Origin=${badOrigin} expected 403`);
      assertErrorEnvelope(JSON.parse(getRes.text), GATEWAY_ERROR_CODES.FORBIDDEN_ORIGIN);
      assert.equal(getRes.headers['access-control-allow-origin'], undefined);
      assert.equal(getRes.headers['access-control-allow-private-network'], undefined);

      const optRes = await rawHttpRequest(gw.baseUrl, 'OPTIONS', '/api/v1/gateway/connect', {
        Origin: badOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Private-Network': 'true',
      });
      assert.equal(optRes.status, 403, `OPTIONS with Origin=${badOrigin} expected 403`);
      assert.equal(optRes.headers['access-control-allow-origin'], undefined);
      assert.equal(optRes.headers['access-control-allow-private-network'], undefined);
    }
  } finally {
    await gw.stop();
  }
});

test('T2-F2-04: Local gateway CLI refuses invalid config path, malformed JSON, empty token, and invalid sessionId', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f2-04-');
  const cliPath = m1.entrypoint!;

  const badJsonPath = join(work.dir, 'malformed.json');
  await writeFile(badJsonPath, '{bad json', 'utf8');

  const emptyTokenPath = join(work.dir, 'empty-token.json');
  await writeFile(emptyTokenPath, JSON.stringify({ sessionId: 'valid_sess', gatewayToken: '' }), 'utf8');

  const cases: Array<{ label: string; args: string[]; env?: Record<string, string> }> = [
    { label: 'missing-config', args: ['--config', join(work.dir, 'does-not-exist.json')] },
    { label: 'malformed-json', args: ['--config', badJsonPath] },
    { label: 'empty-token', args: ['--config', emptyTokenPath] },
    {
      label: 'traversal-session-id',
      args: ['--session-id', '../bad', '--token', 'swgw_valid_token_1234567890'],
    },
    {
      label: 'short-session-id',
      args: ['--session-id', 'ab', '--token', 'swgw_valid_token_1234567890'],
    },
  ];

  for (const c of cases) {
    let exitCode = 0;
    let stderr = '';
    try {
      await execFileAsync(process.execPath, [cliPath, ...c.args], {
        cwd: work.dir,
        env: {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          ...(c.env ?? {}),
        },
        windowsHide: true,
        timeout: 25_000,
      });
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      exitCode = typeof e.code === 'number' ? e.code : 1;
      stderr = e.stderr ?? '';
    }
    assert.notEqual(exitCode, 0, `${c.label} should exit non-zero`);
    assert.ok(stderr.trim().length > 0, `${c.label} should output stderr diagnostic`);
  }
});

test('T2-F2-05: Local gateway enforces sliding-window rate limit with 429 GW-4290 and Retry-After >= 1', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f2-05-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f205_rate',
    gatewayToken: 'swgw_t2_f205_token_1234567890',
    overrides: { rateLimitMaxRequests: 5, rateLimitWindowMs: 60_000 },
  });

  try {
    let hit429 = false;
    for (let i = 0; i < 8; i++) {
      const res = await apiFetch(gw.baseUrl, '/api/v1/phones/validate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: { phoneNumber: '11 98888-7777', defaultCountry: 'BR' },
      });
      if (res.status === 429) {
        hit429 = true;
        assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.RATE_LIMITED);
        const retryAfter = Number(res.headers.get('retry-after'));
        assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `Expected Retry-After >= 1, got ${retryAfter}`);
        break;
      }
      assert.equal(res.status, 200);
    }
    assert.equal(hit429, true, 'Expected rate limit 429 response within 8 requests');
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F3 Boundaries: Local Gateway Pairing & Sticker Sending (T2-F3-01 .. T2-F3-05)
// ============================================================================

test('T2-F3-01: Local gateway pairing-code rejects invalid/injection phone inputs with 400 GW-4001', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f3-01-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f301_phone',
    gatewayToken: 'swgw_t2_f301_token_1234567890',
  });

  try {
    const badPhones = ['', '123', 'abcdefgh', '+5511999999999999999999', '11988887777;rm -rf /'];
    for (const phoneNumber of badPhones) {
      const res = await apiFetch(gw.baseUrl, '/api/v1/gateway/pairing-code', {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: { phoneNumber },
      });
      assert.equal(res.status, 400, `Expected 400 for phone="${phoneNumber}"`);
      assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.INVALID_PHONE);
    }
    assert.equal(gw.controller.pairingRequests.length, 0);
  } finally {
    await gw.stop();
  }
});

test('T2-F3-02: Local gateway rejects /stickers/send with 503 GW-5030 when WhatsApp is DISCONNECTED', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f3-02-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f302_disc',
    gatewayToken: 'swgw_t2_f302_token_1234567890',
  });

  try {
    const pngBytes = await readFile(fixtures.staticPng);
    const form = new FormData();
    form.set('recipientPhone', '+5511988887777');
    form.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');

    const res = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: form,
    });
    assert.equal(res.status, 503);
    assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED);
  } finally {
    await gw.stop();
  }
});

test('T2-F3-03: Local gateway rejects SSRF visualUrl/audioUrl fields with 400 GW-4002 and zero outbound fetches', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f3-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const trap = await startSsrfTrapServer();
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f303_ssrf',
    gatewayToken: 'swgw_t2_f303_token_1234567890',
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511911112222', 'SSRF Tester');
    const pngBytes = await readFile(fixtures.staticPng);

    const formVisualUrl = new FormData();
    formVisualUrl.set('recipientPhone', '+5511988887777');
    formVisualUrl.set('visualUrl', 'http://169.254.169.254/latest/meta-data');
    const r1 = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: formVisualUrl,
    });
    assert.equal(r1.status, 400);
    assertErrorEnvelope(r1.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    const formAudioTrap = new FormData();
    formAudioTrap.set('recipientPhone', '+5511988887777');
    formAudioTrap.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    formAudioTrap.set('audioUrl', trap.url);
    const r2 = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: formAudioTrap,
    });
    assert.equal(r2.status, 400);
    assertErrorEnvelope(r2.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    const formFileUrl = new FormData();
    formFileUrl.set('recipientPhone', '+5511988887777');
    formFileUrl.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    formFileUrl.set('audioUrl', 'file:///etc/passwd');
    const r3 = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: formFileUrl,
    });
    assert.equal(r3.status, 400);
    assertErrorEnvelope(r3.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);
    assert.equal(trap.hits(), 0, 'Local gateway must never fetch external SSRF URLs');
  } finally {
    await gw.stop();
    await trap.stop();
  }
});

test('T2-F3-04: Local gateway rejects corrupt, empty, and oversized visual payloads with 400 GW-4002 / 413 GW-4130', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f3-04-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f304_media',
    gatewayToken: 'swgw_t2_f304_token_1234567890',
    autoConnect: true,
    overrides: { maxVisualUploadBytes: 2048 },
  });

  try {
    gw.controller.emitReady('5511911112222', 'Media Tester');

    // Corrupt
    const corruptForm = new FormData();
    corruptForm.set('recipientPhone', '+5511988887777');
    corruptForm.set('visual', new Blob([Buffer.from('not-a-webp')], { type: 'image/webp' }), 'bad.webp');
    const rCorrupt = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: corruptForm,
    });
    assert.equal(rCorrupt.status, 400);
    assertErrorEnvelope(rCorrupt.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    // Empty (0 bytes)
    const emptyForm = new FormData();
    emptyForm.set('recipientPhone', '+5511988887777');
    emptyForm.set('visual', new Blob([Buffer.alloc(0)], { type: 'image/webp' }), 'empty.webp');
    const rEmpty = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: emptyForm,
    });
    assert.equal(rEmpty.status, 400);
    assertErrorEnvelope(rEmpty.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    // Oversized (> 2048 bytes)
    const pngBytes = await readFile(fixtures.staticPng);
    const oversizedPng = Buffer.concat([pngBytes, Buffer.alloc(4096, 0)]);
    assert.ok(oversizedPng.byteLength > 2048);
    const bigForm = new FormData();
    bigForm.set('recipientPhone', '+5511988887777');
    bigForm.set('visual', new Blob([oversizedPng], { type: 'image/png' }), 'oversized.png');
    const rBig = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: bigForm,
    });
    assert.equal(rBig.status, 413);
    assertErrorEnvelope(rBig.json, GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE);
  } finally {
    await gw.stop();
  }
});

test('T2-F3-05: Local gateway rejects non-multipart with 415 and sanitizes path-traversal filename', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f3-05-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f305_san',
    gatewayToken: 'swgw_t2_f305_token_1234567890',
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511911112222', 'Sanitize Tester');

    // Non-multipart JSON -> 415
    const r415 = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: { recipientPhone: '+5511988887777' },
    });
    assert.equal(r415.status, 415);
    assertErrorEnvelope(r415.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    // Path-traversal filename in multipart header
    const pngBytes = await readFile(fixtures.staticPng);
    const boundary = '----StickerWaveT2Boundary999';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="recipientPhone"\r\n\r\n+5511988887777\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="visual"; filename="../../etc/passwd"\r\nContent-Type: image/png\r\n\r\n`,
        'utf8',
      ),
      pngBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ]);

    const res = await fetch(`${gw.baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gw.gatewayToken}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    assert.ok(res.status === 200 || res.status === 202);
    for (let i = 0; i < 40 && gw.controller.sentStickers.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(gw.controller.sentStickers.length, 1);
    const recordedName = gw.controller.sentStickers[0]!.visualFilename;
    assert.equal(recordedName.includes('..'), false);
    assert.equal(recordedName.includes('/'), false);
    assert.equal(recordedName.includes('\\'), false);
    assert.equal(recordedName, 'passwd');
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F4 Boundaries: Feasibility & Limitations (T2-F4-01 .. T2-F4-05)
// ============================================================================

test('T2-F4-01: Invalid Chromium path causes /ready 503 and graceful connect failure without server crash', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f4-01-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f401_nochrome',
    gatewayToken: 'swgw_t2_f401_token_1234567890',
    overrides: { chromeExecutablePath: join(work.dir, 'nonexistent-chrome-bin') },
  });

  try {
    const readyRes = await apiFetch<LocalGatewayReadyResponse>(gw.baseUrl, '/ready');
    assert.equal(readyRes.status, 503);
    assert.equal(readyRes.json?.ready, false);
    assert.equal(readyRes.json?.chromiumReady, false);
    assert.ok((readyRes.json?.reasons.length ?? 0) >= 1);
    assert.match(readyRes.json!.reasons.join(' '), /Chromium|Chrome|nonexistent/i);

    const connRes = await apiFetch(gw.baseUrl, '/api/v1/gateway/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: {},
    });
    assert.equal(connRes.status, 503);
    assertErrorEnvelope(connRes.json, GATEWAY_ERROR_CODES.CHROMIUM_UNAVAILABLE);

    // Server remains healthy and reports ERROR snapshot
    const healthRes = await apiFetch<{ ok: boolean }>(gw.baseUrl, '/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json?.ok, true);

    const statusRes = await apiFetch<{ snapshot: LocalGatewayStatusSnapshot }>(
      gw.baseUrl,
      '/api/v1/gateway/status',
      { headers: { Authorization: `Bearer ${gw.gatewayToken}` } },
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json?.snapshot.status, 'ERROR');
    assert.equal(statusRes.json?.snapshot.lastErrorCode, GATEWAY_ERROR_CODES.CHROMIUM_UNAVAILABLE);
  } finally {
    await gw.stop();
  }
});

test('T2-F4-02: Local gateway defaults to whatsappBotEnabled=true regardless of ENABLE_WA_BOT=false env', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const prev = process.env.ENABLE_WA_BOT;
  process.env.ENABLE_WA_BOT = 'false';
  const work = await createE2EWorkDir('sw-t2-f4-02-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f402_env',
    gatewayToken: 'swgw_t2_f402_token_1234567890',
  });

  try {
    const caps = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.json?.whatsappBotEnabled, true);
    assert.equal(caps.json?.cloudMediaEnabled, false);
  } finally {
    await gw.stop();
    if (prev === undefined) delete process.env.ENABLE_WA_BOT;
    else process.env.ENABLE_WA_BOT = prev;
  }
});

test('T2-F4-03: Clearing User B session (clearSession=true) leaves User A session directory and status intact', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f4-03-');
  const gwA = await startControllableLocalGateway(work.dir, {
    sessionId: 'user_a_sess',
    gatewayToken: 'swgw_t2_f403_a_token_12345678',
    autoConnect: true,
  });
  const gwB = await startControllableLocalGateway(work.dir, {
    sessionId: 'user_b_sess',
    gatewayToken: 'swgw_t2_f403_b_token_12345678',
    autoConnect: true,
  });

  try {
    gwA.controller.emitReady('5511911110001', 'User A');
    gwB.controller.emitReady('5511911110002', 'User B');

    const sessDirA = join(gwA.sessionDir, `session-${gwA.sessionId}`);
    const sessDirB = join(gwB.sessionDir, `session-${gwB.sessionId}`);
    await mkdir(sessDirA, { recursive: true });
    await mkdir(sessDirB, { recursive: true });
    const markerA = join(sessDirA, 'auth-state.json');
    const markerB = join(sessDirB, 'auth-state.json');
    await writeFile(markerA, '{"user":"A"}', 'utf8');
    await writeFile(markerB, '{"user":"B"}', 'utf8');

    const discB = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      gwB.baseUrl,
      '/api/v1/gateway/disconnect',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gwB.gatewayToken}` },
        body: { clearSession: true },
      },
    );
    assert.equal(discB.status, 200);
    assert.equal(discB.json?.snapshot.status, 'LOGGED_OUT');
    assert.equal(existsSync(markerB), false, 'User B session dir should be removed');

    const statusA = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      gwA.baseUrl,
      '/api/v1/gateway/status',
      { headers: { Authorization: `Bearer ${gwA.gatewayToken}` } },
    );
    assert.equal(statusA.status, 200);
    assert.equal(statusA.json?.snapshot.status, 'CONNECTED');
    assert.equal(statusA.json?.snapshot.whatsappConnected, true);
    assert.equal(existsSync(markerA), true, 'User A session files must remain untouched');
  } finally {
    await gwA.stop();
    await gwB.stop();
  }
});

test('T2-F4-04: Corrupt audio on local gateway and > maxSeconds audio on Cloud Media resolve cleanly without hanging', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f4-04-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir, { maxSeconds: 5 });
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f404_audio',
    gatewayToken: 'swgw_t2_f404_token_1234567890',
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511911112222', 'Audio Limiter');
    const [pngBytes, longWavBytes] = await Promise.all([
      readFile(fixtures.staticPng),
      readFile(fixtures.longToneWav),
    ]);

    // 1) Corrupt audio on local gateway -> 400 GW-4002
    const badAudioForm = new FormData();
    badAudioForm.set('recipientPhone', '+5511988887777');
    badAudioForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    badAudioForm.set('audio', new Blob([Buffer.from('not-audio-bytes')], { type: 'audio/wav' }), 'bad.wav');
    const badRes = await apiFetch(gw.baseUrl, '/api/v1/stickers/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      body: badAudioForm,
    });
    assert.equal(badRes.status, 400);
    assertErrorEnvelope(badRes.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    // 2) > maxSeconds (20s vs 5s cap) on Cloud Media Engine -> trims cleanly or rejects with 400/422 without hanging
    const longForm = new FormData();
    longForm.set('format', 'opus');
    longForm.set('audio', new Blob([longWavBytes], { type: 'audio/wav' }), 'long.wav');
    const cloudRes = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, {
      method: 'POST',
      body: longForm,
      signal: AbortSignal.timeout(60_000),
    });
    if (cloudRes.status === 200) {
      const oggBuf = Buffer.from(await cloudRes.arrayBuffer());
      assertMagicBytes(oggBuf, 'ogg');
      const probed = await probeMedia(oggBuf);
      const durSec = Number(probed.format?.duration ?? 0);
      assert.ok(durSec > 0 && durSec <= 5.5, `Expected duration <= 5.5s, got ${durSec}s`);
    } else {
      assert.ok(cloudRes.status === 400 || cloudRes.status === 422);
    }
  } finally {
    await gw.stop();
  }
});

test('T2-F4-05: Local gateway /api/v1/capabilities leaks no tokens, session secrets, or phone numbers', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t2-f4-05-');
  const secretToken = 'swgw_t2_f405_ultra_secret_token_999';
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t2_f405_priv',
    gatewayToken: secretToken,
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511987654321', 'Private User');
    const res = await apiFetch<Record<string, unknown>>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(res.status, 200);
    assert.equal(res.text.includes(secretToken), false);
    assert.equal(res.text.includes('5511987654321'), false);
    assert.equal(res.text.includes('sessionSecret'), false);
    assert.equal('gatewayToken' in (res.json ?? {}), false);
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F5 Boundaries: Per-User Web API & Two-User Isolation (T2-F5-01 .. T2-F5-05)
// ============================================================================

test('T2-F5-01: Unauthenticated and tampered-cookie requests to all /api/user/gateway* endpoints return 401', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f5-01-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F501B',
    email: 'alice-t2-f501@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  await apiFetch(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userA.cookie,
    body: {},
  });

  const requests: Array<{ method: string; path: string; body?: unknown }> = [
    { method: 'GET', path: '/api/user/gateway' },
    { method: 'PUT', path: '/api/user/gateway', body: { gatewayUrl: 'http://127.0.0.1:3002' } },
    { method: 'POST', path: '/api/user/gateway/rotate', body: {} },
    { method: 'DELETE', path: '/api/user/gateway' },
  ];

  for (const cookie of [undefined, 'sw_session=tampered.invalid.token']) {
    for (const req of requests) {
      const res = await apiFetch(web.baseUrl, req.path, {
        method: req.method,
        cookie,
        body: req.body,
      });
      assert.equal(res.status, 401, `${req.method} ${req.path} expected 401`);
      assert.equal(res.text.includes('swgw_'), false);
    }
  }
});

test('T2-F5-02: PUT /api/user/gateway rejects SSRF, LAN/metadata IPs, bad schemes, and credentials in URL with 400', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f5-02-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F502B',
    email: 'alice-t2-f502@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  const validUrl = 'http://127.0.0.1:3002';
  const initPut = await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userA.cookie,
    body: { gatewayUrl: validUrl },
  });
  assert.equal(initPut.status, 200);

  const badUrls = [
    'https://169.254.169.254',
    'https://10.0.0.1:3002',
    'https://192.168.1.10',
    'https://172.16.0.5',
    'http://metadata.google.internal',
    'https://foo.internal',
    'file:///etc/passwd',
    'ftp://example.com',
    'https://user:secret@gw.example.com',
    'not-a-url',
  ];

  for (const badUrl of badUrls) {
    const res = await apiFetch(web.baseUrl, '/api/user/gateway', {
      method: 'PUT',
      cookie: userA.cookie,
      body: { gatewayUrl: badUrl },
    });
    assert.equal(res.status, 400, `Expected 400 for gatewayUrl="${badUrl}", got ${res.status}`);
  }

  const afterGet = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userA.cookie,
  });
  assert.equal(afterGet.json?.gateway.gatewayUrl, validUrl);
});

test('T2-F5-03: PUT /api/user/gateway rejects invalid sessionId patterns with 400', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f5-03-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F503B',
    email: 'alice-t2-f503@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  const invalidSessions = ['', 'abc', 'a'.repeat(65), '../etc', 'bad session!', 'user$1'];
  for (const sessionId of invalidSessions) {
    const res = await apiFetch(web.baseUrl, '/api/user/gateway', {
      method: 'PUT',
      cookie: userA.cookie,
      body: { gatewayUrl: 'http://127.0.0.1:3002', sessionId },
    });
    assert.equal(res.status, 400, `Expected 400 for sessionId="${sessionId}", got ${res.status}`);
  }
});

test('T2-F5-04: User B cannot hijack User A userId, sessionId, or gatewayToken via PUT /api/user/gateway', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f5-04-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F504B',
    email: 'alice-t2-f504@example.com',
    password: 'password123',
  });
  const userB = await registerUserApi(web.baseUrl, {
    name: 'Bob F504B',
    email: 'bob-t2-f504@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userA.cookie,
    body: { gatewayUrl: 'http://127.0.0.1:3002' },
  });
  const rotA = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userA.cookie,
    body: {},
  });
  assert.equal(rotA.status, 200);

  const hijackRes = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userB.cookie,
    body: {
      gatewayUrl: 'http://127.0.0.1:3999',
      sessionId: rotA.json!.gateway.sessionId,
      userId: userA.user.id,
    },
  });
  assert.ok(
    [200, 400, 403, 409].includes(hijackRes.status),
    `Expected 200/400/403/409 for cross-user PUT, got ${hijackRes.status}`,
  );
  if (hijackRes.status === 200) {
    assert.equal(hijackRes.json?.gateway.userId, userB.user.id);
    assert.notEqual(hijackRes.json?.gateway.gatewayToken, rotA.json?.gateway.gatewayToken);
  }

  const getA = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userA.cookie,
  });
  assert.equal(getA.status, 200);
  assert.equal(getA.json?.gateway.gatewayUrl, 'http://127.0.0.1:3002');
  assert.equal(getA.json?.gateway.gatewayToken, rotA.json?.gateway.gatewayToken);
  assert.equal(getA.json?.gateway.sessionId, rotA.json?.gateway.sessionId);
});

test('T2-F5-05: /api/user/gateway enforces CSRF Origin check (403), body size limit (413), and JSON syntax (400)', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f5-05-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F505B',
    email: 'alice-t2-f505@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  // Cross-origin CSRF -> 403
  const csrfRes = await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userA.cookie,
    headers: { Origin: 'https://evil.example' },
    body: { gatewayUrl: 'http://127.0.0.1:3002' },
  });
  assert.equal(csrfRes.status, 403);

  // Oversized body (> 384 KB) -> 413
  const bigRes = await fetch(`${web.baseUrl}/api/user/gateway`, {
    method: 'PUT',
    headers: {
      Cookie: userA.cookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ gatewayUrl: 'http://127.0.0.1:3002', padding: 'x'.repeat(400 * 1024) }),
  });
  assert.equal(bigRes.status, 413);

  // Malformed JSON -> 400
  const badJsonRes = await fetch(`${web.baseUrl}/api/user/gateway`, {
    method: 'PUT',
    headers: {
      Cookie: userA.cookie,
      'Content-Type': 'application/json',
    },
    body: '{bad',
  });
  assert.equal(badJsonRes.status, 400);
});

// ============================================================================
// F6 Boundaries: Cloud Media Engine (T2-F6-01 .. T2-F6-05)
// ============================================================================

test('T2-F6-01: Cloud Media Engine rejects missing visual for webp and missing audio/video for opus with 400 GW-4003', async () => {
  const work = await createE2EWorkDir('sw-t2-f6-01-');
  const cloud = await startCloudMediaEngine(work.dir);

  const webpNoVisual = new FormData();
  webpNoVisual.set('format', 'webp');
  const r1 = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', {
    method: 'POST',
    body: webpNoVisual,
  });
  assert.equal(r1.status, 400);
  assertErrorEnvelope(r1.json, GATEWAY_ERROR_CODES.INVALID_COMPOSITION);

  const opusNoAudio = new FormData();
  opusNoAudio.set('format', 'opus');
  const r2 = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', {
    method: 'POST',
    body: opusNoAudio,
  });
  assert.equal(r2.status, 400);
  assertErrorEnvelope(r2.json, GATEWAY_ERROR_CODES.INVALID_COMPOSITION);
});

test('T2-F6-02: Cloud Media Engine sniffs magic bytes and rejects spoofed image/png corrupt payload with 400 GW-4003', async () => {
  const work = await createE2EWorkDir('sw-t2-f6-02-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const corruptBytes = await readFile(fixtures.corruptPng);
  const form = new FormData();
  form.set('format', 'webp');
  form.set('visual', new Blob([corruptBytes], { type: 'image/png' }), 'ok.png');

  const res = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 400);
  assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.INVALID_COMPOSITION);
});

test('T2-F6-03: Cloud Media Engine rejects visualUrl/audioUrl SSRF fields with 400 GW-4002 and zero outbound requests', async () => {
  const work = await createE2EWorkDir('sw-t2-f6-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);
  const trap = await startSsrfTrapServer();

  try {
    const pngBytes = await readFile(fixtures.staticPng);
    const f1 = new FormData();
    f1.set('format', 'webp');
    f1.set('visualUrl', 'http://10.0.0.1/img.png');
    const r1 = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', { method: 'POST', body: f1 });
    assert.equal(r1.status, 400);
    assertErrorEnvelope(r1.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    const f2 = new FormData();
    f2.set('format', 'mp4');
    f2.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    f2.set('audioUrl', trap.url);
    const r2 = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', { method: 'POST', body: f2 });
    assert.equal(r2.status, 400);
    assertErrorEnvelope(r2.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    const f3 = new FormData();
    f3.set('format', 'mp4');
    f3.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    f3.set('audioUrl', 'http://169.254.169.254/');
    const r3 = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', { method: 'POST', body: f3 });
    assert.equal(r3.status, 400);
    assertErrorEnvelope(r3.json, GATEWAY_ERROR_CODES.INVALID_MEDIA);

    assert.equal(trap.hits(), 0);
  } finally {
    await trap.stop();
  }
});

test('T2-F6-04: Cloud Media Engine rejects uploads exceeding maxVisualUploadBytes cap with 413 GW-4130', async () => {
  const work = await createE2EWorkDir('sw-t2-f6-04-');
  const cloud = await startCloudMediaEngine(work.dir, {
    maxVisualUploadBytes: 4096,
    maxAudioUploadBytes: 4096,
  });

  // Server multipart cap is maxVisualUploadBytes + maxAudioUploadBytes + 512 KB (~520 KB)
  const oversized = Buffer.alloc(600 * 1024, 0x41);
  for (const endpoint of ['/api/v1/media/convert', '/api/v1/stickers/process']) {
    const form = new FormData();
    form.set('format', 'webp');
    form.set('visual', new Blob([oversized], { type: 'image/png' }), 'huge.png');
    const res = await apiFetch(cloud.baseUrl, endpoint, { method: 'POST', body: form });
    assert.equal(res.status, 413, `Expected 413 for ${endpoint}`);
    assertErrorEnvelope(res.json, GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE);
  }
});

test('T2-F6-05: Cloud Media Engine returns 503 GW-5031 on bot routes and 403 GW-4030 on disallowed Origin', async () => {
  const work = await createE2EWorkDir('sw-t2-f6-05-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const adminSecret = 't2-f605-admin-secret';
  const cloud = await startCloudMediaEngine(work.dir, {
    enableWaBot: false,
    adminSecret,
    allowedOrigins: ['https://stickerwave.netlify.app'],
  });

  const rConnect = await apiFetch(cloud.baseUrl, '/api/v1/admin/whatsapp/connect', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminSecret}` },
    body: {},
  });
  assert.equal(rConnect.status, 503);
  assertErrorEnvelope(rConnect.json, GATEWAY_ERROR_CODES.SOUND_STICKERS_DISABLED);

  const pngBytes = await readFile(fixtures.staticPng);
  const sendForm = new FormData();
  sendForm.set('recipientPhone', '+5511988887777');
  sendForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
  const rSend = await apiFetch(cloud.baseUrl, '/api/v1/stickers/send', {
    method: 'POST',
    body: sendForm,
  });
  assert.equal(rSend.status, 503);
  assertErrorEnvelope(rSend.json, GATEWAY_ERROR_CODES.SOUND_STICKERS_DISABLED);

  const evilForm = new FormData();
  evilForm.set('format', 'webp');
  evilForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
  const rEvil = await apiFetch(cloud.baseUrl, '/api/v1/media/convert', {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
    body: evilForm,
  });
  assert.equal(rEvil.status, 403);
  assertErrorEnvelope(rEvil.json, GATEWAY_ERROR_CODES.FORBIDDEN_ORIGIN);

  const okForm = new FormData();
  okForm.set('format', 'webp');
  okForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
  const rOk = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, {
    method: 'POST',
    headers: { Origin: 'https://stickerwave.netlify.app' },
    body: okForm,
  });
  assert.equal(rOk.status, 200);
  assertMagicBytes(Buffer.from(await rOk.arrayBuffer()), 'webp');
});

// ============================================================================
// F7 Boundaries: /whatsapp UI Auth & Config/Token Gen (T2-F7-01 .. T2-F7-05)
// ============================================================================

test('T2-F7-01: Logged-out /whatsapp locks personal gateway controls behind auth prompt with zero GATEWAY_ADMIN_SECRET', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f7-01-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, { gatewayUrl: cloud.baseUrl, setWhatsappGatewayEnv: true });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const html = await page.content();
    assert.equal(/GATEWAY_ADMIN_SECRET/i.test(html), false);
    assert.equal(
      await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).count(),
      0,
    );
    await page.getByRole('link', { name: /(Entrar|Criar conta|Sign in|Create account)/i }).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F7-02: /whatsapp rejects SSRF and disallowed gateway URLs inline and does not persist them', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f7-02-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice T2F702',
      email: 'alice-t2-f702@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();

    for (const badUrl of ['http://169.254.169.254', 'ftp://bad', 'http://10.0.0.1:3002', 'javascript:alert(1)']) {
      await urlInput.fill(badUrl);
      await saveBtn.click();
      await page.locator('[role="alert"], .notice, .error, [data-error]').first().waitFor({ timeout: 5000 });
    }

    await page.reload({ waitUntil: 'networkidle' });
    const persisted = await urlInput.inputValue();
    assert.equal(persisted.includes('169.254.169.254'), false);
    assert.equal(persisted.includes('10.0.0.1'), false);
    assert.equal(persisted.includes('javascript:'), false);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F7-03: /whatsapp rejects empty URL or invalid sessionId without clobbering valid saved config', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f7-03-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice T2F703',
      email: 'alice-t2-f703@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();

    await urlInput.fill('http://127.0.0.1:3033');
    const putOk = page.waitForResponse((r) => r.url().includes('/api/user/gateway') && r.request().method() === 'PUT' && r.status() === 200);
    await saveBtn.click();
    await putOk;

    await urlInput.fill('');
    await saveBtn.click();
    await page.locator('[role="alert"], .notice, .error, [data-error]').first().waitFor({ timeout: 5000 });

    const sessionInput = page.locator('input[name*="sessionId" i], input[placeholder*="session" i]').first();
    if ((await sessionInput.count()) > 0 && (await sessionInput.isEditable())) {
      await urlInput.fill('http://127.0.0.1:3033');
      await sessionInput.fill('ab');
      await saveBtn.click();
      await page.locator('[role="alert"], .notice, .error, [data-error]').first().waitFor({ timeout: 5000 });
    }

    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await urlInput.inputValue(), 'http://127.0.0.1:3033');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F7-04: Rotating token stores no sw_gw_admin_secret in Web Storage and masks token in DOM by default', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f7-04-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice T2F704',
      email: 'alice-t2-f704@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const rotPromise = page.waitForResponse((r) => r.url().includes('/api/user/gateway/rotate') && r.status() === 200);
    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().click();
    const rotData = (await (await rotPromise).json()) as UserGatewayRotateResponse;
    const fullToken = rotData.configBundle.gatewayToken;
    assert.ok(fullToken.startsWith('swgw_'));

    const storageDump = await page.evaluate(() => ({
      localKeys: Object.keys(window.localStorage),
      sessionKeys: Object.keys(window.sessionStorage),
      bodyText: document.body.innerText,
      passwordInputs: document.querySelectorAll('input[type="password"]').length,
    }));

    assert.equal(storageDump.localKeys.includes('sw_gw_admin_secret'), false);
    assert.equal(storageDump.sessionKeys.includes('sw_gw_admin_secret'), false);
    assert.ok(
      !storageDump.bodyText.includes(fullToken) || storageDump.passwordInputs > 0,
      'Full gateway token should be masked or inside password input by default',
    );
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F7-05: Signing out on /whatsapp clears personal gateway token/controls and keeps Cloud Media visible', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f7-05-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, { gatewayUrl: cloud.baseUrl, setWhatsappGatewayEnv: true });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice T2F705',
      email: 'alice-t2-f705@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const rotPromise = page.waitForResponse((r) => r.url().includes('/api/user/gateway/rotate') && r.status() === 200);
    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().click();
    const rotData = (await (await rotPromise).json()) as UserGatewayRotateResponse;

    await page.getByRole('button', { name: /(Sair|Sign out)/i }).first().click();
    await page.getByRole('link', { name: /(Entrar|Criar conta|Sign in|Create account)/i }).first().waitFor({ timeout: 10_000 });
    const bodyAfter = await page.evaluate(() => document.body.innerText);
    assert.equal(bodyAfter.includes(rotData.gateway.sessionId), false);
    await page.getByText(/Cloud|WebP.*Opus.*MP4/i).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

// ============================================================================
// F8 Boundaries: /whatsapp Pairing Controls & Cloud Media Coexistence (T2-F8-01 .. T2-F8-05)
// ============================================================================

test('T2-F8-01: Offline personal local gateway shows unreachable notice while Cloud Media card stays active', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f8-01-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, { gatewayUrl: cloud.baseUrl, setWhatsappGatewayEnv: true });
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice T2F801',
    email: 'alice-t2-f801@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const closedPort = await allocateFreePort();
  await apiFetch(web.baseUrl, '/api/user/gateway/rotate', { method: 'POST', cookie: user.cookie, body: {} });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${closedPort}` },
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-t2-f801@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const testBtn = page.getByRole('button', { name: /(Testar conexão|Test connection|Atualizar|Refresh)/i }).first();
    if (await testBtn.isVisible().catch(() => false)) {
      await testBtn.click();
    }
    await page.getByText(/GW-0000|offline|inacessível|unreachable|não conectado/i).first().waitFor({ timeout: 10_000 });
    await page.getByText(/WebP.*Opus.*MP4|Cloud Media/i).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F8-02: Token mismatch between UI and local gateway surfaces 401 GW-4010 notice clearly', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f8-02-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice T2F802',
    email: 'alice-t2-f802@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}`, sessionId: rot.json!.gateway.sessionId },
  });

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: rot.json!.gateway.sessionId,
    gatewayToken: 'swgw_different_mismatch_token_999999',
    port,
    allowedOrigins: [web.baseUrl],
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-t2-f802@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    let saw401 = false;
    page.on('response', (r) => {
      if (r.url().startsWith(gw.baseUrl) && r.status() === 401) saw401 = true;
    });

    await page.getByRole('button', { name: /(Conectar|Gerar QR|Connect|Generate QR|Testar|Test)/i }).first().click();
    await page.getByText(/GW-4010|token|inválido|unauthorized|sincronize/i).first().waitFor({ timeout: 10_000 });
    assert.equal(saw401, true);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T2-F8-03: Malformed phone in /whatsapp Pairing Code form shows inline error without crashing SSE', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f8-03-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice T2F803',
    email: 'alice-t2-f803@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}`, sessionId: rot.json!.gateway.sessionId },
  });

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: rot.json!.gateway.sessionId,
    gatewayToken: rot.json!.configBundle.gatewayToken,
    port,
    allowedOrigins: [web.baseUrl],
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-t2-f803@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const phoneInput = page.locator('input[type="tel"], input[placeholder*="55"]').first();
    const pairBtn = page.getByRole('button', { name: /(Código de pareamento|Gerar código|Pairing code|Request.*code)/i }).first();

    for (const badPhone of ['abc', '12']) {
      await phoneInput.fill(badPhone);
      await pairBtn.click();
      await page.getByText(/GW-4001|telefone.*inválido|invalid.*phone|número.*válido/i).first().waitFor({ timeout: 8000 });
    }
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T2-F8-04: Abruptly stopping local gateway updates /whatsapp SSE status cleanly with zero pageerror', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f8-04-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice T2F804',
    email: 'alice-t2-f804@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}`, sessionId: rot.json!.gateway.sessionId },
  });

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: rot.json!.gateway.sessionId,
    gatewayToken: rot.json!.configBundle.gatewayToken,
    port,
    allowedOrigins: [web.baseUrl],
    autoConnect: true,
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    gw.controller.emitReady('5511911112222', 'SSE Drop User');
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-t2-f804@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.getByText('+5511*****2222').waitFor({ timeout: 10_000 });
    await gw.stop();
    await page.getByText(/offline|desconectado|erro|unreachable|reconectar/i).first().waitFor({ timeout: 12_000 });
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop().catch(() => undefined);
  }
});

test('T2-F8-05: Offline Cloud Media Engine does not disable personal local gateway pairing controls on /whatsapp', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f8-05-');
  const closedCloudPort = await allocateFreePort();
  const web = await startWebAppServer(work.dir, {
    gatewayUrl: `http://127.0.0.1:${closedCloudPort}`,
    setWhatsappGatewayEnv: true,
  });
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice T2F805',
    email: 'alice-t2-f805@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}`, sessionId: rot.json!.gateway.sessionId },
  });

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: rot.json!.gateway.sessionId,
    gatewayToken: rot.json!.configBundle.gatewayToken,
    port,
    allowedOrigins: [web.baseUrl],
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-t2-f805@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.getByText(/indisponível|unavailable|offline/i).first().waitFor({ timeout: 10_000 });
    assert.equal(
      await page.getByRole('button', { name: /(Conectar|Gerar QR|Connect|Generate QR)/i }).first().isEnabled(),
      true,
    );
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

// ============================================================================
// F9 Boundaries: Per-User Vault & Studio/Modal Integration (T2-F9-01 .. T2-F9-05)
// ============================================================================

test('T2-F9-01: Static Vault isolates User A personal gateway URL/token/sessionId from User B', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f9-01-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.route('**/api/**', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body>Static host</body></html>',
      }),
    );

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Vault User A',
      email: 'vault-a-t2f901@example.com',
      password: 'password123',
    });
    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill('http://127.0.0.1:3044');
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();
    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().click();

    await page.getByRole('button', { name: /(Sair|Sign out)/i }).first().click();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Vault User B',
      email: 'vault-b-t2f901@example.com',
      password: 'password123',
    });
    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    assert.notEqual(await urlInput.inputValue(), 'http://127.0.0.1:3044');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F9-02: ExportDialog falls back automatically to local browser export when Cloud Media returns 502', async () => {
  const work = await createE2EWorkDir('sw-t2-f9-02-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, {
    gatewayUrl: cloud.baseUrl,
    setWhatsappGatewayEnv: true,
  });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    let saw502Convert = false;
    const page = await tracked.newPage();
    await page.route('**/api/v1/media/convert', (route) => {
      saw502Convert = true;
      return route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'GW-5030', message: 'Upstream down' }),
      });
    });

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Fallback F902',
      email: 'fallback-t2f902@example.com',
      password: 'password123',
    });
    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    const exportBtn = page.locator('.export-button');
    await exportBtn.waitFor();
    await exportBtn.click();

    const exportModal = page.getByRole('dialog');
    await exportModal.waitFor();
    await exportModal.locator('.wa-cloud-pill').waitFor({ timeout: 10_000 });
    await exportModal.getByRole('button', { name: /(Baixar figurinha WebP|Download WebP sticker)/i }).click();

    const dlLink = exportModal.getByRole('link', { name: /(Baixar arquivo|Download file)/i });
    await dlLink.waitFor({ timeout: 30_000 });
    assert.equal(saw502Convert, true, 'Expected ExportDialog to attempt Cloud Media convert and fall back on 502');
    const dlPromise = page.waitForEvent('download');
    await dlLink.click();
    const download = await dlPromise;
    const buf = await readFile((await download.path())!);
    assertMagicBytes(buf, 'webp');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T2-F9-03: SendToWhatsAppModal handles visual-only project (0 audio tracks) cleanly without invalid sound-sticker send', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f9-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'VisualOnly F903',
    email: 'visual-t2f903@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}`, sessionId: rot.json!.gateway.sessionId },
  });

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: rot.json!.gateway.sessionId,
    gatewayToken: rot.json!.configBundle.gatewayToken,
    port,
    allowedOrigins: [web.baseUrl],
    autoConnect: true,
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    gw.controller.emitReady('5511911112222', 'Visual User');
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'visual-t2f903@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.locator('input[type="file"][accept*="image"]').setInputFiles(fixtures.repoTransparencyPng);
    await page.locator('.wa-send-header-btn').click();

    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    const sendModalBtn = dialog.getByRole('button', { name: /(Enviar pelo WhatsApp|Send through WhatsApp)/i });
    if (await sendModalBtn.isVisible().catch(() => false)) {
      await sendModalBtn.click();
    }

    const sendModal = page.getByRole('dialog');
    await sendModal.waitFor();
    // Modal must reflect the 0-audio-track state, block invalid sound-sticker submission, and send nothing automatically
    await sendModal.getByText(/(0\s*(faixa|track)|áudio|audio)/i).first().waitFor({ timeout: 5000 });
    const audioRequiredCount = await sendModal
      .getByText(/(Adicione ao menos uma faixa de áudio|Add at least one.*audio track|áudio.*obrigatório|audio.*required)/i)
      .count();
    if (audioRequiredCount > 0) {
      const submitBtn = sendModal.getByRole('button', { name: /(Enviar figurinha|Send.*sticker)/i }).first();
      if ((await submitBtn.count()) > 0) {
        assert.equal(await submitBtn.isDisabled(), true, 'Send button must stay disabled when audio is required');
      }
    }
    assert.equal(gw.controller.sentStickers.length, 0);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T2-F9-04: SendToWhatsAppModal detects 404 HTML GW-4044 on local gateway URL and exposes /whatsapp setup link', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f9-04-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Html404 F904',
    email: 'html404-t2f904@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const fakePort = await allocateFreePort();
  const html404Server = http.createServer((_req, res) => {
    res.writeHead(404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    res.end('<!doctype html><html><body>Not found</body></html>');
  });
  await new Promise<void>((resolveListen) => html404Server.listen(fakePort, '127.0.0.1', () => resolveListen()));

  await apiFetch(web.baseUrl, '/api/user/gateway/rotate', { method: 'POST', cookie: user.cookie, body: {} });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${fakePort}` },
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'html404-t2f904@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.wa-send-header-btn').click();

    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    const sendModalBtn = dialog.getByRole('button', { name: /(Enviar pelo WhatsApp|Send through WhatsApp)/i });
    if (await sendModalBtn.isVisible().catch(() => false)) {
      await sendModalBtn.click();
    }
    const activeDialog = page.getByRole('dialog');
    await activeDialog.getByRole('link', { name: /(Configurar WhatsApp|Configurar Gateway|WhatsApp settings)/i }).first().waitFor();
    await activeDialog.getByRole('button', { name: /(exportação local|\.wastickers|local export)/i }).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    html404Server.closeAllConnections?.();
    await new Promise<void>((r) => html404Server.close(() => r()));
  }
});

test('T2-F9-05: Switching from User A to User B isolates projects and gateway credentials in browser Vault', async (t) => {
  const work = await createE2EWorkDir('sw-t2-f9-05-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.route('**/api/**', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body>Static host</body></html>',
      }),
    );

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'User A F905',
      email: 'usera-t2f905@example.com',
      password: 'password123',
    });
    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.waitForURL(/\/studio\/.+/, { timeout: 10_000 });
    await page.locator('.export-button:not([disabled])').waitFor({ timeout: 10_000 });

    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill('http://127.0.0.1:3055');
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();

    await page.getByRole('button', { name: /(Sair|Sign out)/i }).first().click();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'User B F905',
      email: 'userb-t2f905@example.com',
      password: 'password123',
    });

    await page.goto(`${web.baseUrl}/projects`, { waitUntil: 'networkidle' });
    await page.getByText(/(Nenhum projeto|No projects)/i).first().waitFor({ timeout: 8000 });

    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    assert.notEqual(await urlInput.inputValue(), 'http://127.0.0.1:3055');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

// ============================================================================
// F10 Boundaries: Production Headers, Routing & Keepalive (T2-F10-01 .. T2-F10-05)
// ============================================================================

test('T2-F10-01: Distribution server blocks /assets/../../package.json and /sounds/../../server/api.mjs traversal with 404', async () => {
  const work = await createE2EWorkDir('sw-t2-f10-01-');
  const web = await startWebAppServer(work.dir);

  const traversalPaths = [
    '/assets/../../package.json',
    '/sounds/../../server/api.mjs',
    '/assets/%2e%2e/%2e%2e/package.json',
    '/sounds/%2e%2e/%2e%2e/server/api.mjs',
  ];

  for (const path of traversalPaths) {
    const res = await rawHttpRequest(web.baseUrl, 'GET', path);
    assert.equal(res.status, 404, `Expected 404 for traversal path ${path}, got ${res.status}`);
    assert.equal(res.text.includes('"name"'), false);
    assert.equal(res.text.includes('handleApiRequest'), false);
  }
});

test('T2-F10-02: Distribution server rejects POST /, PUT /whatsapp, DELETE /studio with 405 Allow: GET, HEAD', async () => {
  const work = await createE2EWorkDir('sw-t2-f10-02-');
  const web = await startWebAppServer(work.dir);

  for (const [method, path] of [
    ['POST', '/'],
    ['PUT', '/whatsapp'],
    ['DELETE', '/studio'],
  ] as const) {
    const res = await fetch(`${web.baseUrl}${path}`, { method });
    assert.equal(res.status, 405, `Expected 405 for ${method} ${path}`);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  }
});

test('T2-F10-03: Distribution server returns 404 (not SPA index.html) for missing /assets/* and /sounds/*', async () => {
  const work = await createE2EWorkDir('sw-t2-f10-03-');
  const web = await startWebAppServer(work.dir);

  for (const path of ['/assets/nonexistent.js', '/sounds/nonexistent.wav']) {
    const res = await fetch(`${web.baseUrl}${path}`);
    assert.equal(res.status, 404, `Expected 404 for ${path}`);
  }
});

test('T2-F10-04: public/_headers CSP permits loopback HTTP gateways while enforcing object-src and frame-ancestors none', async () => {
  const headersText = await readFile(resolve(REPO_ROOT, 'public', '_headers'), 'utf8');
  const cspLine = headersText
    .split(/\r?\n/)
    .find((line) => line.trim().startsWith('Content-Security-Policy:'));
  assert.ok(cspLine, 'Missing Content-Security-Policy in public/_headers');

  const connectSrcMatch = /connect-src\s+([^;]+)/.exec(cspLine);
  assert.ok(connectSrcMatch, 'Missing connect-src directive');
  const connectSrc = connectSrcMatch[1]!.trim();
  assert.ok(connectSrc.includes("'self'"));
  assert.ok(connectSrc.includes('https:'));
  assert.ok(connectSrc.includes('http://127.0.0.1:*'));
  assert.ok(connectSrc.includes('http://localhost:*'));
  assert.equal(/\shttp:(?:\s|$)/.test(connectSrc), false, 'connect-src must not permit wildcard http:');
  assert.equal(/192\.168\.|10\.0\.|172\.16\.|0\.0\.0\.0/.test(connectSrc), false);
  assert.match(cspLine, /object-src 'none'/);
  assert.match(cspLine, /frame-ancestors 'none'/);
});

test('T2-F10-05: runGatewayKeepalive skips loopback and metadata SSRF targets when allowLocalHttp is false', async () => {
  const apiModPath = resolve(REPO_ROOT, 'server', 'api.mjs');
  const { runGatewayKeepalive } = (await import(pathToFileURL(apiModPath).href)) as {
    runGatewayKeepalive: (opts?: Record<string, unknown>) => Promise<{
      ok: boolean;
      skipped: boolean;
      reason?: string;
    }>;
  };

  const trap = await startSsrfTrapServer();
  try {
    const resLoopback = await runGatewayKeepalive({
      env: { WHATSAPP_GATEWAY_URL: trap.url },
      allowLocalHttp: false,
    });
    assert.equal(resLoopback.ok, true);
    assert.equal(resLoopback.skipped, true);
    assert.equal(resLoopback.reason, 'invalid_gateway_url');
    assert.equal(trap.hits(), 0);

    const resMetadata = await runGatewayKeepalive({
      env: { WHATSAPP_GATEWAY_URL: 'https://169.254.169.254' },
      allowLocalHttp: false,
    });
    assert.equal(resMetadata.ok, true);
    assert.equal(resMetadata.skipped, true);
    assert.equal(resMetadata.reason, 'invalid_gateway_url');
  } finally {
    await trap.stop();
  }
});
