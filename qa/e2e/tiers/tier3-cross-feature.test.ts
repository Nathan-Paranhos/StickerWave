import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  CloudGatewayPublicConfigResponse,
  GatewayCapabilitiesResponse,
  LocalGatewayStatusSnapshot,
  StickerSendJobSummary,
  UserGatewayConfigResponse,
  UserGatewayRotateResponse,
} from '@stickerwave/contracts';
import {
  apiFetch,
  extractGatewayErrorCode,
  loginUserViaBrowser,
  registerUserApi,
  registerUserViaBrowser,
} from '../helpers/auth.ts';
import {
  createTrackedContext,
  launchE2EBrowser,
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
    emitQr(qr = `2@E2E_QR_${Date.now()}`) {
      controller.events?.onQr?.(qr);
    },
    emitReady(phoneDigits = '5511988887777', pushName = 'StickerWave E2E User') {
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
        stickerMessageId: `wwebjs-msg-${msgSeq}`,
        fallbackUsed: hasAudio,
        fallbackMode: hasAudio ? 'sticker-plus-audio-or-mp4' : 'none',
        fallbackMessageId: hasAudio ? `wwebjs-fallback-${msgSeq}` : null,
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
  waitForEvent: (predicate: (evt: { event: string; data: Record<string, unknown> }) => boolean, timeoutMs?: number) => Promise<{ event: string; data: Record<string, unknown> }>;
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
                // ignore malformed SSE line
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

after(async () => {
  await cleanupAll();
});

test('T3-01: Per-user tokens isolate two concurrent local gateways (F5 + F2 + F3)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-01-');
  const web = await startWebAppServer(work.dir);
  const userA = await registerUserApi(web.baseUrl, {
    name: 'Alice T301',
    email: 'alice-t301@example.com',
    password: 'password123',
  });
  const userB = await registerUserApi(web.baseUrl, {
    name: 'Bob T301',
    email: 'bob-t301@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, userA.cookie))) return;

  const portA = await allocateFreePort();
  const portB = await allocateFreePort();
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userA.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${portA}` },
  });
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: userB.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${portB}` },
  });

  const rotA = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userA.cookie,
    body: { rotateSession: true },
  });
  const rotB = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: userB.cookie,
    body: { rotateSession: true },
  });
  assert.equal(rotA.status, 200);
  assert.equal(rotB.status, 200);
  const cfgA = rotA.json!.configBundle;
  const cfgB = rotB.json!.configBundle;

  const gwA = await startControllableLocalGateway(work.dir, {
    sessionId: cfgA.sessionId,
    gatewayToken: cfgA.gatewayToken,
    port: portA,
  });
  const gwB = await startControllableLocalGateway(work.dir, {
    sessionId: cfgB.sessionId,
    gatewayToken: cfgB.gatewayToken,
    port: portB,
  });

  try {
    // Connect both gateways
    const connA = await apiFetch<{ ok: boolean }>(gwA.baseUrl, '/api/v1/gateway/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfgA.gatewayToken}` },
      body: {},
    });
    assert.equal(connA.status, 200);
    gwA.controller.emitReady('5511988887777', 'Alice');

    const connB = await apiFetch<{ ok: boolean }>(gwB.baseUrl, '/api/v1/gateway/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfgB.gatewayToken}` },
      body: {},
    });
    assert.equal(connB.status, 200);
    gwB.controller.emitReady('5511977776666', 'Bob');

    // Cross-token rejection
    const aOnB = await apiFetch(gwB.baseUrl, '/api/v1/gateway/status', {
      headers: { Authorization: `Bearer ${cfgA.gatewayToken}` },
    });
    assert.equal(aOnB.status, 401);
    assert.equal(extractGatewayErrorCode(aOnB.json), 'GW-4010');

    const bOnA = await apiFetch(gwA.baseUrl, '/api/v1/gateway/status', {
      headers: { Authorization: `Bearer ${cfgB.gatewayToken}` },
    });
    assert.equal(bOnA.status, 401);
    assert.equal(extractGatewayErrorCode(bOnA.json), 'GW-4010');

    // Send sticker on gwA
    const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
    const pngBytes = await readFile(fixtures.staticPng);
    const sendForm = new FormData();
    sendForm.set('recipientPhone', '+5511988887777');
    sendForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
    sendForm.set('title', 'T301');

    const sendRes = await apiFetch<{ ok: boolean; job: StickerSendJobSummary }>(
      gwA.baseUrl,
      '/api/v1/stickers/send',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfgA.gatewayToken}` },
        body: sendForm,
      },
    );
    assert.ok(sendRes.status === 200 || sendRes.status === 202);
    assert.equal(sendRes.json?.ok, true);

    await waitUntil(async () => {
      const jobsA = await apiFetch<{ jobs: StickerSendJobSummary[] }>(gwA.baseUrl, '/api/v1/gateway/jobs', {
        headers: { Authorization: `Bearer ${cfgA.gatewayToken}` },
      });
      return Boolean(jobsA.json?.jobs.some((j) => j.id === sendRes.json?.job.id && j.status === 'SENT'));
    }, 8000, 'gwA job SENT');

    const jobsB = await apiFetch<{ jobs: StickerSendJobSummary[] }>(gwB.baseUrl, '/api/v1/gateway/jobs', {
      headers: { Authorization: `Bearer ${cfgB.gatewayToken}` },
    });
    assert.equal(jobsB.status, 200);
    assert.equal(jobsB.json?.jobs.length, 0);
  } finally {
    await gwA.stop();
    await gwB.stop();
  }
});

test('T3-02: Token rotation invalidates running local gateway until restarted with new token (F5 + F7 + F2)', { skip: 'Legacy local-gateway token rotation was replaced by authenticated hosted sessions.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t3-02-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Rotate T302',
      email: 'rotate-t302@example.com',
      password: 'password123',
    });

    const m1 = probeLocalGatewayBuilt(REPO_ROOT);
    if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;
    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const port = await allocateFreePort();
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill(`http://127.0.0.1:${port}`);
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) {
      await saveBtn.click();
    }

    const rotateBtn = page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first();
    const rot1Promise = page.waitForResponse((res) => res.url().includes('/api/user/gateway/rotate') && res.status() === 200);
    await rotateBtn.click();
    const rot1Data = (await (await rot1Promise).json()) as UserGatewayRotateResponse;
    const tok1 = rot1Data.configBundle.gatewayToken;
    const sess1 = rot1Data.configBundle.sessionId;

    let gw = await startControllableLocalGateway(work.dir, {
      sessionId: sess1,
      gatewayToken: tok1,
      port,
      allowedOrigins: [web.baseUrl],
    });

    try {
      const testConnBtn = page.getByRole('button', { name: /(Testar conex|Test connection|Atualizar|Refresh)/i }).first();
      const okProbePromise = page.waitForResponse(
        (res) => res.url().startsWith(`http://127.0.0.1:${port}`) && res.url().includes('/api/v1/gateway/status'),
      );
      await testConnBtn.click();
      assert.equal((await okProbePromise).status(), 200);

      // Rotate to T2 while gw still uses T1
      const rot2Promise = page.waitForResponse((res) => res.url().includes('/api/user/gateway/rotate') && res.status() === 200);
      await rotateBtn.click();
      const rot2Data = (await (await rot2Promise).json()) as UserGatewayRotateResponse;
      const tok2 = rot2Data.configBundle.gatewayToken;
      const sess2 = rot2Data.configBundle.sessionId;
      assert.notEqual(tok2, tok1);

      const mismatchResPromise = page.waitForResponse(
        (res) => res.url().startsWith(`http://127.0.0.1:${port}`) && res.status() === 401,
      );
      await testConnBtn.click();
      assert.equal((await mismatchResPromise).status(), 401);

      // Restart gw with T2
      await gw.stop();
      gw = await startControllableLocalGateway(work.dir, {
        sessionId: sess2,
        gatewayToken: tok2,
        port,
        allowedOrigins: [web.baseUrl],
      });

      const ok2Promise = page.waitForResponse(
        (res) => res.url().startsWith(`http://127.0.0.1:${port}`) && res.url().includes('/api/v1/gateway/status'),
      );
      await testConnBtn.click();
      assert.equal((await ok2Promise).status(), 200);

      // Old token T1 is now rejected with 401 GW-4010
      const oldCheck = await apiFetch(gw.baseUrl, '/api/v1/gateway/status', {
        headers: { Authorization: `Bearer ${tok1}` },
      });
      assert.equal(oldCheck.status, 401);
      assert.equal(extractGatewayErrorCode(oldCheck.json), 'GW-4010');
    } finally {
      await gw.stop();
    }

    assert.deepEqual(tracked.pageErrors, []);
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-03: Concurrent Cloud Media conversions and local gateway SSE + QR + pairing code (F6 + F2 + F3 + F8)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-03-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t303_user',
    gatewayToken: 'swgw_t303_secret_token_1234567890',
  });
  const sse = openSseCollector(`${gw.baseUrl}/api/v1/gateway/events`, {
    Authorization: `Bearer ${gw.gatewayToken}`,
  });

  try {
    const [pngBytes, wavBytes, gifBytes] = await Promise.all([
      readFile(fixtures.repoTransparencyPng),
      readFile(fixtures.repoPopWav),
      readFile(fixtures.repoMotionGif),
    ]);

    const convert = async (format: string, fields: Record<string, Blob | string>) => {
      const form = new FormData();
      form.set('format', format);
      for (const [k, v] of Object.entries(fields)) {
        if (typeof v === 'string') form.set(k, v);
        else form.set(k, v, k === 'audio' ? 'pop.wav' : format === 'mp4' || format === 'wastickers' ? 'motion.gif' : 'img.png');
      }
      const res = await fetch(`${cloud.baseUrl}/api/v1/media/convert`, { method: 'POST', body: form });
      assert.equal(res.status, 200, `Expected 200 for format=${format}`);
      return Buffer.from(await res.arrayBuffer());
    };

    const localFlow = async () => {
      await sse.waitForEvent((e) => e.event === 'snapshot');
      const connRes = await apiFetch(gw.baseUrl, '/api/v1/gateway/connect', {
        method: 'POST',
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
        body: {},
      });
      assert.equal(connRes.status, 200);
      gw.controller.emitQr('2@T303_CONCURRENT_QR');
      const qrEvt = await sse.waitForEvent((e) => e.event === 'qr');
      assert.match(String(qrEvt.data.qrCodeDataUrl), /^data:image\/png;base64,/);

      const pairRes = await apiFetch<{ ok: boolean; pairingCode: string }>(
        gw.baseUrl,
        '/api/v1/gateway/pairing-code',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${gw.gatewayToken}` },
          body: { phoneNumber: '+5511988887777' },
        },
      );
      assert.equal(pairRes.status, 200);
      assert.ok(pairRes.json?.pairingCode);
      await sse.waitForEvent((e) => e.event === 'pairing_code');
    };

    const [webpBuf, opusBuf, mp4Buf, zipBuf] = await Promise.all([
      convert('webp', { visual: new Blob([pngBytes], { type: 'image/png' }) }),
      convert('opus', { audio: new Blob([wavBytes], { type: 'audio/wav' }) }),
      convert('mp4', {
        visual: new Blob([gifBytes], { type: 'image/gif' }),
        audio: new Blob([wavBytes], { type: 'audio/wav' }),
      }),
      convert('wastickers', {
        title: 'T303 Pack',
        visual: new Blob([gifBytes], { type: 'image/gif' }),
      }),
      localFlow().then(() => Buffer.alloc(0)),
    ]);

    assertMagicBytes(webpBuf, 'webp');
    assertMagicBytes(opusBuf, 'ogg');
    assertMagicBytes(mp4Buf, 'mp4');
    const entries = inspectZipEntries(zipBuf);
    assert.ok(entries.some((e) => e.name === 'tray.png'));
    const opusProbe = await probeMedia(opusBuf);
    assert.equal(opusProbe.streams[0]?.codec_name, 'opus');
  } finally {
    sse.close();
    await gw.stop();
  }
});

test('T3-04: Production _headers CSP + Chrome PNA preflight from built SPA to local gateway (F7 + F8 + F10)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-04-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const user = await registerUserApi(web.baseUrl, {
      name: 'PNA T304',
      email: 'pna-t304@example.com',
      password: 'password123',
    });
    if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

    const gw = await startControllableLocalGateway(work.dir, {
      sessionId: 'sw_t304_pna',
      gatewayToken: 'swgw_t304_pna_token_1234567890',
      allowedOrigins: [web.baseUrl, 'https://stickerwave.netlify.app'],
    });

    try {
      const page = await tracked.newPage();
      await loginUserViaBrowser(page, web.baseUrl, {
        email: 'pna-t304@example.com',
        password: 'password123',
      });
      if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

      // Verify preflight PNA headers directly and browser-initiated cross-origin fetch under dist CSP
      const preflight = await fetch(`${gw.baseUrl}/api/v1/gateway/status`, {
        method: 'OPTIONS',
        headers: {
          Origin: web.baseUrl,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization, x-session-id',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      assert.ok(preflight.status === 204 || preflight.status === 200);
      assert.equal(preflight.headers.get('access-control-allow-origin'), web.baseUrl);
      assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

      const browserResult = await page.evaluate(
        async ({ gwUrl, token, sessionId }) => {
          const r1 = await fetch(`${gwUrl}/api/v1/gateway/status`, {
            headers: {
              Authorization: `Bearer ${token}`,
              'X-Session-Id': sessionId,
            },
          });
          const r2 = await fetch(`${gwUrl}/api/v1/gateway/connect`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'X-Session-Id': sessionId,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
          });
          return { status1: r1.status, status2: r2.status };
        },
        { gwUrl: gw.baseUrl, token: gw.gatewayToken, sessionId: gw.sessionId },
      );

      assert.equal(browserResult.status1, 200);
      assert.equal(browserResult.status2, 200);
      tracked.assertZeroErrors();
    } finally {
      await gw.stop();
    }
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-05: Sequential User A -> User B switch in same browser context isolates /whatsapp and Vault (F5 + F9 + F7)', { skip: 'Legacy browser-local gateway configuration was removed; hosted tenant isolation is tested at the gateway API.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t3-05-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'UserA T305',
      email: 'usera-t305@example.com',
      password: 'password123',
    });

    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const portA = await allocateFreePort();
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill(`http://127.0.0.1:${portA}`);
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();

    const rotateBtn = page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first();
    const rotARes = page.waitForResponse((r) => r.url().includes('/api/user/gateway/rotate') && r.status() === 200);
    await rotateBtn.click();
    const rotAData = (await (await rotARes).json()) as UserGatewayRotateResponse;
    const sessionA = rotAData.configBundle.sessionId;

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.studio-logout').click();
    await page.waitForURL((u) => new URL(u).pathname.startsWith('/auth'));

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'UserB T305',
      email: 'userb-t305@example.com',
      password: 'password123',
    });

    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    const bodyTextB = await page.evaluate(() => document.body.innerText);
    assert.equal(bodyTextB.includes(sessionA), false, 'User B /whatsapp must not display User A sessionId');
    assert.equal(bodyTextB.includes(`:${portA}`), false, 'User B /whatsapp must not display User A port');

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    const storageDump = await page.evaluate(() => JSON.stringify(localStorage));
    assert.equal(storageDump.includes(rotAData.configBundle.gatewayToken), false);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-06: Studio ExportDialog uses Cloud Media Engine when personal local gateway is DISCONNECTED (F6 + F9 + F8)', { skip: 'Legacy ExportDialog fallback was replaced by explicit personal-session sends.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t3-06-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, {
    gatewayUrl: cloud.baseUrl,
    setWhatsappGatewayEnv: true,
  });
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    let convertCount = 0;
    let bridgeCount = 0;
    page.on('request', (req) => {
      if (req.url().includes('/api/v1/media/convert')) convertCount += 1;
      if (req.url().includes('/api/stickers/add-to-whatsapp')) bridgeCount += 1;
    });

    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'Cloud T306',
      email: 'cloud-t306@example.com',
      password: 'password123',
    });

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.wa-send-header-btn').waitFor();
    await page.locator('.wa-send-header-btn').click();

    const exportModal = page.getByRole('dialog');
    await exportModal.waitFor();

    const dlPromise = page.waitForEvent('download');
    await exportModal.getByRole('button', { name: /(Baixar pacote|Sticker pack).*\.wastickers/i }).click();
    await exportModal.getByRole('link', { name: /(Baixar arquivo|Download file)/i }).waitFor({ timeout: 45_000 });
    await exportModal.getByRole('link', { name: /(Baixar arquivo|Download file)/i }).click();
    const download = await dlPromise;
    const dlPath = await download.path();
    assert.ok(dlPath);
    const zipBuf = await readFile(dlPath);
    assertMagicBytes(zipBuf, 'zip');
    const entries = inspectZipEntries(zipBuf);
    assert.ok(entries.some((e) => e.name === 'tray.png'));
    assert.equal(convertCount >= 1, true);

    // Return to format choices and run Add to WhatsApp bridge
    await exportModal.getByRole('button', { name: /(Formato de saída|Output format)/i }).click();
    await exportModal.getByRole('button', { name: /(Adicionar ao WhatsApp|Add to WhatsApp)/i }).click();
    await exportModal.getByRole('link', { name: /Ogg\/Opus/i }).waitFor({ timeout: 45_000 });
    assert.equal(bridgeCount >= 1, true);

    // Also verify coexistence on /whatsapp if M3 is implemented
    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    const m3 = await probeRedesignedWhatsappUi(page);
    if (!requireMilestoneReady(t, m3.ready, 'M3', m3.reason || 'Redesigned /whatsapp UI not ready')) return;

    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-07: Studio SendToWhatsAppModal sends via personal local gateway with honest audio fallback (F3 + F4 + F9)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-07-');
  const web = await startWebAppServer(work.dir);
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const user = await registerUserApi(web.baseUrl, {
    name: 'Sender T307',
    email: 'sender-t307@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}` },
  });
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  const { gatewayToken, sessionId } = rot.json!.configBundle;

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId,
    gatewayToken,
    port,
    allowedOrigins: [web.baseUrl],
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    await apiFetch(gw.baseUrl, '/api/v1/gateway/connect', {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatewayToken}` },
      body: {},
    });
    gw.controller.emitReady('5511911112222', 'Sender T307');

    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'sender-t307@example.com',
      password: 'password123',
    });

    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    // Verify capabilities honestly advertise audio fallback
    const capsRes = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(capsRes.status, 200);
    assert.equal(capsRes.json?.soundStickerEmbeddedSupported, false);
    assert.equal(capsRes.json?.soundStickerFallbackMode, 'sticker-plus-audio-or-mp4');

    let localSendAuthHeader = '';
    page.on('request', (req) => {
      if (req.url().startsWith(gw.baseUrl) && req.url().includes('/api/v1/stickers/send')) {
        localSendAuthHeader = req.headers().authorization || '';
      }
    });

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.locator('input[type="file"][accept*="image"]').setInputFiles(fixtures.repoTransparencyPng);
    await page.locator('input[type="file"][accept*="audio"]').setInputFiles(fixtures.repoPopWav);

    const sendBtn = page.locator('.wa-send-header-btn');
    await sendBtn.click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();

    const phoneInput = dialog.locator('input[type="tel"]').first();
    await phoneInput.fill('11 98888-7777');
    await dialog.getByRole('button', { name: /(Validar|Validate)/i }).click();
    await dialog.getByText(/\+5511988887777/).waitFor();

    await dialog.getByRole('button', { name: /(Enviar figurinha|Send sticker|Enviar pelo WhatsApp)/i }).click();
    await dialog.getByText(/SENT · 100%|DELIVERED · 100%/i).waitFor({ timeout: 30_000 });

    assert.equal(localSendAuthHeader, `Bearer ${gatewayToken}`);
    assert.equal(gw.controller.sentStickers.length, 1);
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T3-08: Downloaded .json config boots @stickerwave/local-gateway CLI and pairs with /whatsapp (F2 + F3 + F7)', { skip: 'Local-gateway configuration downloads are optional developer tooling, not the hosted product flow.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t3-08-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'JsonBoot T308',
      email: 'jsonboot-t308@example.com',
      password: 'password123',
    });

    const m1 = probeLocalGatewayBuilt(REPO_ROOT);
    if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;
    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const freePort = await allocateFreePort();
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill(`http://127.0.0.1:${freePort}`);
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();

    const rotateBtn = page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first();
    await rotateBtn.click();

    const dlPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /(Baixar|Download).*\.json|JSON/i }).first().click();
    const download = await dlPromise;
    const dlPath = await download.path();
    assert.ok(dlPath);
    const jsonRaw = await readFile(dlPath, 'utf8');
    const parsedJson = JSON.parse(jsonRaw) as Record<string, unknown>;
    assert.equal(parsedJson.version, 1);
    const gatewayToken = parsedJson.gatewayToken;
    const sessionId = parsedJson.sessionId;
    if (typeof gatewayToken !== 'string' || gatewayToken.length <= 10) {
      throw new Error('Downloaded JSON is missing a gateway token.');
    }
    if (typeof sessionId !== 'string' || sessionId.length < 4) {
      throw new Error('Downloaded JSON is missing a session ID.');
    }

    const savedJsonPath = join(work.dir, 'downloaded-gateway.json');
    await writeFile(savedJsonPath, jsonRaw, 'utf8');

    // Boot real CLI process directly from the downloaded .json file
    const cliProc = await startLocalGatewayProcess(work.dir, {
      configPath: savedJsonPath,
      port: freePort,
    });

    try {
      await page.reload({ waitUntil: 'networkidle' });
      const testConnBtn = page.getByRole('button', { name: /(Testar conex|Test connection|Atualizar|Refresh)/i }).first();
      const statusPromise = page.waitForResponse(
        (res) => res.url().startsWith(`http://127.0.0.1:${freePort}`) && res.url().includes('/api/v1/gateway/status'),
      );
      await testConnBtn.click();
      const statusRes = await statusPromise;
      assert.equal(statusRes.status(), 200);
      const snapBody = (await statusRes.json()) as { ok: boolean; snapshot: LocalGatewayStatusSnapshot };
      assert.equal(snapBody.snapshot.sessionId, parsedJson.sessionId);
    } finally {
      await cliProc.stop();
    }

    // Exercise QR flow deterministically using same downloaded .json config
    const gw = await startControllableLocalGateway(work.dir, {
      configPath: savedJsonPath,
      sessionId: String(parsedJson.sessionId),
      gatewayToken: String(parsedJson.gatewayToken),
      port: freePort,
      allowedOrigins: [web.baseUrl],
    });
    try {
      await page.getByRole('button', { name: /(Conectar|Gerar QR|Connect|Generate QR)/i }).first().click();
      await waitUntil(() => gw.controller.events !== null, 5000, 'connect initialized');
      gw.controller.emitQr('2@T308_JSON_BOOT_QR');
      const qrImg = page.locator('img[alt*="QR" i], img[src^="data:image/png;base64,"]').first();
      await qrImg.waitFor();
      const src = await qrImg.getAttribute('src');
      assert.match(src ?? '', /^data:image\/png;base64,/);
    } finally {
      await gw.stop();
    }

    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-09: Downloaded .env config boots @stickerwave/local-gateway CLI and generates pairing code (F2 + F3 + F7)', { skip: 'Local-gateway configuration downloads are optional developer tooling, not the hosted product flow.' }, async (t) => {
  const work = await createE2EWorkDir('sw-t3-09-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await registerUserViaBrowser(page, web.baseUrl, {
      name: 'EnvBoot T309',
      email: 'envboot-t309@example.com',
      password: 'password123',
    });

    const m1 = probeLocalGatewayBuilt(REPO_ROOT);
    if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;
    const m2 = await probeUserGatewayApi(web.baseUrl);
    if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const freePort = await allocateFreePort();
    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill(`http://127.0.0.1:${freePort}`);
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();

    await page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first().click();

    const dlPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /(Baixar|Download).*\.env|\.env/i }).first().click();
    const download = await dlPromise;
    const dlPath = await download.path();
    assert.ok(dlPath);
    const envText = await readFile(dlPath, 'utf8');
    assert.match(envText, /GATEWAY_TOKEN=/);
    assert.match(envText, /SESSION_ID=/);

    const savedEnvPath = join(work.dir, 'downloaded-gateway.env');
    await writeFile(savedEnvPath, envText, 'utf8');

    const cliProc = await startLocalGatewayProcess(work.dir, {
      envFilePath: savedEnvPath,
      port: freePort,
    });
    try {
      const health = await apiFetch(cliProc.baseUrl, '/health');
      assert.equal(health.status, 200);
    } finally {
      await cliProc.stop();
    }

    const tokenMatch = /^GATEWAY_TOKEN=(.+)$/m.exec(envText);
    const sessMatch = /^SESSION_ID=(.+)$/m.exec(envText);
    const tokenValue = tokenMatch?.[1];
    const sessionValue = sessMatch?.[1];
    if (!tokenValue || !sessionValue) throw new Error('Downloaded .env is missing gateway session values.');

    const gw = await startControllableLocalGateway(work.dir, {
      envFilePath: savedEnvPath,
      sessionId: sessionValue.trim(),
      gatewayToken: tokenValue.trim(),
      port: freePort,
      allowedOrigins: [web.baseUrl],
    });
    try {
      const phoneInput = page.locator('input[type="tel"], input[placeholder*="55"]').first();
      await phoneInput.fill('+5511999998888');
      const pairBtn = page.getByRole('button', { name: /(Código de pareamento|Gerar código|Pairing code|Request.*code)/i }).first();
      const pairPromise = page.waitForResponse(
        (r) => r.url().startsWith(`http://127.0.0.1:${freePort}`) && r.url().includes('/api/v1/gateway/pairing-code'),
      );
      await pairBtn.click();
      const pairRes = await pairPromise;
      assert.equal(pairRes.status(), 200);
      await page.getByText('ABCD-1234').waitFor();
      await page.getByText('+5511*****8888').waitFor();
    } finally {
      await gw.stop();
    }

    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-10: Netlify Web API handler parity with Memory Blobs for gateway config & per-user gateway (F5 + F6 + F10)', async (t) => {
  const prevUrl = process.env.WHATSAPP_GATEWAY_URL;
  process.env.WHATSAPP_GATEWAY_URL = 'https://cloud-media.example.com';

  try {
    const netlify = await createNetlifyWebApiHarness({ origin: 'https://stickerwave.netlify.app' });

    const cfgRes = await netlify.callApi('/.netlify/functions/api/gateway/config');
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as CloudGatewayPublicConfigResponse;
    assert.equal(cfgJson.gatewayUrl, 'https://cloud-media.example.com');
    assert.equal(cfgJson.source, 'env');

    const regRes = await netlify.callApi('/.netlify/functions/api/auth/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://stickerwave.netlify.app',
      },
      body: JSON.stringify({
        name: 'Netlify T310',
        email: 'netlify-t310@example.com',
        password: 'password123',
      }),
    });
    assert.equal(regRes.status, 201);
    const setCookie = regRes.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /sw_session=/);
    assert.match(setCookie, /Secure/i);
    const cookie = setCookie.split(';')[0]!;

    const probeRes = await netlify.callApi('/.netlify/functions/api/user/gateway', {
      headers: { Cookie: cookie },
    });
    if (!requireMilestoneReady(t, probeRes.status !== 404, 'M2', `Netlify /user/gateway returned ${probeRes.status}`)) {
      return;
    }

    const rotRes = await netlify.callApi('/.netlify/functions/api/user/gateway/rotate', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://stickerwave.netlify.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(rotRes.status, 200);
    const rotJson = (await rotRes.json()) as UserGatewayRotateResponse;
    assert.equal(rotJson.gateway.configured, true);
    assert.equal(rotJson.gateway.hasToken, true);
    assert.ok(rotJson.configBundle.gatewayToken.startsWith('swgw_'));

    const getRes = await netlify.callApi('/.netlify/functions/api/user/gateway', {
      headers: { Cookie: cookie },
    });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as UserGatewayConfigResponse;
    assert.equal(getJson.gateway.gatewayToken, rotJson.configBundle.gatewayToken);
    assert.equal(getJson.gateway.sessionId, rotJson.configBundle.sessionId);
  } finally {
    if (prevUrl === undefined) delete process.env.WHATSAPP_GATEWAY_URL;
    else process.env.WHATSAPP_GATEWAY_URL = prevUrl;
  }
});

test('T3-11: Static/offline Vault fallback isolates per-user gateway config across /whatsapp and /studio (F5 + F9)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-11-');
  const web = await startWebAppServer(work.dir);
  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();

    // Probe redesigned UI first before intercepting API
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;
    const m1 = probeLocalGatewayBuilt(REPO_ROOT);
    if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

    const gw = await startControllableLocalGateway(work.dir, {
      sessionId: 'sw_t311_vault',
      gatewayToken: 'swgw_t311_vault_token_1234567890',
      allowedOrigins: [web.baseUrl],
      autoConnect: true,
    });
    gw.controller.emitReady('5511933334444', 'Vault User');

    try {
      // Simulate static Netlify deployment with no /api/* backend (404 HTML)
      await page.route('**/api/**', (route) =>
        route.fulfill({
          status: 404,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><body>Static mode</body></html>',
        }),
      );

      await registerUserViaBrowser(page, web.baseUrl, {
        name: 'Vault User A',
        email: 'vaulta-t311@example.com',
        password: 'password123',
      });

      await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
      const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
      await urlInput.fill(gw.baseUrl);
      const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
      if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();

      const rotateBtn = page.getByRole('button', { name: /(Rotacionar|Gerar.*(chave|token)|Rotate|Generate.*(key|token))/i }).first();
      await rotateBtn.click();

      await page.reload({ waitUntil: 'networkidle' });
      const valAfterReload = await urlInput.inputValue();
      assert.equal(valAfterReload, gw.baseUrl);

      let probedLocal = false;
      page.on('request', (req) => {
        if (req.url().startsWith(gw.baseUrl)) probedLocal = true;
      });
      await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
      await page.locator('.wa-send-header-btn').click();
      await waitUntil(() => probedLocal, 8000, 'Studio/SendModal probed Vault personal gateway');
    } finally {
      await gw.stop();
    }
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-12: Cloud Media /api/stickers/process WebP+EXIF output is accepted by local gateway send (F1 + F3 + F6)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-12-');
  const fixtures = await generateMediaFixtures(join(work.dir, 'fixtures'));
  const cloud = await startCloudMediaEngine(work.dir);

  const m1 = probeLocalGatewayBuilt(REPO_ROOT);
  if (!requireMilestoneReady(t, m1.built, 'M1', m1.reason || 'Local gateway not built')) return;

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t312_bridge',
    gatewayToken: 'swgw_t312_bridge_token_1234567890',
    autoConnect: true,
  });
  gw.controller.emitReady('5511944445555', 'Bridge User');

  try {
    const pngBytes = await readFile(fixtures.repoTransparencyPng);
    const wavBytes = await readFile(fixtures.repoPopWav);

    const procForm = new FormData();
    procForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'transparency.png');
    procForm.set('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'pop.wav');
    procForm.set('packName', 'T312 Pack');

    const procRes = await fetch(`${cloud.baseUrl}/api/stickers/process`, { method: 'POST', body: procForm });
    assert.equal(procRes.status, 200);
    const procJson = (await procRes.json()) as {
      ok: boolean;
      sticker: { webpBase64: string; oggBase64: string | null };
    };
    assert.equal(procJson.ok, true);
    const webpBuf = Buffer.from(procJson.sticker.webpBase64, 'base64');
    assertMagicBytes(webpBuf, 'webp');

    const sendForm = new FormData();
    sendForm.set('recipientPhone', '+5511988887777');
    sendForm.set('visual', new Blob([webpBuf], { type: 'image/webp' }), 'cloud.webp');
    if (procJson.sticker.oggBase64) {
      const oggBuf = Buffer.from(procJson.sticker.oggBase64, 'base64');
      sendForm.set('audio', new Blob([oggBuf], { type: 'audio/ogg' }), 'cloud.ogg');
    }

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

    await waitUntil(async () => {
      const jobs = await apiFetch<{ jobs: StickerSendJobSummary[] }>(gw.baseUrl, '/api/v1/gateway/jobs', {
        headers: { Authorization: `Bearer ${gw.gatewayToken}` },
      });
      return Boolean(jobs.json?.jobs.some((j) => j.id === sendRes.json?.job.id && j.status === 'SENT'));
    }, 8000, 'Cloud WebP job SENT on local gateway');
  } finally {
    await gw.stop();
  }
});

test('T3-13: /whatsapp displays honest whatsapp-web.js capabilities and limitations from local gateway (F4 + F8 + F1)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-13-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Caps T313',
    email: 'caps-t313@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t313_caps',
    gatewayToken: 'swgw_t313_caps_token_1234567890',
    port,
    allowedOrigins: [web.baseUrl],
  });

  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: gw.baseUrl, sessionId: gw.sessionId },
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const capsRes = await apiFetch<GatewayCapabilitiesResponse>(gw.baseUrl, '/api/v1/capabilities');
    assert.equal(capsRes.status, 200);
    assert.equal(capsRes.json?.chromiumRequired, true);
    assert.equal(capsRes.json?.soundStickerEmbeddedSupported, false);
    assert.ok((capsRes.json?.limitations?.length ?? 0) >= 1);

    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'caps-t313@example.com',
      password: 'password123',
    });

    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    await page.getByText(/Chromium|Puppeteer/i).first().waitFor({ timeout: 10_000 });
    await page.getByText(/(áudio|audio|MP4|Ogg|fallback|limitações|limitations)/i).first().waitFor({ timeout: 10_000 });
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T3-14: Cloud Media /gateway/* URL and personal local gateway URL resolve independently (F2 + F6 + F10)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-14-');
  const cloud = await startCloudMediaEngine(work.dir);
  const web = await startWebAppServer(work.dir, { gatewayUrl: cloud.baseUrl });
  const user = await registerUserApi(web.baseUrl, {
    name: 'Urls T314',
    email: 'urls-t314@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: 'sw_t314_urls',
    gatewayToken: 'swgw_t314_urls_token_1234567890',
    port,
    allowedOrigins: [web.baseUrl],
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'urls-t314@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const urlInput = page.locator('input[placeholder*="127.0.0.1"], input[name*="gatewayUrl" i]').first();
    await urlInput.fill(gw.baseUrl);
    const saveBtn = page.getByRole('button', { name: /^(Salvar|Save|Aplicar|Apply)/i }).first();
    if (await saveBtn.isVisible().catch(() => false)) await saveBtn.click();

    let cloudConvertUrl = '';
    let localStatusUrl = '';
    page.on('request', (req) => {
      if (req.url().includes('/api/v1/media/convert')) cloudConvertUrl = req.url();
      if (req.url().startsWith(gw.baseUrl) && req.url().includes('/api/v1/gateway/status')) localStatusUrl = req.url();
    });

    await page.goto(`${web.baseUrl}/studio`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Editar um exemplo|Edit an example)/i }).click();
    await page.locator('.wa-send-header-btn').click();
    const exportModal = page.getByRole('dialog');
    await exportModal.waitFor();
    await exportModal.getByRole('button', { name: /(Baixar pacote|Sticker pack).*\.wastickers/i }).click();
    await exportModal.getByRole('link', { name: /(Baixar arquivo|Download file)/i }).waitFor({ timeout: 45_000 });
    assert.ok(cloudConvertUrl.includes('/gateway/api/v1/media/convert') || cloudConvertUrl.startsWith(cloud.baseUrl));

    await page.goto(`${web.baseUrl}/whatsapp`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /(Testar conex|Test connection|Atualizar|Refresh)/i }).first().click();
    await waitUntil(() => localStatusUrl.startsWith(gw.baseUrl), 8000, 'local status call');
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});

test('T3-15: Deleting /api/user/gateway resets /whatsapp to unconfigured/no-token state (F5 + F7)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-15-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'Delete T315',
    email: 'delete-t315@example.com',
    password: 'password123',
  });

  const m2 = await probeUserGatewayApi(web.baseUrl, user.cookie);
  if (!requireMilestoneReady(t, m2.ready, 'M2', m2.reason || 'User gateway API not ready')) return;

  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: 'http://127.0.0.1:3002' },
  });
  const rot = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: {},
  });
  assert.equal(rot.json?.gateway.hasToken, true);

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);
  try {
    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'delete-t315@example.com',
      password: 'password123',
    });

    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    const delBtn = page.getByRole('button', { name: /(Remover|Excluir|Apagar|Delete|Reset)/i }).first();
    if (await delBtn.isVisible().catch(() => false)) {
      await delBtn.click();
    } else {
      const delRes = await apiFetch(web.baseUrl, '/api/user/gateway', {
        method: 'DELETE',
        cookie: user.cookie,
      });
      assert.equal(delRes.status, 200);
    }

    await page.reload({ waitUntil: 'networkidle' });
    const afterGet = await apiFetch<UserGatewayConfigResponse>(web.baseUrl, '/api/user/gateway', {
      cookie: user.cookie,
    });
    assert.equal(afterGet.status, 200);
    assert.equal(afterGet.json?.gateway.configured, false);
    assert.equal(afterGet.json?.gateway.hasToken, false);
    assert.equal(afterGet.json?.gateway.gatewayToken, null);

    // Connect / QR button should be disabled when no token is configured
    const connectBtn = page.getByRole('button', { name: /(Conectar|Gerar QR|Connect|Generate QR)/i }).first();
    if (await connectBtn.count()) {
      assert.equal(await connectBtn.isEnabled(), false);
    }
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
  }
});

test('T3-16: Rotating with rotateSession=true updates both Bearer token and X-Session-Id headers (F3 + F8 + F2)', async (t) => {
  const work = await createE2EWorkDir('sw-t3-16-');
  const web = await startWebAppServer(work.dir);
  const user = await registerUserApi(web.baseUrl, {
    name: 'SessionRot T316',
    email: 'sessrot-t316@example.com',
    password: 'password123',
  });

  if (!(await ensureM1M2Ready(t, web.baseUrl, user.cookie))) return;

  const port = await allocateFreePort();
  await apiFetch(web.baseUrl, '/api/user/gateway', {
    method: 'PUT',
    cookie: user.cookie,
    body: { gatewayUrl: `http://127.0.0.1:${port}` },
  });
  const rot1 = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: { rotateSession: true },
  });
  const s1 = rot1.json!.configBundle.sessionId;

  const rot2 = await apiFetch<UserGatewayRotateResponse>(web.baseUrl, '/api/user/gateway/rotate', {
    method: 'POST',
    cookie: user.cookie,
    body: { rotateSession: true },
  });
  const s2 = rot2.json!.configBundle.sessionId;
  const t2 = rot2.json!.configBundle.gatewayToken;
  assert.notEqual(s2, s1);

  const gw = await startControllableLocalGateway(work.dir, {
    sessionId: s2,
    gatewayToken: t2,
    port,
    allowedOrigins: [web.baseUrl],
  });

  const browser = await launchE2EBrowser();
  const tracked = await createTrackedContext(browser);

  try {
    // Old sessionId paired with new token must be rejected
    const mismatch = await apiFetch(gw.baseUrl, '/api/v1/gateway/status', {
      headers: {
        Authorization: `Bearer ${t2}`,
        'X-Session-Id': s1,
      },
    });
    assert.equal(mismatch.status, 401);
    const errCode = extractGatewayErrorCode(mismatch.json);
    assert.ok(errCode === 'GW-4010' || errCode === 'GW-4011');

    const page = await tracked.newPage();
    await loginUserViaBrowser(page, web.baseUrl, {
      email: 'sessrot-t316@example.com',
      password: 'password123',
    });
    if (!(await configureAndProbeWhatsappPage(t, page, web.baseUrl))) return;

    let observedToken = '';
    let observedSession = '';
    page.on('request', (req) => {
      if (req.url().startsWith(gw.baseUrl) && req.url().includes('/api/v1/gateway/')) {
        observedToken = req.headers().authorization || '';
        observedSession = req.headers()['x-session-id'] || '';
      }
    });

    const testBtn = page.getByRole('button', { name: /(Testar conex|Test connection|Atualizar|Refresh)/i }).first();
    const okPromise = page.waitForResponse(
      (r) => r.url().startsWith(gw.baseUrl) && r.url().includes('/api/v1/gateway/status'),
    );
    await testBtn.click();
    assert.equal((await okPromise).status(), 200);
    assert.equal(observedToken, `Bearer ${t2}`);
    if (observedSession) {
      assert.equal(observedSession, s2);
    }
    tracked.assertZeroErrors();
  } finally {
    await tracked.close();
    await browser.close();
    await gw.stop();
  }
});
