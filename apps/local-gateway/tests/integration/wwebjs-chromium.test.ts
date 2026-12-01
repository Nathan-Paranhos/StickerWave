import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pkg from 'whatsapp-web.js';
import type { LocalGatewayStatusSnapshot } from '@stickerwave/contracts';
import { detectChromiumExecutable } from '../../src/browser/chromium-detector.js';
import { loadLocalGatewayConfig } from '../../src/config.js';
import { createLocalGatewayRuntime } from '../../src/http/server.js';
import { createLogger } from '../../src/logger.js';
import {
  RealWhatsAppWebAdapter,
  getLocalAuthSessionDir,
} from '../../src/whatsapp/client-adapter.js';
import { removeDirectoryWithRetry } from '../../src/whatsapp/local-gateway-manager.js';

const { MessageMedia } = pkg;

function expectedJunctionPathFor(sessionUserDataDir: string): string {
  const hash = crypto
    .createHash('sha1')
    .update(sessionUserDataDir)
    .digest('hex')
    .slice(0, 10);
  return path.join(os.tmpdir(), `swgw-${hash}`);
}

test(
  'RealWhatsAppWebAdapter.initialize() reaches QR_RECEIVED with LocalAuth and cleans up on Windows destroy()',
  { skip: process.env.SKIP_CHROMIUM_TEST === '1', timeout: 90_000 },
  async () => {
    const chromium = detectChromiumExecutable();
    assert.equal(
      chromium.ready,
      true,
      `Chromium deve estar disponível para o teste real: ${chromium.reason ?? 'desconhecido'}`,
    );
    assert.ok(chromium.executablePath);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swgw-wwebjs-real-'));
    const sessionId = 'sw_real_launch_test';
    const config = loadLocalGatewayConfig({
      cwd: tempRoot,
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        GATEWAY_TOKEN: 'swgw_real_wwebjs_token',
        SESSION_ID: sessionId,
        DATA_DIR: path.join(tempRoot, 'data'),
        HEADLESS: 'true',
      },
    });
    const expectedSessionDir = getLocalAuthSessionDir(config.sessionDir, sessionId);
    const adapter = new RealWhatsAppWebAdapter(config, createLogger('silent'));

    try {
      // Verify MessageMedia construction with real whatsapp-web.js class
      const fakeWebp = Buffer.from(
        '524946461000000057454250565038200400000000000000',
        'hex',
      );
      const media = new MessageMedia(
        'image/webp',
        fakeWebp.toString('base64'),
        'sticker.webp',
        fakeWebp.byteLength,
      );
      assert.equal(media.mimetype, 'image/webp');
      assert.equal(media.filename, 'sticker.webp');

      let receivedQr: string | null = null;
      let resolveQr!: (qr: string) => void;
      const qrPromise = new Promise<string>((resolve) => {
        resolveQr = resolve;
      });

      await adapter.initialize(
        {
          onQr: (qr) => {
            if (!receivedQr) {
              receivedQr = qr;
              resolveQr(qr);
            }
          },
        },
        chromium.executablePath,
      );

      let qrTimer: ReturnType<typeof setTimeout> | null = null;
      const qr = await Promise.race([
        qrPromise,
        new Promise<string>((_, reject) => {
          qrTimer = setTimeout(
            () => reject(new Error('QR_RECEIVED não foi emitido após initialize()')),
            25_000,
          );
        }),
      ]).finally(() => {
        if (qrTimer) clearTimeout(qrTimer);
      });

      assert.ok(qr && qr.length > 20, 'QR_RECEIVED deve conter payload válido do WhatsApp Web');
      assert.equal(
        fs.existsSync(expectedSessionDir),
        true,
        'LocalAuth deve criar session-<sessionId>',
      );

      await adapter.destroy();
      await removeDirectoryWithRetry(expectedSessionDir);
      assert.equal(fs.existsSync(expectedSessionDir), false);
    } finally {
      await adapter.destroy().catch(() => undefined);
      await removeDirectoryWithRetry(tempRoot).catch(() => undefined);
    }
  },
);

test(
  'POST /api/v1/gateway/connect with real RealWhatsAppWebAdapter reaches WAITING_QR and emits qrCodeDataUrl',
  { skip: process.env.SKIP_CHROMIUM_TEST === '1', timeout: 90_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swgw-wwebjs-http-'));

    const runtime = createLocalGatewayRuntime({
      port: 0,
      host: '127.0.0.1',
      gatewayToken: 'swgw_real_connect_tok',
      sessionId: 'sw_real_connect_01',
      dataDir: path.join(tempRoot, 'data'),
      headless: true,
      logLevel: 'silent',
    });

    const { host, port } = await runtime.start();
    const baseUrl = `http://${host}:${port}`;

    try {
      const res = await fetch(`${baseUrl}/api/v1/gateway/connect`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer swgw_real_connect_tok',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ forceNewQr: false }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; snapshot: LocalGatewayStatusSnapshot };
      assert.equal(body.ok, true);
      assert.equal(body.snapshot.status, 'WAITING_QR');
      assert.match(body.snapshot.qrCodeDataUrl || '', /^data:image\/png;base64,/);
    } finally {
      await runtime.stop();
      await removeDirectoryWithRetry(tempRoot).catch(() => undefined);
    }
  },
);

test(
  'Lifecycle stress regression (3 iterations, >130-char sessionDir): connect -> disconnect(keep) -> connect -> reconnect -> disconnect(clear) has zero Chrome teardown or lockfile races',
  { skip: process.env.SKIP_CHROMIUM_TEST === '1', timeout: 300_000 },
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swgw-lifecycle-stress-'));
    const deepDataDir = path.join(
      tempRoot,
      'nested-windows-long-path-segment-alpha-0123456789abcdef',
      'nested-windows-long-path-segment-beta-0123456789abcdef',
      'nested-windows-long-path-segment-gamma-0123456789abcdef',
      'gateway-data',
    );
    const sessionId = 'sw_lifecycle_stress_01';
    const token = 'swgw_real_lifecycle_stress_tok';

    const runtime = createLocalGatewayRuntime({
      port: 0,
      host: '127.0.0.1',
      gatewayToken: token,
      sessionId,
      dataDir: deepDataDir,
      headless: true,
      logLevel: 'silent',
    });

    assert.ok(
      runtime.config.sessionDir.length > 130,
      `sessionDir deve exceder 130 caracteres para exercitar junction NTFS no Windows (atual: ${runtime.config.sessionDir.length})`,
    );

    const sessionUserDataDir = getLocalAuthSessionDir(runtime.config.sessionDir, sessionId);
    const junctionPath = expectedJunctionPathFor(sessionUserDataDir);
    const { host, port } = await runtime.start();
    const baseUrl = `http://${host}:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    try {
      for (let iteration = 1; iteration <= 3; iteration++) {
        // 1. Initial connect -> 200 WAITING_QR + qrCodeDataUrl
        const connect1Res = await fetch(`${baseUrl}/api/v1/gateway/connect`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ forceNewQr: false }),
        });
        const connect1Body = (await connect1Res.json()) as {
          ok: boolean;
          snapshot?: LocalGatewayStatusSnapshot;
          message?: string;
        };
        assert.equal(
          connect1Res.status,
          200,
          `Iteração ${iteration} connect_1 falhou (${connect1Res.status}): ${connect1Body.message ?? ''}`,
        );
        assert.equal(connect1Body.ok, true);
        assert.equal(connect1Body.snapshot?.status, 'WAITING_QR');
        assert.match(connect1Body.snapshot?.qrCodeDataUrl || '', /^data:image\/png;base64,/);

        if (process.platform === 'win32') {
          assert.equal(
            fs.lstatSync(junctionPath).isSymbolicLink(),
            true,
            `Iteração ${iteration}: junction NTFS esperada em ${junctionPath}`,
          );
        }

        // 2. Disconnect keeping session -> 200 DISCONNECTED, junction removed, session-<id> intact
        const discKeepRes = await fetch(`${baseUrl}/api/v1/gateway/disconnect`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ clearSession: false }),
        });
        const discKeepBody = (await discKeepRes.json()) as {
          ok: boolean;
          snapshot?: LocalGatewayStatusSnapshot;
          message?: string;
        };
        assert.equal(
          discKeepRes.status,
          200,
          `Iteração ${iteration} disconnect(keep) falhou: ${discKeepBody.message ?? ''}`,
        );
        assert.equal(discKeepBody.ok, true);
        assert.equal(discKeepBody.snapshot?.status, 'DISCONNECTED');
        if (process.platform === 'win32') {
          assert.equal(
            fs.existsSync(junctionPath),
            false,
            `Iteração ${iteration}: junction ${junctionPath} deve ser removida no disconnect(keep)`,
          );
        }
        assert.equal(
          fs.existsSync(sessionUserDataDir),
          true,
          `Iteração ${iteration}: session-<sessionId> deve permanecer intacta após disconnect(keep)`,
        );

        // 3. Immediately connect again -> 200 WAITING_QR (no "The browser is already running")
        const connect2Res = await fetch(`${baseUrl}/api/v1/gateway/connect`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ forceNewQr: false }),
        });
        const connect2Body = (await connect2Res.json()) as {
          ok: boolean;
          snapshot?: LocalGatewayStatusSnapshot;
          message?: string;
        };
        assert.equal(
          connect2Res.status,
          200,
          `Iteração ${iteration} connect_2 imediato falhou (${connect2Res.status}): ${connect2Body.message ?? ''}`,
        );
        assert.equal(connect2Body.ok, true);
        assert.equal(connect2Body.snapshot?.status, 'WAITING_QR');
        assert.match(connect2Body.snapshot?.qrCodeDataUrl || '', /^data:image\/png;base64,/);

        // 4. Immediately reconnect -> 200 WAITING_QR
        const reconnectRes = await fetch(`${baseUrl}/api/v1/gateway/reconnect`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        const reconnectBody = (await reconnectRes.json()) as {
          ok: boolean;
          snapshot?: LocalGatewayStatusSnapshot;
          message?: string;
        };
        assert.equal(
          reconnectRes.status,
          200,
          `Iteração ${iteration} reconnect imediato falhou (${reconnectRes.status}): ${reconnectBody.message ?? ''}`,
        );
        assert.equal(reconnectBody.ok, true);
        assert.equal(reconnectBody.snapshot?.status, 'WAITING_QR');
        assert.match(reconnectBody.snapshot?.qrCodeDataUrl || '', /^data:image\/png;base64,/);

        // 5. Immediately disconnect({ clearSession: true }) -> 200 LOGGED_OUT, junction & session deleted cleanly (no EBUSY)
        const discClearRes = await fetch(`${baseUrl}/api/v1/gateway/disconnect`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ clearSession: true }),
        });
        const discClearBody = (await discClearRes.json()) as {
          ok: boolean;
          snapshot?: LocalGatewayStatusSnapshot;
          message?: string;
        };
        assert.equal(
          discClearRes.status,
          200,
          `Iteração ${iteration} disconnect(clear) falhou (${discClearRes.status}): ${discClearBody.message ?? ''}`,
        );
        assert.equal(discClearBody.ok, true);
        assert.equal(discClearBody.snapshot?.status, 'LOGGED_OUT');
        if (process.platform === 'win32') {
          assert.equal(
            fs.existsSync(junctionPath),
            false,
            `Iteração ${iteration}: junction ${junctionPath} deve ser removida no disconnect(clear)`,
          );
        }
        assert.equal(
          fs.existsSync(sessionUserDataDir),
          false,
          `Iteração ${iteration}: session-<sessionId> deve ser removida após disconnect(clear)`,
        );
      }
    } finally {
      await runtime.stop();
      await removeDirectoryWithRetry(tempRoot).catch(() => undefined);
    }
  },
);
