import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  GatewayCapabilitiesResponse,
  LocalGatewayHealthResponse,
  LocalGatewayPairingCodeResponse,
  LocalGatewayReadyResponse,
  LocalGatewayStatusSnapshot,
} from '@stickerwave/contracts';
import { loadLocalGatewayConfig } from '../../src/config.js';
import { createLocalGatewayRuntime } from '../../src/http/server.js';
import type {
  SendStickerPayload,
  SendStickerResult,
  WhatsAppAdapterEvents,
  WhatsAppWebAdapter,
} from '../../src/whatsapp/client-adapter.js';

function makeFakeWebpBuffer(): Buffer {
  // Minimal RIFF....WEBP header + VP8 chunk
  return Buffer.from('524946461800000057454250565038200c000000000000000000000000000000', 'hex');
}

function makeFakeOggBuffer(): Buffer {
  return Buffer.from('OggS-fake-opus-payload', 'utf8');
}

class MockWhatsAppWebAdapter implements WhatsAppWebAdapter {
  public events: WhatsAppAdapterEvents = {};
  public sentPayloads: SendStickerPayload[] = [];
  public pairingRequests: string[] = [];
  public destroyed = false;
  public loggedOut = false;

  constructor(private readonly sessionDir: string) {}

  getSessionUserDataDir(): string {
    return this.sessionDir;
  }

  async initialize(events: WhatsAppAdapterEvents): Promise<void> {
    this.events = events;
    fs.mkdirSync(this.sessionDir, { recursive: true });
    queueMicrotask(() => {
      events.onQr?.('2@mock-qr-payload-stickerwave');
    });
  }

  async requestPairingCode(digits: string): Promise<string> {
    this.pairingRequests.push(digits);
    return 'ABCD-1234';
  }

  async cancelPairingCode(): Promise<void> {}

  async sendSticker(payload: SendStickerPayload): Promise<SendStickerResult> {
    this.sentPayloads.push(payload);
    const hasAudio = Boolean(payload.audioBuffer && payload.audioBuffer.byteLength > 0);
    return {
      stickerMessageId: `wa_msg_${this.sentPayloads.length}`,
      fallbackUsed: hasAudio,
      fallbackMode: hasAudio ? 'sticker-plus-audio-or-mp4' : 'none',
      fallbackMessageId: hasAudio ? `wa_fb_${this.sentPayloads.length}` : null,
    };
  }

  async logout(): Promise<void> {
    this.loggedOut = true;
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

test('HTTP & SSE lifecycle: auth, CORS/PNA, capabilities, pairing-code, send + audio fallback', async () => {
  const testRunsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/test-runs');
  fs.mkdirSync(testRunsRoot, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(testRunsRoot, 'http-'));
  const sessionDir = path.join(tempRoot, 'data', 'wwebjs-auth', 'session-sw_http_test_1');
  let mockAdapter!: MockWhatsAppWebAdapter;

  const config = loadLocalGatewayConfig({
    cwd: tempRoot,
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      GATEWAY_TOKEN: 'swgw_test_http_token_01',
      SESSION_ID: 'sw_http_test_1',
      DATA_DIR: path.join(tempRoot, 'data'),
    },
  });

  const runtime = createLocalGatewayRuntime(config, {
    adapterFactory: () => {
      mockAdapter = new MockWhatsAppWebAdapter(sessionDir);
      return mockAdapter;
    },
  });

  const { host, port } = await runtime.start();
  const baseUrl = `http://${host}:${port}`;
  const authHeaders = {
    Authorization: `Bearer ${config.gatewayToken}`,
    'X-Session-Id': config.sessionId,
  };

  try {
    // 1. OPTIONS preflight with Netlify Origin -> CORS + Chrome PNA
    const preflight = await fetch(`${baseUrl}/api/v1/gateway/status`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://stickerwave.netlify.app',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://stickerwave.netlify.app');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
    assert.match(preflight.headers.get('access-control-allow-methods') || '', /PUT/);
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /X-Session-Id/);

    // 2. Disallowed Origin rejected with 403
    const badOrigin = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://attacker.example.com' },
    });
    assert.equal(badOrigin.status, 403);

    // 3. /health & /ready (unauthenticated hides sessionId, never exposes token)
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as LocalGatewayHealthResponse;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, '@stickerwave/local-gateway');

    const readyAnon = await fetch(`${baseUrl}/ready`);
    const readyAnonJson = (await readyAnon.json()) as LocalGatewayReadyResponse;
    assert.equal(readyAnonJson.engine, 'whatsapp-web.js');
    assert.equal(readyAnonJson.sessionConfigured, true);
    assert.equal(readyAnonJson.sessionId, undefined);

    const readyAuth = await fetch(`${baseUrl}/ready`, { headers: authHeaders });
    const readyAuthJson = (await readyAuth.json()) as LocalGatewayReadyResponse;
    assert.equal(readyAuthJson.sessionId, config.sessionId);

    // 4. Capabilities report honest limitations
    const capRes = await fetch(`${baseUrl}/api/v1/capabilities`);
    assert.equal(capRes.status, 200);
    const caps = (await capRes.json()) as GatewayCapabilitiesResponse;
    assert.equal(caps.engine, 'whatsapp-web.js');
    assert.equal(caps.cloudMediaEnabled, false);
    assert.equal(caps.pairingCodeSupported, true);
    assert.equal(caps.qrSupported, true);
    assert.equal(caps.protocolField26Supported, false);
    assert.equal(caps.soundStickerEmbeddedSupported, false);
    assert.equal(caps.soundStickerFallbackMode, 'sticker-plus-audio-or-mp4');
    assert.equal(caps.chromiumRequired, true);
    assert.ok(Array.isArray(caps.limitations) && caps.limitations.length >= 3);

    // 5. Missing token -> 401 dual envelope
    const unauth = await fetch(`${baseUrl}/api/v1/gateway/status`);
    assert.equal(unauth.status, 401);
    const unauthBody = (await unauth.json()) as {
      ok: boolean;
      code: string;
      error: { code: string; message: string };
    };
    assert.equal(unauthBody.ok, false);
    assert.equal(unauthBody.code, 'GW-4010');
    assert.equal(unauthBody.error.code, 'GW-4010');

    // 6. Connect -> QR + SSE events
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/v1/gateway/events`, {
      headers: authHeaders,
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    const readUntil = async (needle: string, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!sseBuffer.includes(needle) && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_r, rej) => setTimeout(() => rej(new Error(`SSE timeout waiting for ${needle}`)), 2_000)),
        ]);
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      assert.ok(sseBuffer.includes(needle), `Expected SSE buffer to contain ${needle}`);
    };

    await readUntil('event: snapshot');

    const connectRes = await fetch(`${baseUrl}/api/v1/gateway/connect`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceNewQr: false }),
    });
    assert.equal(connectRes.status, 200);
    await readUntil('event: qr');

    const qrRes = await fetch(`${baseUrl}/api/v1/gateway/qr`, { headers: authHeaders });
    const qrJson = (await qrRes.json()) as { ok: boolean; qrCodeDataUrl: string | null; qrGeneration: number };
    assert.equal(qrJson.ok, true);
    assert.match(qrJson.qrCodeDataUrl || '', /^data:image\/png;base64,/);
    assert.equal(qrJson.qrGeneration, 1);

    // 7. Request pairing code
    const pairRes = await fetch(`${baseUrl}/api/v1/gateway/pairing-code`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+55 11 99988-7766' }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = (await pairRes.json()) as LocalGatewayPairingCodeResponse;
    assert.equal(pairJson.ok, true);
    assert.equal(pairJson.pairingCode, 'ABCD-1234');
    assert.equal(mockAdapter.pairingRequests[0], '5511999887766');
    assert.equal(pairJson.snapshot.status, 'WAITING_PAIRING_CODE');
    await readUntil('event: pairing_code');

    // Simulate WA Web becoming ready
    mockAdapter.events.onReady?.({ phoneDigits: '5511988887777', pushName: 'StickerWave Tester' });
    const statusAfterReady = await fetch(`${baseUrl}/api/v1/gateway/status`, { headers: authHeaders });
    const statusJson = (await statusAfterReady.json()) as { ok: boolean; snapshot: LocalGatewayStatusSnapshot };
    assert.equal(statusJson.snapshot.status, 'CONNECTED');
    assert.equal(statusJson.snapshot.whatsappConnected, true);

    // 8. Phone validation endpoint
    const phoneRes = await fetch(`${baseUrl}/api/v1/phones/validate`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '(11) 99988-7766' }),
    });
    assert.equal(phoneRes.status, 200);
    const phoneJson = (await phoneRes.json()) as { ok: boolean; valid: boolean; e164: string };
    assert.equal(phoneJson.ok, true);
    assert.equal(phoneJson.valid, true);
    assert.equal(phoneJson.e164, '+5511999887766');

    // 9. Reject SSRF visualUrl
    const ssrfForm = new FormData();
    ssrfForm.append('recipientPhone', '+5511999887766');
    ssrfForm.append('visualUrl', 'http://169.254.169.254/latest/meta-data');
    const ssrfRes = await fetch(`${baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: authHeaders,
      body: ssrfForm,
    });
    assert.equal(ssrfRes.status, 400);

    // 10. Send sticker with audio fallback (Ogg/Opus)
    const sendForm = new FormData();
    sendForm.append('recipientPhone', '+5511999887766');
    sendForm.append('visual', new Blob([makeFakeWebpBuffer()], { type: 'image/webp' }), 'sticker.webp');
    sendForm.append('audio', new Blob([makeFakeOggBuffer()], { type: 'audio/ogg' }), 'sound.ogg');
    sendForm.append('title', 'Meu Pack');
    sendForm.append('author', 'User Test');

    const sendRes = await fetch(`${baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: { ...authHeaders, 'Idempotency-Key': 'idem-local-1' },
      body: sendForm,
    });
    assert.equal(sendRes.status, 202);
    const sendJson = (await sendRes.json()) as { ok: boolean; job: { id: string } };
    assert.equal(sendJson.ok, true);

    await readUntil('"status":"SENT"');
    assert.equal(mockAdapter.sentPayloads.length, 1);
    assert.equal(mockAdapter.sentPayloads[0]!.digits, '5511999887766');
    assert.ok(mockAdapter.sentPayloads[0]!.audioBuffer);

    // Check jobs & metrics endpoints
    const jobsRes = await fetch(`${baseUrl}/api/v1/gateway/jobs`, { headers: authHeaders });
    const jobsJson = (await jobsRes.json()) as { ok: boolean; jobs: Array<{ status: string }> };
    assert.equal(jobsJson.jobs.length, 1);
    assert.equal(jobsJson.jobs[0]!.status, 'SENT');

    const metricsRes = await fetch(`${baseUrl}/api/v1/gateway/metrics`, { headers: authHeaders });
    const metricsJson = (await metricsRes.json()) as { ok: boolean; sentJobs: number };
    assert.equal(metricsJson.sentJobs, 1);

    sseController.abort();

    // 11. Disconnect & clear session
    const discRes = await fetch(`${baseUrl}/api/v1/gateway/disconnect`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clearSession: true }),
    });
    assert.equal(discRes.status, 200);
    assert.equal(mockAdapter.loggedOut, true);
    assert.equal(fs.existsSync(sessionDir), false);
  } finally {
    await runtime.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('HTTP security & validation regressions: malformed Host, disallowed PNA/CORS, malformed JSON, per-part upload limits & magic bytes, partial runtime config', async () => {
  const testRunsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/test-runs');
  fs.mkdirSync(testRunsRoot, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(testRunsRoot, 'http-reg-'));
  const sessionDir = path.join(tempRoot, 'data', 'wwebjs-auth', 'session-sw_partial_01');
  let mockAdapter!: MockWhatsAppWebAdapter;

  // 1. createLocalGatewayRuntime accepts partialConfig and honors overrides
  const runtime = createLocalGatewayRuntime(
    {
      port: 0,
      host: '127.0.0.1',
      gatewayToken: 'swgw_partial_tok_01',
      sessionId: 'sw_partial_01',
      dataDir: path.join(tempRoot, 'data'),
      maxVisualUploadBytes: 1024,
      maxAudioUploadBytes: 1024,
      logLevel: 'silent',
    },
    {
      adapterFactory: () => {
        mockAdapter = new MockWhatsAppWebAdapter(sessionDir);
        return mockAdapter;
      },
    },
  );

  assert.equal(runtime.config.maxVisualUploadBytes, 1024);
  assert.equal(runtime.config.maxAudioUploadBytes, 1024);
  assert.ok(runtime.config.sessionDir.endsWith('wwebjs-auth'));
  assert.ok(runtime.config.allowedOrigins.includes('https://stickerwave.netlify.app'));

  const { host, port } = await runtime.start();
  const baseUrl = `http://${host}:${port}`;
  const authHeaders = {
    Authorization: `Bearer ${runtime.config.gatewayToken}`,
    'X-Session-Id': runtime.config.sessionId,
  };

  try {
    // 2. Malformed Host header over raw TCP returns 400 GW-4003 and does NOT crash the server
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host, port }, () => {
        sock.write('GET /health HTTP/1.1\r\nHost: bad host:xyz\r\nConnection: close\r\n\r\n');
      });
      let acc = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        acc += chunk;
      });
      sock.on('end', () => resolve(acc));
      sock.on('error', reject);
    });
    assert.match(rawResponse, /^HTTP\/1\.1 400 /);
    assert.match(rawResponse, /GW-4003/);

    // Server remains healthy after malformed Host
    const afterHostHealth = await fetch(`${baseUrl}/health`);
    assert.equal(afterHostHealth.status, 200);

    // 3. Disallowed CORS/PNA preflight returns 403 GW-4030 with ZERO Access-Control-Allow-* headers
    for (const origin of ['https://evil.example', 'null']) {
      const res = await fetch(`${baseUrl}/api/v1/gateway/status`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      assert.equal(res.status, 403);
      const errBody = (await res.json()) as { code: string };
      assert.equal(errBody.code, 'GW-4030');
      for (const [k] of res.headers.entries()) {
        assert.equal(
          k.toLowerCase().startsWith('access-control-allow-'),
          false,
          `Disallowed origin "${origin}" leaked header ${k}`,
        );
      }
    }

    // 4. Malformed JSON on pairing-code, connect, and phones/validate returns 400 GW-4003 (not 502)
    for (const route of [
      '/api/v1/gateway/pairing-code',
      '/api/v1/gateway/connect',
      '/api/v1/phones/validate',
    ]) {
      const badJsonRes = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400, `Expected 400 on ${route}`);
      const badJsonBody = (await badJsonRes.json()) as { code: string; retryable: boolean };
      assert.equal(badJsonBody.code, 'GW-4003');
      assert.equal(badJsonBody.retryable, false);
    }

    // Connect & mark ready so /stickers/send reaches upload validation + enqueue
    await fetch(`${baseUrl}/api/v1/gateway/connect`, {
      method: 'POST',
      headers: authHeaders,
    });
    mockAdapter.events.onReady?.({ phoneDigits: '5511988887777', pushName: 'Tester' });

    // 5. Reject single visual part > maxVisualUploadBytes (4096 > 1024) with 413 GW-4130
    const oversizedVisual = Buffer.concat([
      makeFakeWebpBuffer(),
      Buffer.alloc(4096, 0x00),
    ]);
    const bigVisualForm = new FormData();
    bigVisualForm.append('recipientPhone', '+5511999887766');
    bigVisualForm.append(
      'visual',
      new Blob([oversizedVisual], { type: 'image/webp' }),
      'big.webp',
    );
    const bigVisualRes = await fetch(`${baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: authHeaders,
      body: bigVisualForm,
    });
    assert.equal(bigVisualRes.status, 413);
    const bigVisualBody = (await bigVisualRes.json()) as { code: string };
    assert.equal(bigVisualBody.code, 'GW-4130');

    // 6. Reject single audio part > maxAudioUploadBytes (4096 > 1024) with 413 GW-4130
    const oversizedAudio = Buffer.concat([makeFakeOggBuffer(), Buffer.alloc(4096, 0x00)]);
    const bigAudioForm = new FormData();
    bigAudioForm.append('recipientPhone', '+5511999887766');
    bigAudioForm.append(
      'visual',
      new Blob([makeFakeWebpBuffer()], { type: 'image/webp' }),
      'sticker.webp',
    );
    bigAudioForm.append(
      'audio',
      new Blob([oversizedAudio], { type: 'audio/ogg' }),
      'big.ogg',
    );
    const bigAudioRes = await fetch(`${baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: authHeaders,
      body: bigAudioForm,
    });
    assert.equal(bigAudioRes.status, 413);
    const bigAudioBody = (await bigAudioRes.json()) as { code: string };
    assert.equal(bigAudioBody.code, 'GW-4130');

    // 7. Reject <script>alert(1)</script> (text/html) as visual with 400 GW-4002
    const xssForm = new FormData();
    xssForm.append('recipientPhone', '+5511999887766');
    xssForm.append(
      'visual',
      new Blob([Buffer.from('<script>alert(1)</script>', 'utf8')], { type: 'text/html' }),
      'xss.html',
    );
    const xssRes = await fetch(`${baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: authHeaders,
      body: xssForm,
    });
    assert.equal(xssRes.status, 400);
    const xssBody = (await xssRes.json()) as { code: string };
    assert.equal(xssBody.code, 'GW-4002');

    // 8. Reject garbage audio payload with 400 GW-4002
    const badAudioForm = new FormData();
    badAudioForm.append('recipientPhone', '+5511999887766');
    badAudioForm.append(
      'visual',
      new Blob([makeFakeWebpBuffer()], { type: 'image/webp' }),
      'sticker.webp',
    );
    badAudioForm.append(
      'audio',
      new Blob([Buffer.from('arbitrary-non-audio-bytes', 'utf8')], { type: 'audio/ogg' }),
      'bad.ogg',
    );
    const badAudioRes = await fetch(`${baseUrl}/api/v1/stickers/send`, {
      method: 'POST',
      headers: authHeaders,
      body: badAudioForm,
    });
    assert.equal(badAudioRes.status, 400);
    const badAudioBody = (await badAudioRes.json()) as { code: string };
    assert.equal(badAudioBody.code, 'GW-4002');
  } finally {
    await runtime.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
