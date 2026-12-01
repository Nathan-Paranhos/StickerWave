import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LocalGatewayConfigError,
  loadLocalGatewayConfig,
} from '../../src/config.js';

const TEST_DATA_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/test-runs');

function withTempDir(fn: (dir: string) => void): void {
  fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TEST_DATA_ROOT, 'cfg-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('loadLocalGatewayConfig respects precedence CLI -> JSON -> .env -> env', () => {
  withTempDir((dir) => {
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      [
        'GATEWAY_TOKEN=swgw_from_dotenv',
        'SESSION_ID=sess_dotenv_1234',
        'PORT=3100',
        'HOST=127.0.0.1',
      ].join('\n'),
    );

    const jsonPath = path.join(dir, 'gateway.config.json');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        version: 1,
        userId: 'user-123',
        sessionId: 'sess_json_5678',
        gatewayToken: 'swgw_from_json',
        host: '127.0.0.1',
        port: 3200,
        cloudMediaUrl: 'https://stickerwave.onrender.com/',
        allowedOrigins: ['https://stickerwave.netlify.app', 'http://localhost:*'],
      }),
    );

    const cfg = loadLocalGatewayConfig({
      cwd: dir,
      env: {
        GATEWAY_TOKEN: 'swgw_from_env',
        SESSION_ID: 'sess_env_0000',
        PORT: '3002',
      },
      argv: ['--config', jsonPath, '--port', '3305', '--host', '0.0.0.0'],
    });

    assert.equal(cfg.gatewayToken, 'swgw_from_json');
    assert.equal(cfg.sessionId, 'sess_json_5678');
    assert.equal(cfg.port, 3305);
    assert.equal(cfg.host, '0.0.0.0');
    assert.equal(cfg.cloudMediaUrl, 'https://stickerwave.onrender.com');
    assert.equal(cfg.userId, 'user-123');
    assert.equal(cfg.sessionDir, path.join(dir, 'data', 'wwebjs-auth'));
  });
});

test('loadLocalGatewayConfig loads STICKERWAVE_GATEWAY_CONFIG from env', () => {
  withTempDir((dir) => {
    const jsonPath = path.join(dir, 'bundle.json');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        sessionId: 'sw_u_abc123',
        gatewayToken: 'swgw_bundle_secret_token',
        port: 3444,
      }),
    );

    const cfg = loadLocalGatewayConfig({
      cwd: dir,
      env: {
        STICKERWAVE_GATEWAY_CONFIG: jsonPath,
      },
    });

    assert.equal(cfg.sessionId, 'sw_u_abc123');
    assert.equal(cfg.gatewayToken, 'swgw_bundle_secret_token');
    assert.equal(cfg.port, 3444);
  });
});

test('loadLocalGatewayConfig rejects missing GATEWAY_TOKEN and invalid SESSION_ID', () => {
  withTempDir((dir) => {
    assert.throws(
      () => loadLocalGatewayConfig({ cwd: dir, env: { SESSION_ID: 'valid_sess' } }),
      LocalGatewayConfigError,
    );

    assert.throws(
      () =>
        loadLocalGatewayConfig({
          cwd: dir,
          env: { GATEWAY_TOKEN: 'swgw_ok_token', SESSION_ID: '../bad' },
        }),
      LocalGatewayConfigError,
    );

    assert.throws(
      () =>
        loadLocalGatewayConfig({
          cwd: dir,
          env: { GATEWAY_TOKEN: 'swgw_ok_token', SESSION_ID: 'ab' },
        }),
      LocalGatewayConfigError,
    );
  });
});

test('loadLocalGatewayConfig honors all options.overrides fields and strips UTF-8 BOM', () => {
  withTempDir((dir) => {
    const jsonPath = path.join(dir, 'bom-config.json');
    const bomPayload =
      '\uFEFF' +
      JSON.stringify({
        sessionId: 'sw_bom_01',
        gatewayToken: 'swgw_bom_token',
        port: 3999,
      });
    fs.writeFileSync(jsonPath, bomPayload, 'utf8');

    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, '\uFEFFPORT=3888\nLOG_LEVEL=warn\n', 'utf8');

    const cfg = loadLocalGatewayConfig({
      cwd: dir,
      configPath: jsonPath,
      overrides: {
        port: 0,
        host: '127.0.0.1',
        maxVisualUploadBytes: 4096,
        maxAudioUploadBytes: 2048,
        maxParallelJobs: 3,
        rateLimitMaxRequests: 50,
        logLevel: 'silent',
        userId: 'user_override_1',
      },
    });

    assert.equal(cfg.sessionId, 'sw_bom_01');
    assert.equal(cfg.gatewayToken, 'swgw_bom_token');
    assert.equal(cfg.port, 0);
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.maxVisualUploadBytes, 4096);
    assert.equal(cfg.maxAudioUploadBytes, 2048);
    assert.equal(cfg.maxParallelJobs, 3);
    assert.equal(cfg.rateLimitMaxRequests, 50);
    assert.equal(cfg.logLevel, 'silent');
    assert.equal(cfg.userId, 'user_override_1');
  });
});
