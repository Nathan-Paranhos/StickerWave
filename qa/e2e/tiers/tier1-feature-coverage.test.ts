import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  CLOUD_MEDIA_FORMATS,
  GATEWAY_ERROR_CODES,
  LOCAL_GATEWAY_CONNECTION_STATUSES,
  STICKER_JOB_STATUSES,
  STICKER_LIMITS_PROFILE,
  TERMINAL_JOB_STATUSES,
  WHATSAPP_CONNECTION_STATUSES,
  type CloudGatewayPublicConfigResponse,
  type GatewayCapabilitiesResponse,
  type LocalGatewayHealthResponse,
  type LocalGatewayPairingCodeResponse,
  type LocalGatewayReadyResponse,
  type LocalGatewayStatusSnapshot,
  type PhoneValidationResult,
  type StickerSendJobSummary,
  type UserGatewayConfigResponse,
  type UserGatewayRotateResponse,
} from '@stickerwave/contracts';
import {
  apiFetch,
  loginUserViaBrowser,
  registerUserApi,
  registerUserViaBrowser,
} from '../helpers/auth.ts';
import {
  assertNoHorizontalOverflow,
  createTrackedContext,
  discoverChromiumPath,
  launchE2EBrowser,
  runAxeAudit,
} from '../helpers/browser.ts';
import {
  assertMagicBytes,
  generateMediaFixtures,
  inspectZipEntries,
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
  createNetlifyWebApiHarness,
  startCloudMediaEngine,
  startLocalGatewayProcess,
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
  parseDotEnvText: (content: string) => Record<string, string>;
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
    emitQr(qr = `2@E2E_T1_QR_${Date.now()}`) {
      controller.events?.onQr?.(qr);
    },
    emitReady(phoneDigits = '5511988887777', pushName = 'StickerWave T1 User') {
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
      const code = 'ABCD-1234';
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
        stickerMessageId: `wwebjs-t1-msg-${msgSeq}`,
        fallbackUsed: hasAudio,
        fallbackMode: hasAudio ? 'sticker-plus-audio-or-mp4' : 'none',
        fallbackMessageId: hasAudio ? `wwebjs-t1-fallback-${msgSeq}` : null,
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
    configPath?: string;
    envFilePath?: string;
    autoConnect?: boolean;
  },
) {
  const mod = await importLocalGatewayModule();
  const port = opts.port ?? (await allocateFreePort('127.0.0.1'));
  const sessionDir = join(workDir, `session-${opts.sessionId}`);
  const dataDir = join(workDir, `data-${opts.sessionId}`);
  const cfg = mod.loadLocalGatewayConfig({
    argv: ['--host', '127.0.0.1', '--port', String(port)],
    configPath: opts.configPath,
    envFilePath: opts.envFilePath,
    overrides: {
      host: '127.0.0.1',
      port,
      sessionId: opts.sessionId,
      gatewayToken: opts.gatewayToken,
      dataDir,
      sessionDir,
      ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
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
    sessionId: String(cfg.sessionId ?? opts.sessionId),
    gatewayToken: String(cfg.gatewayToken ?? opts.gatewayToken),
    controller,
    stop: () => runtime.stop(),
  };
}

function openSseCollector(
  url: string,
  headers: Record<string, string>,
): {
  events: Array<{ event: string; data: Record<string, unknown> }>;
  waitForEvent: (
    predicate: (evt: { event: string; data: Record<string, unknown> }) => boolean,
    timeoutMs?: number,
  ) => Promise<{ event: string; data: Record<string, unknown> }>;
  close: () => void;
} {
  const abort = new AbortController();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const waiters: Array<() => void> = [];

  void (async () => {
    try {
      const res = await fetch(url, { headers, signal: abort.signal });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let dataLines: string[] = [];

      while (!abort.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (line === '') {
            if (dataLines.length > 0) {
              try {
                const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
                events.push({ event: eventName, data: parsed });
                for (const wake of waiters.splice(0)) wake();
              } catch {
                // ignore malformed SSE JSON payload
              }
              dataLines = [];
            }
            eventName = 'message';
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
          nl = buffer.indexOf('\n');
        }
      }
    } catch {
      // aborted or closed
    }
  })();

  return {
    events,
    async waitForEvent(predicate, timeoutMs = 8000) {
      const existing = events.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = events.find(predicate);
        if (match) return match;
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 80);
          waiters.push(() => {
            clearTimeout(timer);
            resolveWait();
          });
        });
      }
      throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(events)}`);
    },
    close() {
      abort.abort();
    },
  };
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}`);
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
  await page.goto(`${webBaseUrl}/whatsapp`, { waitUntil: 'networkidle' });
  const m3 = await probeRedesignedWhatsappUi(page);
  return requireMilestoneReady(t, m3.ready, 'M3', m3.reason || 'Redesigned /whatsapp UI not ready');
}

async function runNodeCommand(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    windowsHide: true,
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

after(async () => {
  await cleanupAll();
});

// ============================================================================
// F1: Shared Gateway & Local Capability Contracts (T1-F1-01 .. T1-F1-05)
// ============================================================================

test('T1-F1-01: @stickerwave/contracts compiles cleanly and exports runtime contracts in Node ESM', async () => {
  const tscBin = resolve(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  await runNodeCommand([tscBin, '-p', resolve(REPO_ROOT, 'packages', 'contracts', 'tsconfig.json'), '--noEmit']);
  await runNodeCommand([tscBin, '--noEmit']);

  const distEntry = resolve(REPO_ROOT, 'packages', 'contracts', 'dist', 'index.js');
  assert.equal(existsSync(distEntry), true, 'Expected packages/contracts/dist/index.js to exist');
  const imported = (await import(pathToFileURL(distEntry).href)) as Record<string, unknown>;

  assert.ok(Array.isArray(imported.WHATSAPP_CONNECTION_STATUSES));
  assert.ok(Array.isArray(imported.STICKER_JOB_STATUSES));
  assert.ok(Array.isArray(imported.CLOUD_MEDIA_FORMATS));
  assert.equal(typeof imported.GATEWAY_ERROR_CODES, 'object');
  assert.equal(typeof imported.STICKER_LIMITS_PROFILE, 'object');
});

test('T1-F1-02: CLOUD_MEDIA_FORMATS and STICKER_LIMITS_PROFILE match WhatsApp official & sound limits', () => {
  assert.deepEqual([...CLOUD_MEDIA_FORMATS], ['webp', 'opus', 'mp4', 'wastickers']);
  assert.equal(STICKER_LIMITS_PROFILE.official.canvasSizePx, 512);
  assert.equal(STICKER_LIMITS_PROFILE.official.staticMaxBytes, 102_400);
  assert.equal(STICKER_LIMITS_PROFILE.official.animatedMaxBytes, 512_000);
  assert.equal(STICKER_LIMITS_PROFILE.official.trayIconSizePx, 96);
  assert.equal(STICKER_LIMITS_PROFILE.official.trayIconMaxBytes, 51_200);
  assert.equal(STICKER_LIMITS_PROFILE.experimentalSoundSticker.audioSampleRateHz, 48_000);
});

test('T1-F1-03: GATEWAY_ERROR_CODES defines required canonical GW-* codes', () => {
  assert.equal(GATEWAY_ERROR_CODES.UNAUTHORIZED_ADMIN, 'GW-4010');
  assert.equal(GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY, 'GW-4010');
  assert.equal(GATEWAY_ERROR_CODES.INVALID_SESSION, 'GW-4011');
  assert.equal(GATEWAY_ERROR_CODES.FORBIDDEN_ORIGIN, 'GW-4030');
  assert.equal(GATEWAY_ERROR_CODES.INVALID_PHONE, 'GW-4001');
  assert.equal(GATEWAY_ERROR_CODES.INVALID_MEDIA, 'GW-4002');
  assert.equal(GATEWAY_ERROR_CODES.INVALID_COMPOSITION, 'GW-4003');
  assert.equal(GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE, 'GW-4130');
  assert.equal(GATEWAY_ERROR_CODES.RATE_LIMITED, 'GW-4290');
  assert.equal(GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED, 'GW-5030');
});

test('T1-F1-04: WHATSAPP_CONNECTION_STATUSES, LOCAL_GATEWAY_CONNECTION_STATUSES and TERMINAL_JOB_STATUSES are consistent', () => {
  for (const status of [
    'DISCONNECTED',
    'CONNECTING',
    'WAITING_QR',
    'CONNECTED',
    'RECONNECTING',
    'LOGGED_OUT',
    'ERROR',
  ] as const) {
    assert.ok(WHATSAPP_CONNECTION_STATUSES.includes(status), `Missing status ${status}`);
  }
  assert.ok(LOCAL_GATEWAY_CONNECTION_STATUSES.includes('WAITING_PAIRING_CODE'));
  for (const jobStatus of ['SENT', 'DELIVERED', 'FAILED', 'CANCELLED', 'UNKNOWN'] as const) {
    assert.ok(STICKER_JOB_STATUSES.includes(jobStatus));
    assert.equal(TERMINAL_JOB_STATUSES.has(jobStatus), true);
  }
  assert.equal(TERMINAL_JOB_STATUSES.has('QUEUED'), false);
});

test('T1-F1-05: Cloud Media Engine and Local Gateway /api/v1/capabilities conform to contract schema', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f1-05-');
  const cloud = await startCloudMediaEngine(work.dir);

  const cloudCaps = await apiFetch<GatewayCapabilitiesResponse>(cloud.baseUrl, '/api/v1/capabilities');
  assert.equal(cloudCaps.status, 200);
  assert.deepEqual(cloudCaps.json?.limits, STICKER_LIMITS_PROFILE);
  assert.equal(cloudCaps.json?.cloudMediaEnabled, true);
  assert.equal(typeof cloudCaps.json?.maxParallelJobs, 'number');

  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f105_caps',
    gatewayToken: 'swgw_t1_f105_token_1234567890',
  });
  try {
    const localCaps = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(localCaps.status, 200);
    assert.deepEqual(localCaps.json?.limits, STICKER_LIMITS_PROFILE);
    assert.equal(localCaps.json?.engine, 'whatsapp-web.js');
    assert.equal(localCaps.json?.pairingCodeSupported, true);
    assert.equal(localCaps.json?.qrSupported, true);
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F2: Local whatsapp-web.js Gateway Runtime & Config Init (T1-F2-01 .. T1-F2-05)
// ============================================================================

test('T1-F2-01: Local gateway boots via --config JSON bundle and serves secret-free /health', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f2-01-');
  const port = await allocateFreePort();
  const gatewayToken = 'swgw_t1_f201_secret_token_12345678';
  const sessionId = 'sw_t1_f201_user';
  const configPath = join(work.dir, 'gateway.config.json');
  await writeFile(
    configPath,
    JSON.stringify(
      {
        version: 1,
        userId: 'user-t1-f201',
        sessionId,
        gatewayToken,
        host: '127.0.0.1',
        port,
        gatewayUrl: `http://127.0.0.1:${port}`,
        allowedOrigins: ['https://stickerwave.netlify.app', 'http://127.0.0.1:4173'],
        dataDir: join(work.dir, 'data'),
        sessionDir: join(work.dir, 'session'),
      },
      null,
      2,
    ),
    'utf8',
  );

  const proc = await startLocalGatewayProcess(work.dir, { configPath, port });
  try {
    const health = await apiFetch<LocalGatewayHealthResponse>(proc.baseUrl, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json?.ok, true);
    assert.equal(health.json?.service, '@stickerwave/local-gateway');
    assert.ok(typeof health.json?.version === 'string' && health.json.version.length > 0);
    assert.equal(health.text.includes(gatewayToken), false, 'Health response must never leak gatewayToken');
  } finally {
    await proc.stop();
  }
});

test('T1-F2-02: Local gateway loads .env config and authenticates Bearer status check', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f2-02-');
  const mod = await importLocalGatewayModule();
  const port = await allocateFreePort();
  const sessionId = 'sw_t1_f202_env';
  const gatewayToken = 'swgw_t1_f202_env_token_1234567890';
  const envFilePath = join(work.dir, 'local-gateway.env');
  const envContent = [
    `HOST=127.0.0.1`,
    `PORT=${port}`,
    `SESSION_ID=${sessionId}`,
    `GATEWAY_TOKEN=${gatewayToken}`,
    `ALLOWED_ORIGINS=https://stickerwave.netlify.app,http://127.0.0.1:4173`,
    `DATA_DIR=${join(work.dir, 'data').replace(/\\/g, '/')}`,
    `SESSION_DIR=${join(work.dir, 'session').replace(/\\/g, '/')}`,
  ].join('\n');
  await writeFile(envFilePath, envContent, 'utf8');

  const loadedCfg = mod.loadLocalGatewayConfig({ envFilePath });
  assert.equal(loadedCfg.sessionId, sessionId);
  assert.equal(loadedCfg.gatewayToken, gatewayToken);

  const parsedEnv = mod.parseDotEnvText(envContent);
  const proc = await startLocalGatewayProcess(work.dir, { env: parsedEnv, port });
  try {
    const statusRes = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      proc.baseUrl,
      '/api/v1/gateway/status',
      { headers: { Authorization: `Bearer ${gatewayToken}` } },
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json?.ok, true);
    assert.equal(statusRes.json?.snapshot.status, 'DISCONNECTED');
    assert.equal(statusRes.json?.snapshot.sessionId, sessionId);
  } finally {
    await proc.stop();
  }
});

test('T1-F2-03: Local gateway accepts X-Gateway-Token and matching X-Session-Id headers', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f2-03-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f203_sess',
    gatewayToken: 'swgw_t1_f203_token_1234567890',
  });
  try {
    const res = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      gw.baseUrl,
      '/api/v1/gateway/status',
      {
        headers: {
          'X-Gateway-Token': gw.gatewayToken,
          'X-Session-Id': gw.sessionId,
        },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.json?.ok, true);
    assert.ok(LOCAL_GATEWAY_CONNECTION_STATUSES.includes(res.json!.snapshot.status));
  } finally {
    await gw.stop();
  }
});

test('T1-F2-04: Local gateway OPTIONS preflight returns strict CORS and Chrome PNA headers', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f2-04-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f204_cors',
    gatewayToken: 'swgw_t1_f204_token_1234567890',
    allowedOrigins: ['https://stickerwave.netlify.app', 'http://127.0.0.1:4173'],
  });
  try {
    const preflight = await fetch(`${gw.baseUrl}/api/v1/gateway/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://stickerwave.netlify.app',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization, x-session-id',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.ok(preflight.status === 204 || preflight.status === 200);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://stickerwave.netlify.app');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
    const allowHeaders = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    assert.ok(allowHeaders.includes('authorization'));
    assert.ok(allowHeaders.includes('x-gateway-token'));
    assert.ok(allowHeaders.includes('x-session-id'));
    const allowMethods = preflight.headers.get('access-control-allow-methods') ?? '';
    for (const m of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
      assert.ok(allowMethods.includes(m), `Missing method ${m} in Allow-Methods`);
    }
  } finally {
    await gw.stop();
  }
});

test('T1-F2-05: Local gateway /ready and /api/v1/capabilities include nosniff and no-store headers', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f2-05-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f205_ready',
    gatewayToken: 'swgw_t1_f205_token_1234567890',
  });
  try {
    const readyRes = await apiFetch<LocalGatewayReadyResponse>(gw.baseUrl, '/ready');
    assert.ok(readyRes.status === 200 || readyRes.status === 503);
    assert.equal(typeof readyRes.json?.ready, 'boolean');
    assert.equal(readyRes.json?.engine, 'whatsapp-web.js');
    assert.equal(readyRes.json?.whatsappConnected, false);
    assert.equal(typeof readyRes.json?.status, 'string');
    assert.equal(readyRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(readyRes.headers.get('cache-control'), 'no-store');

    const capsRes = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(capsRes.status, 200);
    assert.equal(capsRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(capsRes.headers.get('cache-control'), 'no-store');
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F3: Local Gateway Pairing & Sticker Sending (T1-F3-01 .. T1-F3-05)
// ============================================================================

test('T1-F3-01: Local gateway SSE stream and /qr endpoint emit PNG QR code after connect', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f3-01-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f301_qr',
    gatewayToken: 'swgw_t1_f301_token_1234567890',
  });
  const sse = openSseCollector(`${gw.baseUrl}/api/v1/gateway/events`, {
    Authorization: `Bearer ${gw.gatewayToken}`,
  });

  try {
    const initSnap = await sse.waitForEvent((e) => e.event === 'snapshot');
    assert.ok(initSnap.data.snapshot);

    const connRes = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      gw.baseUrl,
      '/api/v1/gateway/connect',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: {},
      },
    );
    assert.equal(connRes.status, 200);
    assert.equal(connRes.json?.ok, true);

    gw.controller.emitQr('2@T1_F301_QR_PAYLOAD');
    const qrEvent = await sse.waitForEvent((e) => e.event === 'qr');
    assert.match(String(qrEvent.data.qrCodeDataUrl), /^data:image\/png;base64,/);

    const qrRes = await apiFetch<{
      ok: boolean;
      qrCodeDataUrl: string | null;
      qrGeneration: number;
      qrExpiresAt: string | null;
      status: string;
    }>(gw.baseUrl, '/api/v1/gateway/qr', {
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
    });
    assert.equal(qrRes.status, 200);
    assert.equal(qrRes.json?.ok, true);
    assert.match(qrRes.json?.qrCodeDataUrl ?? '', /^data:image\/png;base64,/);
    assert.ok((qrRes.json?.qrGeneration ?? 0) >= 1);
    assert.ok(!Number.isNaN(Date.parse(qrRes.json?.qrExpiresAt ?? '')));
    assert.equal(qrRes.json?.status, 'WAITING_QR');
  } finally {
    sse.close();
    await gw.stop();
  }
});

test('T1-F3-02: POST /api/v1/gateway/pairing-code issues code, emits SSE pairing_code, and masks phone', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f3-02-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f302_pair',
    gatewayToken: 'swgw_t1_f302_token_1234567890',
  });
  const sse = openSseCollector(`${gw.baseUrl}/api/v1/gateway/events`, {
    Authorization: `Bearer ${gw.gatewayToken}`,
  });

  try {
    await sse.waitForEvent((e) => e.event === 'snapshot');
    const pairPromise = apiFetch<LocalGatewayPairingCodeResponse>(
      gw.baseUrl,
      '/api/v1/gateway/pairing-code',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: { phoneNumber: '+5511988887777' },
      },
    );
    await waitUntil(() => gw.controller.events !== null, 5000, 'pairing-code adapter initialized');
    gw.controller.emitQr('2@T1_F302_READY_FOR_PAIR');
    const pairRes = await pairPromise;
    assert.equal(pairRes.status, 200);
    assert.equal(pairRes.json?.ok, true);
    assert.ok(typeof pairRes.json?.pairingCode === 'string' && pairRes.json.pairingCode.length > 0);
    assert.equal(pairRes.json?.phoneMasked, '+5511*****7777');
    assert.equal(pairRes.text.includes('988887777'), false, 'Response must not expose unmasked phone');

    const evt = await sse.waitForEvent((e) => e.event === 'pairing_code');
    assert.equal(evt.data.pairingCode, pairRes.json?.pairingCode);
    assert.equal(JSON.stringify(evt).includes('988887777'), false);
  } finally {
    sse.close();
    await gw.stop();
  }
});

test('T1-F3-03: POST /api/v1/gateway/reconnect and /disconnect manage session lifecycle cleanly', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f3-03-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f303_life',
    gatewayToken: 'swgw_t1_f303_token_1234567890',
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511977776666', 'Lifecycle User');
    const recRes = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      gw.baseUrl,
      '/api/v1/gateway/reconnect',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: {},
      },
    );
    assert.equal(recRes.status, 200);
    assert.equal(recRes.json?.ok, true);
    assert.ok(['CONNECTING', 'CONNECTED'].includes(recRes.json!.snapshot.status));

    gw.controller.emitReady('5511977776666', 'Lifecycle User');
    const discRes = await apiFetch<{ ok: boolean; snapshot: LocalGatewayStatusSnapshot }>(
      gw.baseUrl,
      '/api/v1/gateway/disconnect',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: { clearSession: false },
      },
    );
    assert.equal(discRes.status, 200);
    assert.equal(discRes.json?.ok, true);
    assert.equal(discRes.json?.snapshot.status, 'DISCONNECTED');
    assert.equal(discRes.json?.snapshot.whatsappConnected, false);
  } finally {
    await gw.stop();
  }
});

test('T1-F3-04: POST /api/v1/phones/validate normalizes Brazilian phone to E.164 and masked form', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f3-04-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f304_phone',
    gatewayToken: 'swgw_t1_f304_token_1234567890',
  });

  try {
    const res = await apiFetch<{ ok: boolean } & PhoneValidationResult>(
      gw.baseUrl,
      '/api/v1/phones/validate',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: { phoneNumber: '11 99999-8888', defaultCountry: 'BR' },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.valid, true);
    assert.equal(res.json?.e164, '+5511999998888');
    assert.equal(res.json?.masked, '+5511*****8888');
  } finally {
    await gw.stop();
  }
});

test('T1-F3-05: POST /api/v1/stickers/send delivers WebP sticker and updates /jobs and /metrics', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f3-05-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  // Build valid 512x512 WebP via Cloud Media Engine
  const pngBytes = await readFile(fixtures.staticPng);
  const webpForm = new FormData();
  webpForm.set('format', 'webp');
  webpForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
  const webpRes = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, { method: 'POST', body: webpForm });
  assert.equal(webpRes.status, 200);
  const webpBuf = Buffer.from(await webpRes.arrayBuffer());
  assertMagicBytes(webpBuf, 'webp');

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f305_send',
    gatewayToken: 'swgw_t1_f305_token_1234567890',
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511911112222', 'Sender');
    const sendForm = new FormData();
    sendForm.set('recipientPhone', '+5511988887777');
    sendForm.set('visual', new Blob([webpBuf], { type: 'image/webp' }), 'sticker.webp');
    sendForm.set('title', 'Test');
    sendForm.set('author', 'User');

    const sendRes = await apiFetch<{ ok: boolean; job: StickerSendJobSummary }>(
      gw.baseUrl,
      '/api/v1/stickers/send',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: sendForm,
      },
    );
    assert.ok(sendRes.status === 200 || sendRes.status === 202);
    assert.equal(sendRes.json?.ok, true);
    const jobId = sendRes.json!.job.id;
    assert.ok(jobId);

    await waitUntil(async () => {
      const jobsRes = await apiFetch<{ jobs: StickerSendJobSummary[] }>(gw.baseUrl, '/api/v1/gateway/jobs', {
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      });
      return Boolean(jobsRes.json?.jobs.some((j) => j.id === jobId && j.status === 'SENT'));
    }, 8000, 'sticker job SENT');

    const jobsRes = await apiFetch<{ ok: boolean; jobs: StickerSendJobSummary[] }>(
      gw.baseUrl,
      '/api/v1/gateway/jobs',
      { headers: { Authorization: `Bearer ${gw.gatewayToken}` } },
    );
    const found = jobsRes.json?.jobs.find((j) => j.id === jobId);
    assert.equal(found?.recipientMasked, '+5511*****7777');

    const metricsRes = await apiFetch<{ ok: boolean; totalJobs: number; sentJobs: number }>(
      gw.baseUrl,
      '/api/v1/gateway/metrics',
      { headers: { Authorization: `Bearer ${gw.gatewayToken}` } },
    );
    assert.equal(metricsRes.status, 200);
    assert.ok((metricsRes.json?.totalJobs ?? 0) >= 1);
    assert.ok((metricsRes.json?.sentJobs ?? 0) >= 1);
  } finally {
    await gw.stop();
  }
});

// ============================================================================
// F4: Technical Feasibility & Limitations Docs + Flags (T1-F4-01 .. T1-F4-05)
// ============================================================================

test('T1-F4-01: Local gateway capabilities report whatsapp-web.js mode and Chromium requirement', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f4-01-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f401_caps',
    gatewayToken: 'swgw_t1_f401_token_1234567890',
  });
  try {
    const res = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(res.status, 200);
    assert.equal(res.json?.engine, 'whatsapp-web.js');
    assert.equal(res.json?.cloudMediaEnabled, false);
    assert.equal(res.json?.whatsappBotEnabled, true);
    assert.equal(res.json?.pairingCodeSupported, true);
    assert.equal(res.json?.qrSupported, true);
    assert.equal(res.json?.chromiumRequired, true);
  } finally {
    await gw.stop();
  }
});

test('T1-F4-02: Local gateway capabilities honestly declare lack of embedded audio sticker protobuf', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f4-02-');
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f402_audio_caps',
    gatewayToken: 'swgw_t1_f402_token_1234567890',
  });
  try {
    const res = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(res.status, 200);
    assert.equal(res.json?.protocolField26Supported, false);
    assert.equal(res.json?.soundStickerEmbeddedSupported, false);
    assert.equal(res.json?.soundStickerFallbackMode, 'sticker-plus-audio-or-mp4');
    assert.ok(Array.isArray(res.json?.limitations) && res.json!.limitations!.length >= 1);
  } finally {
    await gw.stop();
  }
});

test('T1-F4-03: Sending visual + audio via local gateway applies documented audio fallback honestly', async (t) => {
  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const work = await createE2EWorkDir('sw-t1-f4-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t1_f403_fallback',
    gatewayToken: 'swgw_t1_f403_token_1234567890',
    autoConnect: true,
  });

  try {
    gw.controller.emitReady('5511911112222', 'Fallback Tester');
    const [pngBytes, wavBytes] = await Promise.all([
      readFile(fixtures.staticPng),
      readFile(fixtures.toneWav),
    ]);
    const form = new FormData();
    form.set('recipientPhone', '+5511988887777');
    form.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    form.set('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'tone.wav');

    const sendRes = await apiFetch<{ ok: boolean; job: StickerSendJobSummary }>(
      gw.baseUrl,
      '/api/v1/stickers/send',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: form,
      },
    );
    assert.ok(sendRes.status === 200 || sendRes.status === 202);
    assert.equal(sendRes.json?.job.soundStickersEnabled, false);
    assert.match(sendRes.json?.job.stageLabel ?? '', /fallback|áudio/i);

    await waitUntil(async () => {
      const jobsRes = await apiFetch<{ jobs: StickerSendJobSummary[] }>(gw.baseUrl, '/api/v1/gateway/jobs', {
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      });
      return Boolean(jobsRes.json?.jobs.some((j) => j.id === sendRes.json!.job.id && j.status === 'SENT'));
    }, 8000, 'fallback job SENT');

    const jobsRes = await apiFetch<{ jobs: StickerSendJobSummary[] }>(gw.baseUrl, '/api/v1/gateway/jobs', {
      headers: { Authorization: `Bearer ${gw.gatewayToken}` },
    });
    const sentJob = jobsRes.json?.jobs.find((j) => j.id === sendRes.json!.job.id);
    assert.equal(sentJob?.soundStickersEnabled, false);
    assert.match(sentJob?.stageLabel ?? '', /fallback/i);
    assert.equal(gw.controller.sentStickers.length, 1);
    assert.ok((gw.controller.sentStickers[0]?.audioBuffer?.byteLength ?? 0) > 0);
  } finally {
    await gw.stop();
  }
});

test('T1-F4-04: Technical architecture & local-gateway README document Chromium, audio limit, PNA/CORS, and LocalAuth', async () => {
  const archPath = resolve(REPO_ROOT, 'docs', 'architecture', 'local-whatsapp-web-gateway.md');
  const readmePath = resolve(REPO_ROOT, 'apps', 'local-gateway', 'README.md');
  assert.equal(existsSync(archPath), true, `Missing ${archPath}`);
  assert.equal(existsSync(readmePath), true, `Missing ${readmePath}`);

  const [archDoc, readmeDoc] = await Promise.all([
    readFile(archPath, 'utf8'),
    readFile(readmePath, 'utf8'),
  ]);
  const combined = `${archDoc}\n${readmeDoc}`;

  assert.match(combined, /Chromium|Puppeteer/i);
  assert.match(combined, /#134|#26|audioStickerMessage|áudio embutido/i);
  assert.match(combined, /Access-Control-Allow-Private-Network|Private Network Access|PNA/i);
  assert.match(combined, /LocalAuth/i);
  assert.match(archDoc, /clientId/i);
});

test('T1-F4-05: Cloud Media Engine capabilities cleanly contrast with local gateway capabilities', async () => {
  const work = await createE2EWorkDir('sw-t1-f4-05-');
  const cloud = await startCloudMediaEngine(work.dir);
  const res = await apiFetch<GatewayCapabilitiesResponse>(cloud.baseUrl, '/api/v1/capabilities');
  assert.equal(res.status, 200);
  assert.equal(res.json?.cloudMediaEnabled, true);
  assert.equal(res.json?.whatsappBotEnabled, false);
  assert.deepEqual(res.json?.cloudFormats, ['webp', 'opus', 'mp4', 'wastickers']);
});

// ============================================================================
// F5: Per-User Gateway Credential & Config Backend API (T1-F5-01 .. T1-F5-05)
// ============================================================================

test('T1-F5-01: GET /api/user/gateway returns unconfigured state for newly registered user', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f5-01-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F501',
    email: 'alice-f501@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  const res = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userA.cookie,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json?.gateway.configured, false);
  assert.equal(res.json?.gateway.userId, userA.user.id);
  assert.equal(res.json?.gateway.gatewayToken, null);
  assert.equal(res.json?.gateway.tokenPreview, null);
  assert.equal(res.json?.gateway.hasToken, false);
  assert.equal(res.json?.gateway.updatedAt, null);
});

test('T1-F5-02: POST /api/user/gateway/rotate generates user-scoped token, configBundle, and envText', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f5-02-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F502',
    email: 'alice-f502@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  const res = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userA.cookie,
    body: {},
  });
  assert.equal(res.status, 200);
  const gw = res.json!.gateway;
  const bundle = res.json!.configBundle;
  assert.equal(gw.configured, true);
  assert.equal(gw.userId, userA.user.id);
  assert.equal(gw.hasToken, true);
  assert.match(gw.gatewayToken ?? '', /^swgw_[A-Za-z0-9_-]{20,}$/);
  assert.match(gw.sessionId, /^[a-zA-Z0-9_-]{4,64}$/);
  assert.equal(bundle.version, 1);
  assert.equal(bundle.userId, userA.user.id);
  assert.equal(bundle.sessionId, gw.sessionId);
  assert.equal(bundle.gatewayToken, gw.gatewayToken);
  assert.equal(bundle.host, '127.0.0.1');
  assert.equal(typeof bundle.port, 'number');
  assert.ok(Array.isArray(bundle.allowedOrigins));
  assert.match(res.json!.envText, /GATEWAY_TOKEN=swgw_/);
  assert.match(res.json!.envText, /SESSION_ID=/);
});

test('T1-F5-03: PUT /api/user/gateway saves 127.0.0.1 URL even under X-Forwarded-Proto: https without outbound fetch', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f5-03-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F503',
    email: 'alice-f503@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  const freePort = await allocateFreePort();
  const targetUrl = `http://127.0.0.1:${freePort}`;

  const putHttp = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userA.cookie,
    body: { gatewayUrl: targetUrl, sessionId: 'alice_laptop_01' },
  });
  assert.equal(putHttp.status, 200);
  assert.equal(putHttp.json?.gateway.gatewayUrl, targetUrl);
  assert.equal(putHttp.json?.gateway.sessionId, 'alice_laptop_01');
  assert.ok(putHttp.json?.recommendedConfig);

  const putHttpsProxy = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userA.cookie,
    headers: { 'X-Forwarded-Proto': 'https' },
    body: { gatewayUrl: targetUrl, sessionId: 'alice_laptop_01' },
  });
  assert.equal(putHttpsProxy.status, 200);
  assert.equal(putHttpsProxy.json?.gateway.gatewayUrl, targetUrl);
});

test('T1-F5-04: Two users remain strictly isolated across GET and rotate on /api/user/gateway', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f5-04-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F504',
    email: 'alice-f504@example.com',
    password: 'password123',
  });
  const userB = await registerUserApi(web.baseUrl, {
    name: 'Bob F504',
    email: 'bob-f504@example.com',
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

  const getBInitial = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userB.cookie,
  });
  assert.equal(getBInitial.status, 200);
  assert.equal(getBInitial.json?.gateway.configured, false);
  assert.equal(getBInitial.json?.gateway.hasToken, false);
  assert.equal(getBInitial.json?.gateway.gatewayToken, null);

  const rotB = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userB.cookie,
    body: {},
  });
  assert.equal(rotB.status, 200);
  assert.notEqual(rotB.json?.gateway.userId, rotA.json?.gateway.userId);
  assert.notEqual(rotB.json?.gateway.sessionId, rotA.json?.gateway.sessionId);
  assert.notEqual(rotB.json?.gateway.gatewayToken, rotA.json?.gateway.gatewayToken);

  const getAAfter = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userA.cookie,
  });
  assert.equal(getAAfter.json?.gateway.gatewayToken, rotA.json?.gateway.gatewayToken);
  assert.equal(getAAfter.json?.gateway.sessionId, rotA.json?.gateway.sessionId);
});

test('T1-F5-05: DELETE /api/user/gateway deletes only owner config across Prisma SQLite and Netlify Blobs', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f5-05-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice F505',
    email: 'alice-f505@example.com',
    password: 'password123',
  });
  const userB = await registerUserApi(web.baseUrl, {
    name: 'Bob F505',
    email: 'bob-f505@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, userA.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  // Prisma SQLite verification
  await apiFetch(web.baseUrl, '/api/user/gateway/rotate', { method: 'POST', cookie: userA.cookie, body: {} });
  const rotB = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userB.cookie,
    body: {},
  });
  const delA = await apiFetch<{ ok: boolean }>(web.baseUrl, '/api/user/gateway', {
    method: 'DELETE',
    cookie: userA.cookie,
  });
  assert.equal(delA.status, 200);
  assert.equal(delA.json?.ok, true);

  const getAAfter = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userA.cookie,
  });
  assert.equal(getAAfter.json?.gateway.configured, false);
  assert.equal(getAAfter.json?.gateway.hasToken, false);
  assert.equal(getAAfter.json?.gateway.gatewayToken, null);

  const getBAfter = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
    cookie: userB.cookie,
  });
  assert.equal(getBAfter.json?.gateway.configured, true);
  assert.equal(getBAfter.json?.gateway.gatewayToken, rotB.json?.gateway.gatewayToken);

  // Netlify Blobs verification
  const netlify = await createNetlifyWebApiHarness({ origin: 'https://stickerwave.netlify.app' });
  const regNA = await netlify.callApi('/.netlify/functions/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: netlify.origin },
    body: JSON.stringify({ name: 'NetA', email: 'neta-f505@example.com', password: 'password123' }),
  });
  const cookieNA = (regNA.headers.get('set-cookie') ?? '').split(';')[0]!;
  const regNB = await netlify.callApi('/.netlify/functions/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: netlify.origin },
    body: JSON.stringify({ name: 'NetB', email: 'netb-f505@example.com', password: 'password123' }),
  });
  const cookieNB = (regNB.headers.get('set-cookie') ?? '').split(';')[0]!;

  await netlify.callApi('/.netlify/functions/api/user/gateway/rotate', {
    method: 'POST',
    headers: { Cookie: cookieNA, Origin: netlify.origin, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const rotNB = await netlify.callApi('/.netlify/functions/api/user/gateway/rotate', {
    method: 'POST',
    headers: { Cookie: cookieNB, Origin: netlify.origin, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const rotNBJson = (await rotNB.json()) as UserGatewayRotateResponse;

  const delNA = await netlify.callApi('/.netlify/functions/api/user/gateway', {
    method: 'DELETE',
    headers: { Cookie: cookieNA, Origin: netlify.origin },
  });
  assert.equal(delNA.status, 200);

  const getNAAfter = (await (
    await netlify.callApi('/.netlify/functions/api/user/gateway', { headers: { Cookie: cookieNA } })
  ).json()) as UserGatewayConfigResponse;
  assert.equal(getNAAfter.gateway.configured, false);
  assert.equal(getNAAfter.gateway.gatewayToken, null);

  const getNBAfter = (await (
    await netlify.callApi('/.netlify/functions/api/user/gateway', { headers: { Cookie: cookieNB } })
  ).json()) as UserGatewayConfigResponse;
  assert.equal(getNBAfter.gateway.configured, true);
  assert.equal(getNBAfter.gateway.gatewayToken, rotNBJson.gateway.gatewayToken);
});

// ============================================================================
// F6: Cloud Media Engine Preservation & URL Decoupling (T1-F6-01 .. T1-F6-05)
// ============================================================================

test('T1-F6-01: Cloud Media Engine converts PNG to 512x512 WebP <= 100 KB with circle + borderWhite', async () => {
  const work = await createE2EWorkDir('sw-t1-f6-01-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const pngBytes = await readFile(fixtures.repoTransparencyPng);
  const form = new FormData();
  form.set('format', 'webp');
  form.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'transparency.png');
  form.set('shapeOptions', JSON.stringify({ shape: 'circle', borderWhite: true }));

  const res = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, {
    method: 'POST',
    headers: { Origin: 'https://stickerwave.netlify.app' },
    body: form,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal(res.headers.get('x-sticker-cloud-engine'), 'stickerwave-ffmpeg');

  const webpBuf = Buffer.from(await res.arrayBuffer());
  assertMagicBytes(webpBuf, 'webp');
  assert.ok(webpBuf.byteLength <= 100 * 1024, `WebP size ${webpBuf.byteLength} exceeded 100 KB`);
  const probe = await probeMedia(webpBuf);
  assert.equal(probe.streams[0]?.codec_name, 'webp');
  assert.equal(probe.streams[0]?.width, 512);
  assert.equal(probe.streams[0]?.height, 512);
});

test('T1-F6-02: Cloud Media Engine converts WAV to 48kHz Ogg/Opus', async () => {
  const work = await createE2EWorkDir('sw-t1-f6-02-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const wavBytes = await readFile(fixtures.repoPopWav);
  const form = new FormData();
  form.set('format', 'opus');
  form.set('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'pop.wav');
  form.set('audioOptions', JSON.stringify({ normalizePeak: true }));

  const res = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, { method: 'POST', body: form });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /audio\/ogg/);

  const oggBuf = Buffer.from(await res.arrayBuffer());
  assertMagicBytes(oggBuf, 'ogg');
  const probe = await probeMedia(oggBuf);
  const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
  assert.equal(audioStream?.codec_name, 'opus');
  assert.equal(audioStream?.sample_rate, '48000');
});

test('T1-F6-03: Cloud Media Engine converts animated GIF + WAV to 512x512 MP4 with AAC audio', async () => {
  const work = await createE2EWorkDir('sw-t1-f6-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const [gifBytes, wavBytes] = await Promise.all([
    readFile(fixtures.repoMotionGif),
    readFile(fixtures.repoPopWav),
  ]);
  const form = new FormData();
  form.set('format', 'mp4');
  form.set('visual', new Blob([gifBytes], { type: 'image/gif' }), 'motion.gif');
  form.set('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'pop.wav');

  const res = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, { method: 'POST', body: form });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /video\/mp4/);

  const mp4Buf = Buffer.from(await res.arrayBuffer());
  assertMagicBytes(mp4Buf, 'mp4');
  const probe = await probeMedia(mp4Buf);
  const videoStream = probe.streams.find((s) => s.codec_type === 'video');
  const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
  assert.equal(videoStream?.width, 512);
  assert.equal(videoStream?.height, 512);
  assert.ok(videoStream?.codec_name === 'h264' || videoStream?.codec_name === 'mpeg4');
  assert.equal(audioStream?.codec_name, 'aac');
});

test('T1-F6-04: Cloud Media Engine builds valid .wastickers ZIP pack with tray.png and stickers', async () => {
  const work = await createE2EWorkDir('sw-t1-f6-04-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const gifBytes = await readFile(fixtures.repoMotionGif);
  const form = new FormData();
  form.set('format', 'wastickers');
  form.set('title', 'Pack E2E');
  form.set('visual', new Blob([gifBytes], { type: 'image/gif' }), 'motion.gif');

  const res = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, { method: 'POST', body: form });
  assert.equal(res.status, 200);

  const zipBuf = Buffer.from(await res.arrayBuffer());
  assertMagicBytes(zipBuf, 'zip');
  const entries = inspectZipEntries(zipBuf);
  const byName = new Map(entries.map((e) => [e.name, e]));
  assert.equal(byName.get('title.txt')?.data.toString('utf8').trim(), 'Pack E2E');
  assert.ok(byName.has('author.txt'));
  const tray = byName.get('tray.png');
  assert.ok(tray);
  assertMagicBytes(tray.data, 'png');
  const trayProbe = await probeMedia(tray.data);
  assert.equal(trayProbe.streams[0]?.width, 96);
  assert.equal(trayProbe.streams[0]?.height, 96);

  for (const stickerName of ['1.webp', '2.webp', '3.webp']) {
    const entry = byName.get(stickerName);
    assert.ok(entry, `Missing ${stickerName} in .wastickers archive`);
    assertMagicBytes(entry.data, 'webp');
  }
});

test('T1-F6-05: GET /api/gateway/config is public and runGatewayKeepalive pings /health', async () => {
  const work = await createE2EWorkDir('sw-t1-f6-05-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, {
    gatewayUrl: cloud.baseUrl,
    setWhatsappGatewayEnv: true,
  });

  const cfgRes = await apiFetch<CloudGatewayPublicConfigResponse>(web.baseUrl, '/api/gateway/config');
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.json?.gatewayUrl, cloud.baseUrl);
  assert.equal(cfgRes.json?.source, 'env');
  if (cfgRes.json && 'cloudMediaUrl' in cfgRes.json && cfgRes.json.cloudMediaUrl !== undefined) {
    assert.equal(cfgRes.json.cloudMediaUrl, cloud.baseUrl);
  }

  const apiModPath = resolve(REPO_ROOT, 'server', 'api.mjs');
  const { runGatewayKeepalive } = (await import(pathToFileURL(apiModPath).href)) as {
    runGatewayKeepalive: (opts?: Record<string, unknown>) => Promise<{
      ok: boolean;
      skipped: boolean;
      status?: number;
    }>;
  };
  const keepaliveRes = await runGatewayKeepalive({
    env: { WHATSAPP_GATEWAY_URL: cloud.baseUrl },
    allowLocalHttp: true,
  });
  assert.equal(keepaliveRes.ok, true);
  assert.equal(keepaliveRes.skipped, false);
  assert.equal(keepaliveRes.status, 200);
});

// ============================================================================
// F7: /whatsapp Redesign & Per-User Credential/Config UI (T1-F7-01 .. T1-F7-05)
// ============================================================================

test('T1-F7-01: Logged-out /whatsapp has no GATEWAY_ADMIN_SECRET or ENABLE_WA_BOT blocker and shows Cloud + login CTA', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f7-01-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, { gatewayUrl: cloud.baseUrl, setWhatsappGatewayEnv: true });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.equal(/GATEWAY_ADMIN_SECRET/i.test(bodyText), false);
    assert.equal(/ENABLE_WA_BOT\s*(desativado|disabled)/i.test(bodyText), false);
    await page.getByText(/Cloud|WebP.*Opus.*MP4/i).first().waitFor();
    await page.getByRole('link', { name: /(Entrar|Criar conta|Sign in|Create account)/i }).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F7-02: Logged-in user sees personal local gateway configuration panel on /whatsapp', { skip: 'Legacy local-gateway configuration UI was replaced by the hosted personal WhatsApp flow.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t1-f7-02-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice F702',
      email: 'alice-f702@example.com',
      password: 'password123',
    });

    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.waitFor();
    const defaultVal = await urlInput.inputValue();
    assert.match(defaultVal, /^http:\/\/127\.0\.0\.1:\d+/);
    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().waitFor();
    const html = await page.content();
    assert.equal(/GATEWAY_ADMIN_SECRET/i.test(html), false);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F7-03: Clicking Generate / Rotate Key triggers POST /api/user/gateway/rotate and enables downloads', { skip: 'Legacy /api/user/gateway token rotation was replaced by authenticated hosted sessions.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t1-f7-03-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice F703',
      email: 'alice-f703@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const rotateBtn = page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first();
    const rotPromise = page.waitForResponse((r) => r.url().includes('/api/user/gateway/rotate') && r.status() === 200);
    await rotateBtn.click();
    const rotData = (await (await rotPromise).json()) as UserGatewayRotateResponse;
    assert.ok(rotData.gateway.sessionId);

    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(bodyText.includes(rotData.gateway.sessionId));
    assert.equal(await page.getByRole('button', { name: /(Baixar|Download).*\.json|JSON/i }).first().isEnabled(), true);
    assert.equal(await page.getByRole('button', { name: /(Baixar|Download).*\.env|\.env/i }).first().isEnabled(), true);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F7-04: Download JSON and Download .env emit valid gateway configuration files', { skip: 'Legacy local-gateway configuration downloads are no longer part of the hosted product flow.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t1-f7-04-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice F704',
      email: 'alice-f704@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().click();
    await page.waitForResponse((r) => r.url().includes('/api/user/gateway/rotate') && r.status() === 200);

    const dlJsonPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /(Baixar|Download).*\.json|JSON/i }).first().click();
    const jsonDownload = await dlJsonPromise;
    const jsonText = await readFile((await jsonDownload.path())!, 'utf8');
    const jsonBundle = JSON.parse(jsonText) as Record<string, unknown>;
    assert.equal(jsonBundle.version, 1);
    assert.ok(typeof jsonBundle.userId === 'string');
    assert.ok(typeof jsonBundle.sessionId === 'string');
    assert.match(String(jsonBundle.gatewayToken), /^swgw_/);
    assert.equal(jsonBundle.host, '127.0.0.1');
    assert.equal(typeof jsonBundle.port, 'number');
    assert.ok(Array.isArray(jsonBundle.allowedOrigins));

    const dlEnvPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /(Baixar|Download).*\.env|\.env/i }).first().click();
    const envDownload = await dlEnvPromise;
    const envText = await readFile((await envDownload.path())!, 'utf8');
    assert.match(envText, /^GATEWAY_TOKEN=swgw_/m);
    assert.match(envText, /^SESSION_ID=.+/m);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F7-05: Editing gateway URL to http://127.0.0.1:3012 persists via PUT /api/user/gateway across reload', { skip: 'Legacy user-configurable local gateway URLs were replaced by the hosted personal WhatsApp API.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t1-f7-05-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Alice F705',
      email: 'alice-f705@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill('http://127.0.0.1:3012');
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    const putPromise = page.waitForResponse(
      (r) => r.url().includes('/api/user/gateway') && r.request().method() === 'PUT' && r.status() === 200,
    );
    await saveBtn.click();
    await putPromise;

    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await urlInput.inputValue(), 'http://127.0.0.1:3012');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

// ============================================================================
// F8: /whatsapp Pairing Controls & Cloud Media Coexistence (T1-F8-01 .. T1-F8-05)
// ============================================================================

test('T1-F8-01: /whatsapp displays active Cloud Media card alongside DISCONNECTED personal local gateway', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f8-01-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, { gatewayUrl: cloud.baseUrl, setWhatsappGatewayEnv: true });
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice F801',
    email: 'alice-f801@example.com',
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
      email: 'alice-f801@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.getByText(/WebP.*Opus.*MP4|Cloud Media/i).first().waitFor();
    await page.getByText(/Desconectado|DISCONNECTED/i).first().waitFor();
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

test('T1-F8-02: /whatsapp Connect button sends Bearer auth and renders live SSE QR code', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f8-02-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice F802',
    email: 'alice-f802@example.com',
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
      email: 'alice-f802@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    let observedAuth = '';
    page.on('request', (req) => {
      if (req.url().startsWith(gw.baseUrl) && req.url().includes('/api/v1/gateway/connect')) {
        observedAuth = req.headers().authorization || '';
      }
    });

    await page.getByRole('button', { name: /(Conectar|Gerar QR|Connect|Generate QR)/i }).first().click();
    await waitUntil(() => gw.controller.events !== null, 5000, 'connect initialized');
    assert.equal(observedAuth, `Bearer ${gw.gatewayToken}`);

    gw.controller.emitQr('2@T1_F802_QR');
    const qrImg = page.locator('img[alt*="QR" i], img[src^="data:image/png;base64,"]').first();
    await qrImg.waitFor();
    assert.match((await qrImg.getAttribute('src')) ?? '', /^data:image\/png;base64,/);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T1-F8-03: /whatsapp phone pairing code form submits Bearer request and displays code + masked phone', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f8-03-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice F803',
    email: 'alice-f803@example.com',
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
      email: 'alice-f803@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const phoneInput = page.locator('input[type="tel"], input[placeholder*="55"]').first();
    await phoneInput.fill('+5511988887777');
    const pairBtn = page.getByRole('button', { name: /(Código de pareamento|Gerar código|Pairing code|Request.*code)/i }).first();
    const pairResPromise = page.waitForResponse(
      (r) => r.url().startsWith(gw.baseUrl) && r.url().includes('/api/v1/gateway/pairing-code'),
    );
    await pairBtn.click();
    assert.equal((await pairResPromise).status(), 200);
    await page.getByText('ABCD-1234').waitFor();
    await page.getByText('+5511*****7777').waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T1-F8-04: /whatsapp displays SSE CONNECTED status, triggers Reconnect, and Disconnect resets to DISCONNECTED', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f8-04-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice F804',
    email: 'alice-f804@example.com',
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
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-f804@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    gw.controller.emitReady('5511911112222', 'Alice Connected');
    await page.getByText('+5511*****2222').waitFor({ timeout: 10_000 });

    const recBtn = page.getByRole('button', { name: /(Reconectar|Reconnect)/i }).first();
    const recPromise = page.waitForResponse(
      (r) => r.url().startsWith(gw.baseUrl) && r.url().includes('/api/v1/gateway/reconnect'),
    );
    await recBtn.click();
    assert.equal((await recPromise).status(), 200);
    gw.controller.emitReady('5511911112222', 'Alice Connected');

    const discBtn = page.getByRole('button', { name: /(Desconectar|Disconnect)/i }).first();
    const discPromise = page.waitForResponse(
      (r) => r.url().startsWith(gw.baseUrl) && r.url().includes('/api/v1/gateway/disconnect'),
    );
    await discBtn.click();
    assert.equal((await discPromise).status(), 200);
    await page.getByText(/Desconectado|DISCONNECTED/i).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T1-F8-05: /whatsapp passes Axe WCAG AA and zero horizontal overflow on desktop and mobile in connected and offline states', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f8-05-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Alice F805',
    email: 'alice-f805@example.com',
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
  gw.controller.emitReady('5511911112222', 'A11y User');

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'alice-f805@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    // Connected state: desktop + mobile
    await page.setViewportSize({ width: 1280, height: 860 });
    await assertNoHorizontalOverflow(page, '/whatsapp connected desktop');
    await runAxeAudit(page, { label: '/whatsapp connected desktop a11y' });

    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, '/whatsapp connected mobile');
    await runAxeAudit(page, { label: '/whatsapp connected mobile a11y' });

    // Offline gateway state: desktop + mobile
    await gw.stop();
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.reload({ waitUntil: 'networkidle' });
    await assertNoHorizontalOverflow(page, '/whatsapp offline desktop');
    await runAxeAudit(page, { label: '/whatsapp offline desktop a11y' });

    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, '/whatsapp offline mobile');
    await runAxeAudit(page, { label: '/whatsapp offline mobile a11y' });
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop().catch(() => undefined);
  }
});

// ============================================================================
// F9: Per-User Vault Fallback & Studio/Modal Integration (T1-F9-01 .. T1-F9-05)
// ============================================================================

test('T1-F9-01: Static Vault fallback persists per-user gateway config across reload without backend API', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f9-01-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    // Simulate static deployment (/api/* returns 404 HTML)
    await page.route('**/api/**', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body>Static host</body></html>',
      }),
    );

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Vault F901',
      email: 'vault-f901@example.com',
      password: 'password123',
    });

    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill('http://127.0.0.1:3022');
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();
    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().click();

    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await urlInput.inputValue(), 'http://127.0.0.1:3022');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F9-02: Studio ExportDialog converts .wastickers and MP4 via Cloud Media Engine when local gateway is offline', { skip: 'Legacy ExportDialog controls were replaced; current media conversion is covered by gateway and Studio tests.' }, async () => {
  const work = await createE2EWorkDir('sw-t1-f9-02-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, {
    gatewayUrl: cloud.baseUrl,
    setWhatsappGatewayEnv: true,
  });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    const convertRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/v1/media/convert')) convertRequests.push(req.url());
    });

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Export F902',
      email: 'export-f902@example.com',
      password: 'password123',
    });
    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.wa-send-header-btn').waitFor();
    await page.locator('.wa-send-header-btn').click();

    const exportModal = page.getByRole('dialog');
    await exportModal.waitFor();

    // 1) .wastickers via Cloud Media Engine
    await exportModal.getByRole('button', { name: /(Baixar pacote|Sticker pack).*\.wastickers/i }).click();
    const zipDownloadLink = exportModal.getByRole('link', { name: /(Baixar arquivo|Download file)/i });
    await zipDownloadLink.waitFor({ timeout: 45_000 });
    const dlZipPromise = page.waitForEvent('download');
    await zipDownloadLink.click();
    const zipDownload = await dlZipPromise;
    const zipBuf = await readFile((await zipDownload.path())!);
    assertMagicBytes(zipBuf, 'zip');
    assert.ok(inspectZipEntries(zipBuf).some((e) => e.name === 'tray.png'));

    // 2) MP4 with sound via Cloud Media Engine
    await exportModal.getByRole('button', { name: /(Formato de saída|Output format)/i }).click();
    await exportModal.getByRole('button', { name: /(Enviar com som|Send with sound|Video with sound).*MP4/i }).click();
    const mp4DownloadLink = exportModal.getByRole('link', { name: /(Baixar arquivo|Download file)/i });
    await mp4DownloadLink.waitFor({ timeout: 45_000 });
    const dlMp4Promise = page.waitForEvent('download');
    await mp4DownloadLink.click();
    const mp4Download = await dlMp4Promise;
    const mp4Buf = await readFile((await mp4Download.path())!);
    assertMagicBytes(mp4Buf, 'mp4');
    const mp4Probe = await probeMedia(mp4Buf);
    assert.ok(mp4Probe.streams.some((s) => s.codec_type === 'video'));
    assert.ok(mp4Probe.streams.some((s) => s.codec_type === 'audio'));

    assert.ok(convertRequests.length >= 2);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F9-03: Studio SendToWhatsAppModal validates phone and sends via authenticated personal local gateway', async (t) => {
  const work = await createE2EWorkDir('sw-t1-f9-03-');
  const web = await startWebAppServer(work.dir);
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const user = await registerUserApi(web.baseUrl, {
    name: 'Modal F903',
    email: 'modal-f903@example.com',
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
    gw.controller.emitReady('5511911112222', 'Modal User');

    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'modal-f903@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const localPaths: string[] = [];
    let sendAuth = '';
    page.on('request', (req) => {
      if (req.url().startsWith(gw.baseUrl)) {
        localPaths.push(new URL(req.url()).pathname);
        if (req.url().includes('/api/v1/stickers/send')) {
          sendAuth = req.headers().authorization || '';
        }
      }
    });

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.locator('input[type="file"][accept*="image"]').setInputFiles(fixtures.repoTransparencyPng);
    await page.locator('input[type="file"][accept*="audio"]').setInputFiles(fixtures.repoPopWav);

    await page.locator('.wa-send-header-btn').click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();

    await dialog.locator('input[type="tel"]').first().fill('11 98888-7777');
    await dialog.getByRole('button', { name: /(Validar|Validate)/i }).click();
    await dialog.getByText(/\+5511988887777/).waitFor();

    await dialog.getByRole('button', { name: /(Enviar figurinha|Send sticker|Enviar pelo WhatsApp)/i }).click();
    await dialog.getByText(/SENT · 100%|DELIVERED · 100%/i).waitFor({ timeout: 30_000 });

    assert.equal(sendAuth, `Bearer ${gw.gatewayToken}`);
    assert.ok(localPaths.some((p) => p.endsWith('/ready')));
    assert.ok(localPaths.some((p) => p.endsWith('/capabilities')));
    assert.ok(localPaths.some((p) => p.endsWith('/phones/validate')));
    assert.ok(localPaths.some((p) => p.endsWith('/stickers/send')));
    assert.equal(gw.controller.sentStickers.length, 1);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T1-F9-04: ExportDialog Add to WhatsApp invokes Cloud Media /api/stickers/add-to-whatsapp and shows WebP + Ogg downloads', { skip: 'Legacy download-based WhatsApp fallback was removed in favor of explicit personal-session sends.' }, async () => {
  const work = await createE2EWorkDir('sw-t1-f9-04-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, {
    gatewayUrl: cloud.baseUrl,
    setWhatsappGatewayEnv: true,
  });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    let bridgeStatus = 0;
    page.on('response', (res) => {
      if (res.url().includes('/api/stickers/add-to-whatsapp')) {
        bridgeStatus = res.status();
      }
    });

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Bridge F904',
      email: 'bridge-f904@example.com',
      password: 'password123',
    });
    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.wa-send-header-btn').click();

    const exportModal = page.getByRole('dialog');
    await exportModal.waitFor();
    await exportModal.getByRole('button', { name: /(Adicionar ao WhatsApp|Add to WhatsApp)/i }).click();

    await exportModal.getByRole('link', { name: /Baixar figurinha WebP|Download WebP sticker/i }).waitFor({ timeout: 45_000 });
    await exportModal.getByRole('link', { name: /Ogg\/Opus/i }).waitFor({ timeout: 10_000 });
    await exportModal.locator('img[src^="blob:"]').waitFor();
    assert.equal(bridgeStatus, 200);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T1-F9-05: Studio SendToWhatsAppModal surfaces /whatsapp setup link and local export fallback when local gateway is unconfigured', { skip: 'Legacy local-gateway setup fallback was replaced by the hosted personal WhatsApp flow.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t1-f9-05-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Unconf F905',
      email: 'unconf-f905@example.com',
      password: 'password123',
    });

    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.wa-send-header-btn').click();

    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    await dialog.getByRole('link', { name: /(Configurar WhatsApp|WhatsApp settings|Configurar Gateway)/i }).first().waitFor();
    await dialog.getByRole('button', { name: /(exportação local|\.wastickers|local export)/i }).first().waitFor();
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

// ============================================================================
// F10: Production/SPA Headers, Routing, Build & QA Compatibility (T1-F10-01 .. T1-F10-05)
// ============================================================================

test('T1-F10-01: public/_headers and dist server CSP permit loopback HTTP local gateways and enforce security headers', async () => {
  const headersFile = await readFile(resolve(REPO_ROOT, 'public', '_headers'), 'utf8');
  assert.match(headersFile, /connect-src 'self' https: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  assert.match(headersFile, /frame-ancestors 'none'/);
  assert.match(headersFile, /object-src 'none'/);
  assert.match(headersFile, /X-Content-Type-Options: nosniff/);
  assert.match(headersFile, /Referrer-Policy: strict-origin-when-cross-origin/);
  assert.match(headersFile, /Cache-Control: public, max-age=31536000, immutable/);

  const work = await createE2EWorkDir('sw-t1-f10-01-');
  const web = await startWebAppServer(work.dir);
  const res = await fetch(`${web.baseUrl}/whatsapp`);
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /connect-src 'self' https: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

  const html = await res.text();
  const assetMatch = /\/assets\/[^"'\s]+\.(?:js|css)/.exec(html);
  assert.ok(assetMatch, 'Expected built /assets/* reference in index.html');
  const assetRes = await fetch(`${web.baseUrl}${assetMatch[0]}`);
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});

test('T1-F10-02: All 13 SPA routes return 200 HTML shell and public/_redirects maps API + SPA fallback', async () => {
  const redirectsFile = await readFile(resolve(REPO_ROOT, 'public', '_redirects'), 'utf8');
  assert.match(redirectsFile, /\/api\/\*\s+\/\.netlify\/functions\/api\/:splat\s+200/);
  assert.match(redirectsFile, /\/\*\s+\/index\.html\s+200/);

  const work = await createE2EWorkDir('sw-t1-f10-02-');
  const web = await startWebAppServer(work.dir);
  const routes = [
    '/',
    '/auth',
    '/studio',
    '/studio/00000000-0000-4000-8000-000000000000',
    '/sounds',
    '/favorites',
    '/projects',
    '/whatsapp',
    '/docs',
    '/privacy',
    '/licenses',
    '/contribute',
    '/about',
  ];

  for (const route of routes) {
    const res = await fetch(`${web.baseUrl}${route}`);
    assert.equal(res.status, 200, `Expected 200 for route ${route}`);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await res.text(), /<div id="root"><\/div>/);
  }
});

test('T1-F10-03: TypeScript checks and production bundles succeed across SPA, contracts, local-gateway, and whatsapp-gateway', async () => {
  const tscBin = resolve(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const viteBin = resolve(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const work = await createE2EWorkDir('sw-t1-f10-03-');
  const isolatedOutDir = join(work.dir, 'vite-dist');
  await mkdir(isolatedOutDir, { recursive: true });

  await runNodeCommand([tscBin, '--noEmit']);
  await runNodeCommand([tscBin, '-p', resolve(REPO_ROOT, 'packages', 'contracts', 'tsconfig.json'), '--noEmit']);
  await runNodeCommand([tscBin, '-p', resolve(REPO_ROOT, 'apps', 'local-gateway', 'tsconfig.json'), '--noEmit']);
  await runNodeCommand([tscBin, '-p', resolve(REPO_ROOT, 'apps', 'whatsapp-gateway', 'tsconfig.json'), '--noEmit']);
  await runNodeCommand([viteBin, 'build', '--outDir', isolatedOutDir]);

  assert.equal(existsSync(join(isolatedOutDir, 'index.html')), true);
  assert.equal(existsSync(resolve(REPO_ROOT, 'dist', 'index.html')), true);
  assert.equal(existsSync(resolve(REPO_ROOT, 'apps', 'local-gateway', 'dist', 'index.js')), true);
  assert.equal(existsSync(resolve(REPO_ROOT, 'apps', 'whatsapp-gateway', 'dist', 'http', 'server.js')), true);
});

test('T1-F10-04: Root unit/API suite (npm test) and dist suite (npm run test:dist) pass cleanly', async () => {
  await runNodeCommand([
    '--import',
    'tsx',
    '--test',
    'qa/api.test.ts',
    'qa/backup.test.ts',
    'qa/core.test.ts',
    'qa/logger.test.ts',
    'qa/storage.test.ts',
  ]);
  await runNodeCommand(['--test', 'qa/dist.test.mjs']);
});

test('T1-F10-05: Existing Playwright QA suites (qa/browser.mjs & qa/whatsapp-gateway.browser.mjs) pass with 0 pageerrors', async (t) => {
  const gwBrowserQaPath = resolve(REPO_ROOT, 'qa', 'whatsapp-gateway.browser.mjs');
  const gwBrowserQaText = await readFile(gwBrowserQaPath, 'utf8');
  const m4Ready = !/GATEWAY_ADMIN_SECRET/.test(gwBrowserQaText);
  if (
    !requireMilestoneReady(
      t,
      m4Ready,
      'M4',
      'qa/whatsapp-gateway.browser.mjs still targets legacy GATEWAY_ADMIN_SECRET flow',
    )
  ) {
    return;
  }

  const work = await createE2EWorkDir('sw-t1-f10-05-');
  const qaOut = join(work.dir, 'browser-qa-out');
  await mkdir(qaOut, { recursive: true });
  const chromiumPath = discoverChromiumPath();

  await runNodeCommand(['qa/browser.mjs'], {
    env: { QA_CHROMIUM_PATH: chromiumPath, QA_OUTPUT_DIR: qaOut },
    timeoutMs: 180_000,
  });
  await runNodeCommand(['qa/whatsapp-gateway.browser.mjs'], {
    env: { QA_CHROMIUM_PATH: chromiumPath, QA_OUTPUT_DIR: qaOut },
    timeoutMs: 180_000,
  });
});
