import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  GATEWAY_ERROR_CODES,
  STICKER_LIMITS_PROFILE,
  type GatewayCapabilitiesResponse,
  type LocalGatewayErrorEnvelope,
  type LocalGatewayHealthResponse,
  type LocalGatewayPairingCodeResponse,
  type LocalGatewayReadyResponse,
} from '@stickerwave/contracts';
import { z } from 'zod';
import { loadLocalGatewayConfig, type LocalGatewayConfig } from '../config.js';
import { createLogger, type GatewayLogger } from '../logger.js';
import { LocalStickerSendService } from '../services/sticker-send-service.js';
import { validateAudioMedia, validateVisualMedia } from '../utils/media-validation.js';
import { validateRecipientPhone } from '../utils/phone.js';
import type { WhatsAppWebAdapterFactory } from '../whatsapp/client-adapter.js';
import {
  LocalGatewayDomainError,
  LocalGatewayManager,
} from '../whatsapp/local-gateway-manager.js';
import {
  applySecurityAndCorsHeaders,
  getClientIp,
  parseMultipartBody,
  readRawBody,
  SlidingWindowRateLimiter,
  verifyGatewayTokenAndSession,
} from './security.js';

const LOCAL_GATEWAY_VERSION = '1.0.0';

const pairingSchema = z
  .object({
    phoneNumber: z.string().min(4).max(32).optional(),
    phone: z.string().min(4).max(32).optional(),
  })
  .refine((data) => Boolean(data.phoneNumber || data.phone), {
    message: 'Informe phoneNumber.',
  });

const phoneValidateSchema = z
  .object({
    phoneNumber: z.string().min(1).max(32).optional(),
    phone: z.string().min(1).max(32).optional(),
    defaultCountry: z.enum(['BR', 'US']).optional(),
  })
  .refine((data) => Boolean(data.phoneNumber || data.phone), {
    message: 'Informe phoneNumber.',
  });

export interface LocalGatewayRuntime {
  config: LocalGatewayConfig;
  logger: GatewayLogger;
  gateway: LocalGatewayManager;
  sendService: LocalStickerSendService;
  server: http.Server;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, headOnly = false): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(headOnly ? undefined : payload);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  retryable = false,
): void {
  const envelope: LocalGatewayErrorEnvelope = {
    ok: false,
    code,
    message,
    retryable,
    error: {
      code,
      message,
    },
  };
  sendJson(res, statusCode, envelope);
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = 64 * 1024): Promise<T> {
  let raw: Buffer;
  try {
    raw = await readRawBody(req, maxBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('PAYLOAD_TOO_LARGE')) {
      throw new LocalGatewayDomainError(
        413,
        GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE,
        'Corpo JSON excedeu o limite máximo permitido.',
      );
    }
    throw err;
  }
  if (raw.byteLength === 0) return {} as T;
  try {
    return JSON.parse(raw.toString('utf8')) as T;
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new LocalGatewayDomainError(
        400,
        GATEWAY_ERROR_CODES.INVALID_COMPOSITION,
        'Corpo JSON inválido na requisição.',
      );
    }
    throw err;
  }
}

function normalizeApiPath(rawPathname: string): string {
  if (rawPathname.startsWith('/api/v1/')) return rawPathname;
  if (rawPathname.startsWith('/api/')) return `/api/v1/${rawPathname.slice('/api/'.length)}`;
  return rawPathname;
}

function writeSseEvent(res: ServerResponse, eventName: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function isCompleteLocalGatewayConfig(
  cfg: Partial<LocalGatewayConfig> | LocalGatewayConfig | undefined,
): cfg is LocalGatewayConfig {
  if (!cfg || typeof cfg !== 'object') return false;
  return (
    typeof cfg.nodeEnv === 'string' &&
    typeof cfg.host === 'string' &&
    typeof cfg.port === 'number' &&
    typeof cfg.gatewayToken === 'string' &&
    cfg.gatewayToken.trim().length > 0 &&
    typeof cfg.sessionId === 'string' &&
    cfg.sessionId.trim().length > 0 &&
    Array.isArray(cfg.allowedOrigins) &&
    typeof cfg.dataDir === 'string' &&
    typeof cfg.sessionDir === 'string' &&
    typeof cfg.webCacheDir === 'string' &&
    typeof cfg.headless === 'boolean' &&
    typeof cfg.noSandbox === 'boolean' &&
    typeof cfg.maxVisualUploadBytes === 'number' &&
    typeof cfg.maxAudioUploadBytes === 'number' &&
    typeof cfg.maxParallelJobs === 'number' &&
    typeof cfg.jobTimeoutMs === 'number' &&
    typeof cfg.rateLimitWindowMs === 'number' &&
    typeof cfg.rateLimitMaxRequests === 'number' &&
    typeof cfg.rateLimitSendPerPhonePerHour === 'number' &&
    typeof cfg.qrTtlMs === 'number' &&
    typeof cfg.logLevel === 'string'
  );
}

export function createLocalGatewayRuntime(
  customConfig?: Partial<LocalGatewayConfig> | LocalGatewayConfig,
  deps: {
    adapterFactory?: WhatsAppWebAdapterFactory;
    autoConnect?: boolean;
  } = {},
): LocalGatewayRuntime {
  const config: LocalGatewayConfig = isCompleteLocalGatewayConfig(customConfig)
    ? Object.freeze({ ...customConfig })
    : loadLocalGatewayConfig({ overrides: customConfig });

  const startedAt = Date.now();
  const logger = createLogger(config.logLevel);
  const gateway = new LocalGatewayManager(config, logger, deps.adapterFactory);
  const sendService = new LocalStickerSendService(config, gateway, logger, startedAt);
  const ipLimiter = new SlidingWindowRateLimiter(config.rateLimitWindowMs, config.rateLimitMaxRequests);

  const sseStreams = new Set<ServerResponse>();
  const sseIntervals = new Set<ReturnType<typeof setInterval>>();

  const server = http.createServer(async (req, res) => {
    try {
      const cors = applySecurityAndCorsHeaders(req, res, config);
      let reqUrl: URL;
      try {
        const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
        if (rawHost !== undefined) {
          new URL(`http://${rawHost}`);
        }
        reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        sendError(
          res,
          400,
          GATEWAY_ERROR_CODES.INVALID_COMPOSITION,
          'Requisição HTTP com cabeçalho Host ou URL inválido.',
        );
        return;
      }
      const pathname = normalizeApiPath(reqUrl.pathname);
      const method = (req.method || 'GET').toUpperCase();

    if (cors.origin && !cors.originAllowed) {
      sendError(
        res,
        403,
        GATEWAY_ERROR_CODES.FORBIDDEN_ORIGIN,
        'Origem não permitida pela política CORS do gateway local.',
      );
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathname === '/health') {
      const body: LocalGatewayHealthResponse = {
        ok: true,
        service: '@stickerwave/local-gateway',
        version: LOCAL_GATEWAY_VERSION,
        timestamp: new Date().toISOString(),
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      };
      sendJson(res, 200, body, method === 'HEAD');
      return;
    }

    if (method === 'GET' && pathname === '/ready') {
      const chromium = gateway.getChromiumDiagnostics();
      const snap = gateway.getSnapshot();
      const isAuthenticated = verifyGatewayTokenAndSession(req, config) === null;
      const reasons: string[] = [];
      if (!chromium.ready) {
        reasons.push(chromium.reason || 'Chromium/Chrome indisponível');
      }
      if (!snap.whatsappConnected) {
        reasons.push(`WhatsApp Web em estado ${snap.status}`);
      }

      const body: LocalGatewayReadyResponse = {
        ready: chromium.ready,
        engine: 'whatsapp-web.js',
        whatsappConnected: snap.whatsappConnected,
        status: snap.status,
        sessionConfigured: true,
        ...(isAuthenticated ? { sessionId: config.sessionId } : {}),
        chromiumReady: chromium.ready,
        chromiumSource: chromium.source,
        reasons,
      };
      sendJson(res, chromium.ready ? 200 : 503, body);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/capabilities') {
      const chromium = gateway.getChromiumDiagnostics();
      const body: GatewayCapabilitiesResponse = {
        engine: 'whatsapp-web.js',
        cloudMediaEnabled: false,
        whatsappBotEnabled: true,
        pairingCodeSupported: true,
        qrSupported: true,
        soundStickersEnabled: false,
        soundStickerEmbeddedSupported: false,
        soundStickerFallbackMode: 'sticker-plus-audio-or-mp4',
        chromiumRequired: true,
        chromiumDetected: chromium.ready,
        limitations: [
          'Requer Chromium/Chrome/Edge local via Puppeteer (~200-400 MB de RAM por sessão).',
          'whatsapp-web.js não suporta áudio embutido nativo (#134/#26) dentro de StickerMessage; quando há áudio, usa fallback figurinha WebP + áudio Ogg/Opus ou MP4 com som.',
          'Depende dos módulos internos do WhatsApp Web (web.whatsapp.com), sujeitos a alterações pela Meta.',
          'Navegadores móveis não executam Node.js + Chromium localmente; requer desktop ou VPS com túnel HTTPS.',
        ],
        ffmpegVersion: null,
        encoders: {
          libwebp: false,
          libopus: false,
          libx264: false,
        },
        baileysVersion: 'n/a (whatsapp-web.js)',
        protocolField26Supported: false,
        protocolMode: 'unsupported',
        limits: STICKER_LIMITS_PROFILE,
        maxParallelJobs: config.maxParallelJobs,
      };
      sendJson(res, 200, body);
      return;
    }

    const rateCheck = ipLimiter.consume(getClientIp(req));
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      sendError(
        res,
        429,
        GATEWAY_ERROR_CODES.RATE_LIMITED,
        'Muitas requisições ao gateway local. Aguarde alguns instantes.',
        true,
      );
      return;
    }

    // All /api/v1/gateway/*, /api/v1/phones/*, /api/v1/stickers/* routes require personal token (+ optional X-Session-Id check)
    const isProtectedApi =
      pathname.startsWith('/api/v1/gateway/') ||
      pathname.startsWith('/api/v1/phones/') ||
      pathname.startsWith('/api/v1/stickers/');

    if (!isProtectedApi) {
      sendError(res, 404, 'GW-4040', 'Endpoint não encontrado no Gateway Local.');
      return;
    }

    const authErr = verifyGatewayTokenAndSession(req, config);
    if (authErr) {
      sendError(res, authErr.statusCode, authErr.code, authErr.message);
      return;
    }

    // --- Gateway lifecycle & status routes ---
    if (method === 'GET' && pathname === '/api/v1/gateway/status') {
      sendJson(res, 200, { ok: true, snapshot: gateway.getSnapshot() });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/gateway/qr') {
      const snap = gateway.getSnapshot();
      sendJson(res, 200, {
        ok: true,
        qrCodeDataUrl: snap.qrCodeDataUrl,
        qrGeneration: snap.qrGeneration,
        qrExpiresAt: snap.qrExpiresAt,
        status: snap.status,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/gateway/connect') {
      try {
        const body = await readJsonBody<{ forceNewQr?: boolean }>(req);
        const snapshot = await gateway.connect(Boolean(body.forceNewQr));
        sendJson(res, 200, { ok: true, snapshot });
      } catch (err) {
        if (err instanceof LocalGatewayDomainError) {
          sendError(res, err.statusCode, err.code, err.message, err.retryable);
          return;
        }
        sendError(
          res,
          500,
          GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
          err instanceof Error ? err.message : 'Falha ao iniciar conexão do WhatsApp Web.',
          true,
        );
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/gateway/pairing-code') {
      try {
        const raw = await readJsonBody(req);
        const parsed = pairingSchema.parse(raw);
        const phoneInput = (parsed.phoneNumber || parsed.phone || '').trim();
        const result = await gateway.requestPairingCode(phoneInput);
        const responseBody: LocalGatewayPairingCodeResponse = {
          ok: true,
          pairingCode: result.pairingCode,
          phoneMasked: result.phoneMasked,
          snapshot: result.snapshot,
        };
        sendJson(res, 200, responseBody);
      } catch (err) {
        if (err instanceof LocalGatewayDomainError) {
          sendError(res, err.statusCode, err.code, err.message, err.retryable);
          return;
        }
        if (err instanceof z.ZodError) {
          sendError(
            res,
            400,
            GATEWAY_ERROR_CODES.INVALID_PHONE,
            'Informe um número de telefone válido para gerar o código de pareamento.',
          );
          return;
        }
        sendError(
          res,
          502,
          GATEWAY_ERROR_CODES.PAIRING_CODE_FAILED,
          err instanceof Error ? err.message : 'Falha ao gerar código de pareamento.',
          true,
        );
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/gateway/reconnect') {
      try {
        const snapshot = await gateway.reconnect();
        sendJson(res, 200, { ok: true, snapshot });
      } catch (err) {
        if (err instanceof LocalGatewayDomainError) {
          sendError(res, err.statusCode, err.code, err.message, err.retryable);
          return;
        }
        sendError(
          res,
          500,
          GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
          err instanceof Error ? err.message : 'Falha ao reconectar gateway local.',
          true,
        );
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/gateway/disconnect') {
      try {
        const body = await readJsonBody<{ clearSession?: boolean }>(req);
        const snapshot = await gateway.disconnect(Boolean(body.clearSession));
        sendJson(res, 200, { ok: true, snapshot });
      } catch (err) {
        if (err instanceof LocalGatewayDomainError) {
          sendError(res, err.statusCode, err.code, err.message, err.retryable);
          return;
        }
        sendError(
          res,
          500,
          GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
          err instanceof Error ? err.message : 'Falha ao desconectar gateway local.',
        );
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/gateway/jobs') {
      const limit = Number(reqUrl.searchParams.get('limit') || 30);
      sendJson(res, 200, { ok: true, jobs: sendService.listRecentJobs(limit) });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/gateway/metrics') {
      const metrics = sendService.getMetrics();
      sendJson(res, 200, { ok: true, ...metrics, metrics });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/gateway/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      sseStreams.add(res);

      writeSseEvent(res, 'snapshot', {
        type: 'snapshot',
        snapshot: gateway.getSnapshot(),
        timestamp: new Date().toISOString(),
      });

      const unsubGateway = gateway.subscribe((evt) => {
        writeSseEvent(res, evt.type, evt);
      });
      const unsubJobs = sendService.subscribeAll((evt) => {
        writeSseEvent(res, 'job', evt);
      });

      const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        res.write(': ping\n\n');
      }, 15_000);
      sseIntervals.add(heartbeat);

      req.on('close', () => {
        clearInterval(heartbeat);
        sseIntervals.delete(heartbeat);
        sseStreams.delete(res);
        unsubGateway();
        unsubJobs();
      });
      return;
    }

    // --- Phone Validation ---
    if (method === 'POST' && pathname === '/api/v1/phones/validate') {
      try {
        const parsed = phoneValidateSchema.parse(await readJsonBody(req));
        const rawPhone = (parsed.phoneNumber || parsed.phone || '').trim();
        const validation = validateRecipientPhone(rawPhone, parsed.defaultCountry ?? 'BR');
        sendJson(res, 200, { ok: validation.valid, ...validation });
      } catch (err) {
        if (err instanceof LocalGatewayDomainError) {
          sendError(res, err.statusCode, err.code, err.message, err.retryable);
          return;
        }
        sendError(res, 400, GATEWAY_ERROR_CODES.INVALID_PHONE, 'Dados de telefone inválidos.');
      }
      return;
    }

    // --- Sticker Send & Job Inspection ---
    if (method === 'POST' && pathname === '/api/v1/stickers/send') {
      const contentType = String(req.headers['content-type'] || '');
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        sendError(
          res,
          415,
          GATEWAY_ERROR_CODES.INVALID_MEDIA,
          'Envie a composição via multipart/form-data.',
        );
        return;
      }

      try {
        const maxMultipartBytes = config.maxVisualUploadBytes + config.maxAudioUploadBytes + 512 * 1024;
        const rawBody = await readRawBody(req, maxMultipartBytes);
        const { fields, files } = parseMultipartBody(rawBody, contentType);

        if (fields.visualUrl || fields.audioUrl) {
          sendError(
            res,
            400,
            GATEWAY_ERROR_CODES.INVALID_MEDIA,
            'URLs externas não são aceitas diretamente pelo gateway local; envie os bytes da mídia.',
          );
          return;
        }

        const visualPart = files.visual ?? files.webp;
        if (!visualPart || visualPart.data.byteLength === 0) {
          sendError(
            res,
            400,
            GATEWAY_ERROR_CODES.INVALID_MEDIA,
            'Arquivo visual obrigatório ausente (campo "visual" ou "webp").',
          );
          return;
        }

        if (visualPart.data.byteLength > config.maxVisualUploadBytes) {
          sendError(
            res,
            413,
            GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE,
            `Arquivo visual excedeu o limite máximo de ${config.maxVisualUploadBytes} bytes.`,
          );
          return;
        }

        const visualCheck = validateVisualMedia(visualPart.data, visualPart.contentType);
        if (!visualCheck.valid) {
          sendError(res, 400, GATEWAY_ERROR_CODES.INVALID_MEDIA, visualCheck.reason);
          return;
        }

        const audioPart = files.audio ?? files.mp4 ?? null;
        let normalizedAudioMime: string | null = audioPart?.contentType ?? null;
        if (audioPart && audioPart.data.byteLength > 0) {
          if (audioPart.data.byteLength > config.maxAudioUploadBytes) {
            sendError(
              res,
              413,
              GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE,
              `Arquivo de áudio/MP4 excedeu o limite máximo de ${config.maxAudioUploadBytes} bytes.`,
            );
            return;
          }

          const audioCheck = validateAudioMedia(audioPart.data, audioPart.contentType);
          if (!audioCheck.valid) {
            sendError(res, 400, GATEWAY_ERROR_CODES.INVALID_MEDIA, audioCheck.reason);
            return;
          }
          normalizedAudioMime = audioCheck.detectedMime;
        }

        const headerIdemp =
          (typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()) ||
          fields.idempotencyKey?.trim() ||
          undefined;

        const emojis = fields.emojis
          ? fields.emojis
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

        const { job, deduplicated } = sendService.enqueue({
          idempotencyKey: headerIdemp,
          recipientPhone: (fields.recipientPhone || '').trim(),
          visualBytes: visualPart.data,
          visualMime: visualCheck.detectedMime,
          visualName: visualPart.filename,
          audioBytes: audioPart?.data ?? null,
          audioMime: normalizedAudioMime,
          audioName: audioPart?.filename ?? null,
          title: fields.title || fields.packName,
          author: fields.author || fields.packPublisher,
          emojis,
        });

        sendJson(res, deduplicated ? 200 : 202, { ok: true, deduplicated, job });
      } catch (err) {
        if (err instanceof LocalGatewayDomainError) {
          sendError(res, err.statusCode, err.code, err.message, err.retryable);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('PAYLOAD_TOO_LARGE')) {
          sendError(
            res,
            413,
            GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE,
            'Payload de mídia excedeu o limite máximo permitido.',
          );
          return;
        }
        sendError(
          res,
          400,
          GATEWAY_ERROR_CODES.INVALID_COMPOSITION,
          `Erro na validação do envio: ${msg}`,
        );
      }
      return;
    }

    const jobStatusMatch = pathname.match(/^\/api\/v1\/stickers\/jobs\/([0-9a-f-]+)$/i);
    if (method === 'GET' && jobStatusMatch) {
      const job = sendService.getJob(jobStatusMatch[1]!);
      if (!job) {
        sendError(res, 404, GATEWAY_ERROR_CODES.JOB_NOT_FOUND, 'Job não encontrado.');
        return;
      }
      sendJson(res, 200, { ok: true, ...job, job });
      return;
    }

    sendError(res, 404, 'GW-4040', 'Endpoint não encontrado no Gateway Local.');
    } catch (err) {
      logger.error('Erro inesperado ao processar requisição HTTP no Gateway Local.', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendError(res, 500, 'GW-5000', 'Erro interno inesperado no Gateway Local.');
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  return {
    config,
    logger,
    gateway,
    sendService,
    server,
    async start() {
      await new Promise<void>((resolve) => {
        server.listen(config.port, config.host, () => resolve());
      });
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : config.port;
      const chromium = gateway.getChromiumDiagnostics();
      logger.info('StickerWave Local Gateway listening.', {
        host: config.host,
        port: actualPort,
        sessionId: config.sessionId,
        chromiumReady: chromium.ready,
        chromiumSource: chromium.source,
      });

      if (deps.autoConnect) {
        await gateway.connect(false);
      }

      return { host: config.host, port: actualPort };
    },
    async stop() {
      await gateway.shutdown();
      for (const timer of sseIntervals) clearInterval(timer);
      sseIntervals.clear();
      for (const stream of sseStreams) {
        try {
          stream.end();
        } catch {
          // ignore
        }
      }
      sseStreams.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
