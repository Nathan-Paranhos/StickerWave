import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { DEFAULT_ALLOWED_ORIGINS, type LocalGatewayConfig } from '../../src/config.js';
import {
  applySecurityAndCorsHeaders,
  isOriginAllowed,
  timingSafeEqualStrings,
  verifyGatewayTokenAndSession,
} from '../../src/http/security.js';

const mockConfig: LocalGatewayConfig = {
  nodeEnv: 'test',
  host: '127.0.0.1',
  port: 3002,
  gatewayToken: 'swgw_secret_token_alpha',
  sessionId: 'sw_user_alpha_1',
  userId: 'user-alpha',
  cloudMediaUrl: null,
  allowedOrigins: DEFAULT_ALLOWED_ORIGINS,
  dataDir: './data',
  sessionDir: './data/wwebjs-auth',
  webCacheDir: './data/wwebjs-cache',
  chromeExecutablePath: null,
  headless: true,
  noSandbox: false,
  maxVisualUploadBytes: 25 * 1024 * 1024,
  maxAudioUploadBytes: 20 * 1024 * 1024,
  maxParallelJobs: 2,
  jobTimeoutMs: 90_000,
  rateLimitWindowMs: 60_000,
  rateLimitMaxRequests: 120,
  rateLimitSendPerPhonePerHour: 30,
  qrTtlMs: 45_000,
  logLevel: 'silent',
  configSourcePath: null,
};

function makeReq(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

test('timingSafeEqualStrings compares equal and unequal lengths accurately', () => {
  assert.equal(timingSafeEqualStrings('abc123', 'abc123'), true);
  assert.equal(timingSafeEqualStrings('abc123', 'abc124'), false);
  assert.equal(timingSafeEqualStrings('abc123', 'abc12'), false);
  assert.equal(timingSafeEqualStrings('', 'a'), false);
});

test('verifyGatewayTokenAndSession accepts Bearer or X-Gateway-Token and validates X-Session-Id', () => {
  assert.equal(
    verifyGatewayTokenAndSession(
      makeReq({ authorization: 'Bearer swgw_secret_token_alpha' }),
      mockConfig,
    ),
    null,
  );

  assert.equal(
    verifyGatewayTokenAndSession(
      makeReq({
        'x-gateway-token': 'swgw_secret_token_alpha',
        'x-session-id': 'sw_user_alpha_1',
      }),
      mockConfig,
    ),
    null,
  );

  const badToken = verifyGatewayTokenAndSession(
    makeReq({ authorization: 'Bearer wrong' }),
    mockConfig,
  );
  assert.equal(badToken?.statusCode, 401);
  assert.equal(badToken?.code, 'GW-4010');

  const badSession = verifyGatewayTokenAndSession(
    makeReq({
      authorization: 'Bearer swgw_secret_token_alpha',
      'x-session-id': 'sw_user_beta_2',
    }),
    mockConfig,
  );
  assert.equal(badSession?.statusCode, 401);
  assert.equal(badSession?.code, 'GW-4011');
});

test('isOriginAllowed handles exact matches and loopback wildcard ports safely', () => {
  assert.equal(isOriginAllowed('https://stickerwave.netlify.app', DEFAULT_ALLOWED_ORIGINS), true);
  assert.equal(isOriginAllowed('http://localhost:5173', DEFAULT_ALLOWED_ORIGINS), true);
  assert.equal(isOriginAllowed('http://localhost:9999', DEFAULT_ALLOWED_ORIGINS), true);
  assert.equal(isOriginAllowed('http://127.0.0.1:4173', DEFAULT_ALLOWED_ORIGINS), true);
  assert.equal(isOriginAllowed('http://localhost.evil.com:5173', DEFAULT_ALLOWED_ORIGINS), false);
  assert.equal(isOriginAllowed('https://evil.example.com', DEFAULT_ALLOWED_ORIGINS), false);
});

test('applySecurityAndCorsHeaders sets Chrome PNA and CORS headers on responses', () => {
  const headers = new Map<string, string>();
  const res = {
    setHeader(k: string, v: string) {
      headers.set(k.toLowerCase(), v);
    },
  } as unknown as ServerResponse;

  const result = applySecurityAndCorsHeaders(
    makeReq({ origin: 'https://stickerwave.netlify.app' }),
    res,
    mockConfig,
  );

  assert.equal(result.originAllowed, true);
  assert.equal(headers.get('access-control-allow-origin'), 'https://stickerwave.netlify.app');
  assert.equal(headers.get('access-control-allow-private-network'), 'true');
  assert.match(headers.get('access-control-allow-methods') || '', /PUT/);
  assert.match(headers.get('access-control-allow-headers') || '', /X-Session-Id/);
});

test('applySecurityAndCorsHeaders suppresses all Access-Control-Allow-* headers for disallowed origins', () => {
  for (const origin of ['https://evil.example', 'null', 'http://localhost.evil.com:5173', '']) {
    const headers = new Map<string, string>();
    const res = {
      setHeader(k: string, v: string) {
        headers.set(k.toLowerCase(), v);
      },
    } as unknown as ServerResponse;

    const result = applySecurityAndCorsHeaders(
      makeReq({ origin }),
      res,
      mockConfig,
    );

    assert.equal(result.originAllowed, false, `Expected disallowed origin for "${origin}"`);
    assert.equal(headers.get('access-control-allow-origin'), undefined);
    assert.equal(headers.get('access-control-allow-private-network'), undefined);
    assert.equal(headers.get('access-control-allow-methods'), undefined);
    assert.equal(headers.get('access-control-allow-headers'), undefined);
    assert.equal(headers.get('access-control-max-age'), undefined);
    assert.equal(headers.get('vary'), 'Origin');
  }
});
