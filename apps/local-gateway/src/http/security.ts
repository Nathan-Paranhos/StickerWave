import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GATEWAY_ERROR_CODES } from '@stickerwave/contracts';
import type { LocalGatewayConfig } from '../config.js';

export interface HttpAuthError {
  statusCode: number;
  code: string;
  message: string;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function extractGatewayToken(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const direct = req.headers['x-gateway-token'];
  if (typeof direct === 'string') {
    return direct.trim();
  }
  return '';
}

export function extractSessionIdHeader(req: IncomingMessage): string | null {
  const raw = req.headers['x-session-id'];
  if (raw === undefined) return null;
  if (Array.isArray(raw)) return raw[0]?.trim() ?? '';
  return raw.trim();
}

export function verifyGatewayTokenAndSession(
  req: IncomingMessage,
  config: LocalGatewayConfig,
): HttpAuthError | null {
  const providedToken = extractGatewayToken(req);
  if (!providedToken || !timingSafeEqualStrings(providedToken, config.gatewayToken)) {
    return {
      statusCode: 401,
      code: GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY,
      message: 'Token de acesso ao gateway local ausente ou inválido.',
    };
  }

  const providedSession = extractSessionIdHeader(req);
  if (providedSession !== null) {
    if (!providedSession || !timingSafeEqualStrings(providedSession, config.sessionId)) {
      return {
        statusCode: 401,
        code: GATEWAY_ERROR_CODES.INVALID_SESSION,
        message: 'X-Session-Id não corresponde à sessão isolada deste gateway local.',
      };
    }
  }

  return null;
}

export function isOriginAllowed(originHeader: string, allowedOrigins: readonly string[]): boolean {
  if (!originHeader) return false;
  if (allowedOrigins.includes('*') || allowedOrigins.includes(originHeader)) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  // Reject origins with unexpected paths/userinfo
  if (parsedOrigin.origin !== originHeader) {
    return false;
  }

  for (const pattern of allowedOrigins) {
    if (pattern.endsWith(':*')) {
      const basePattern = pattern.slice(0, -2);
      try {
        const parsedPattern = new URL(basePattern);
        if (
          parsedOrigin.protocol === parsedPattern.protocol &&
          parsedOrigin.hostname === parsedPattern.hostname
        ) {
          return true;
        }
      } catch {
        // ignore invalid pattern
      }
    }
  }

  return false;
}

export function applySecurityAndCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  config: LocalGatewayConfig,
): { originAllowed: boolean; origin: string | null } {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');

  const hasOriginHeader = typeof req.headers.origin === 'string';
  const originHeader = hasOriginHeader ? req.headers.origin!.trim() : null;
  const allowed = !hasOriginHeader || isOriginAllowed(originHeader ?? '', config.allowedOrigins);

  if (allowed) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Gateway-Token, X-Session-Id, Idempotency-Key',
    );
    res.setHeader('Access-Control-Max-Age', '600');
    if (originHeader) {
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
    }
  } else if (hasOriginHeader) {
    res.setHeader('Vary', 'Origin');
  }

  return { originAllowed: allowed, origin: hasOriginHeader ? (originHeader || 'null') : null };
}

export function getClientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, { timestamps: number[] }>();

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
  ) {}

  consume(key: string): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const entry = this.buckets.get(key) ?? { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((t) => t > cutoff);

    if (entry.timestamps.length >= this.maxRequests) {
      const oldest = entry.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.buckets.set(key, entry);
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    entry.timestamps.push(now);
    this.buckets.set(key, entry);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - entry.timestamps.length),
      retryAfterSec: 0,
    };
  }
}

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`PAYLOAD_TOO_LARGE:${maxBytes}`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export interface ParsedMultipart {
  fields: Record<string, string>;
  files: Record<string, { filename: string; contentType: string; data: Buffer }>;
}

/**
 * Dependency-free strict RFC-7578 multipart/form-data parser with explicit size & part caps
 * and filename sanitization (preventing path traversal from client headers).
 */
export function parseMultipartBody(body: Buffer, contentTypeHeader: string): ParsedMultipart {
  const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) {
    throw new Error('INVALID_MULTIPART_BOUNDARY');
  }

  const boundaryBuf = Buffer.from(`--${boundary}`, 'latin1');
  const fields: Record<string, string> = {};
  const files: Record<string, { filename: string; contentType: string; data: Buffer }> = {};

  let partCount = 0;
  let pos = body.indexOf(boundaryBuf);
  while (pos !== -1) {
    const startAfterBoundary = pos + boundaryBuf.length;
    if (body[startAfterBoundary] === 0x2d && body[startAfterBoundary + 1] === 0x2d) {
      break;
    }

    const lineStart =
      body[startAfterBoundary] === 0x0d && body[startAfterBoundary + 1] === 0x0a
        ? startAfterBoundary + 2
        : body[startAfterBoundary] === 0x0a
          ? startAfterBoundary + 1
          : startAfterBoundary;

    const headerEndCrlf = body.indexOf('\r\n\r\n', lineStart, 'latin1');
    const headerEndLf = body.indexOf('\n\n', lineStart, 'latin1');
    let headerEnd = -1;
    let sepLen = 4;
    if (headerEndCrlf !== -1 && (headerEndLf === -1 || headerEndCrlf < headerEndLf)) {
      headerEnd = headerEndCrlf;
      sepLen = 4;
    } else if (headerEndLf !== -1) {
      headerEnd = headerEndLf;
      sepLen = 2;
    }
    if (headerEnd === -1) break;

    partCount++;
    if (partCount > 24) throw new Error('TOO_MANY_MULTIPART_PARTS');

    const headerText = body.subarray(lineStart, headerEnd).toString('utf8');
    const dataStart = headerEnd + sepLen;
    const nextBoundaryPos = body.indexOf(boundaryBuf, dataStart);
    if (nextBoundaryPos === -1) break;

    let dataEnd = nextBoundaryPos;
    if (body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2;
    else if (body[dataEnd - 1] === 0x0a) dataEnd -= 1;

    const dispMatch = headerText.match(/content-disposition:\s*form-data;\s*([^;\r\n]+.*)/i);
    const nameMatch = dispMatch?.[1]?.match(/name="([^"]+)"/i);
    const filenameMatch = dispMatch?.[1]?.match(/filename="([^"]*)"/i);
    const ctMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);

    const fieldName = nameMatch?.[1];
    if (fieldName) {
      const partData = body.subarray(dataStart, dataEnd);
      if (filenameMatch) {
        const cleanFilename = (filenameMatch[1] || 'upload').replace(/.*[\\/]/, '').slice(0, 120);
        files[fieldName] = {
          filename: cleanFilename || 'upload',
          contentType: (ctMatch?.[1] || 'application/octet-stream').trim().toLowerCase(),
          data: Buffer.from(partData),
        };
      } else {
        fields[fieldName] = partData.toString('utf8');
      }
    }

    pos = nextBoundaryPos;
  }

  return { fields, files };
}
