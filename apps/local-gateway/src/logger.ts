import { sanitizeLogString } from './utils/mask.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface GatewayLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SENSITIVE_KEY_RE = /(token|secret|password|authorization|qrCodeDataUrl|pairingCode)/i;

function sanitizeMetaValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY_RE.test(key)) {
    return '<redacted>';
  }
  if (typeof value === 'string') {
    return sanitizeLogString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMetaValue(key, item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeMetaValue(k, v);
    }
    return out;
  }
  return value;
}

export function createLogger(levelRaw = 'info'): GatewayLogger {
  const normalized = (levelRaw.toLowerCase() as LogLevel) in LEVEL_RANK ? (levelRaw.toLowerCase() as LogLevel) : 'info';
  const threshold = LEVEL_RANK[normalized];

  const emit = (level: Exclude<LogLevel, 'silent'>, message: string, meta?: Record<string, unknown>) => {
    if (LEVEL_RANK[level] < threshold) return;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      service: '@stickerwave/local-gateway',
      message: sanitizeLogString(message),
      ...(meta ? { meta: sanitizeMetaValue('meta', meta) } : {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error' || level === 'warn') {
      console.error(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  };
}
