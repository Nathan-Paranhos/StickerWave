import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadLocalGatewayConfig } from '../../src/config.js';
import { createLocalGatewayRuntime } from '../../src/http/server.js';
import {
  getLocalAuthSessionDir,
  type WhatsAppAdapterEvents,
  type WhatsAppWebAdapter,
} from '../../src/whatsapp/client-adapter.js';

class IsolatedMockAdapter implements WhatsAppWebAdapter {
  constructor(private readonly sessionUserDataDir: string) {}
  getSessionUserDataDir(): string {
    return this.sessionUserDataDir;
  }
  async initialize(events: WhatsAppAdapterEvents): Promise<void> {
    fs.mkdirSync(this.sessionUserDataDir, { recursive: true });
    fs.writeFileSync(path.join(this.sessionUserDataDir, 'marker.txt'), this.sessionUserDataDir);
    events.onReady?.({ phoneDigits: '5511911112222', pushName: 'Isolated' });
  }
  async requestPairingCode(): Promise<string> {
    return '1111-2222';
  }
  async cancelPairingCode(): Promise<void> {}
  async sendSticker() {
    return {
      stickerMessageId: 'msg-1',
      fallbackUsed: false,
      fallbackMode: 'none' as const,
      fallbackMessageId: null,
    };
  }
  async logout(): Promise<void> {}
  async destroy(): Promise<void> {}
}

test('Two distinct user gateways stay strictly isolated in LocalAuth directories and token/session auth', async () => {
  const testRunsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/test-runs');
  fs.mkdirSync(testRunsRoot, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(testRunsRoot, 'iso-'));
  const sharedAuthParent = path.join(tempRoot, 'wwebjs-auth');

  const cfgA = loadLocalGatewayConfig({
    cwd: tempRoot,
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      GATEWAY_TOKEN: 'swgw_user_a_token',
      SESSION_ID: 'sw_user_alpha',
      DATA_DIR: tempRoot,
      SESSION_DIR: sharedAuthParent,
    },
  });

  const cfgB = loadLocalGatewayConfig({
    cwd: tempRoot,
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      GATEWAY_TOKEN: 'swgw_user_b_token',
      SESSION_ID: 'sw_user_beta',
      DATA_DIR: tempRoot,
      SESSION_DIR: sharedAuthParent,
    },
  });

  const rtA = createLocalGatewayRuntime(cfgA, {
    adapterFactory: (cfg) => new IsolatedMockAdapter(getLocalAuthSessionDir(cfg.sessionDir, cfg.sessionId)),
  });
  const rtB = createLocalGatewayRuntime(cfgB, {
    adapterFactory: (cfg) => new IsolatedMockAdapter(getLocalAuthSessionDir(cfg.sessionDir, cfg.sessionId)),
  });

  const addrA = await rtA.start();
  const addrB = await rtB.start();
  const urlA = `http://${addrA.host}:${addrA.port}`;
  const urlB = `http://${addrB.host}:${addrB.port}`;

  try {
    // Connect both users
    const connA = await fetch(`${urlA}/api/v1/gateway/connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfgA.gatewayToken}`, 'X-Session-Id': cfgA.sessionId },
    });
    assert.equal(connA.status, 200);

    const connB = await fetch(`${urlB}/api/v1/gateway/connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfgB.gatewayToken}`, 'X-Session-Id': cfgB.sessionId },
    });
    assert.equal(connB.status, 200);

    const dirA = getLocalAuthSessionDir(sharedAuthParent, cfgA.sessionId);
    const dirB = getLocalAuthSessionDir(sharedAuthParent, cfgB.sessionId);
    assert.ok(fs.existsSync(path.join(dirA, 'marker.txt')));
    assert.ok(fs.existsSync(path.join(dirB, 'marker.txt')));

    // User A cannot access User B with User A's token
    const crossToken = await fetch(`${urlB}/api/v1/gateway/status`, {
      headers: { Authorization: `Bearer ${cfgA.gatewayToken}` },
    });
    assert.equal(crossToken.status, 401);

    // Even if User A's X-Session-Id is sent to User B (or mismatching X-Session-Id), reject 401
    const crossSession = await fetch(`${urlB}/api/v1/gateway/status`, {
      headers: {
        Authorization: `Bearer ${cfgB.gatewayToken}`,
        'X-Session-Id': cfgA.sessionId,
      },
    });
    assert.equal(crossSession.status, 401);

    // Disconnecting User A with clearSession removes only User A's session dir
    const discA = await fetch(`${urlA}/api/v1/gateway/disconnect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfgA.gatewayToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clearSession: true }),
    });
    assert.equal(discA.status, 200);
    assert.equal(fs.existsSync(dirA), false);
    assert.equal(fs.existsSync(dirB), true);
  } finally {
    await rtA.stop();
    await rtB.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
