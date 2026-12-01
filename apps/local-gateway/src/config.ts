import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://stickerwave.netlify.app',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:*',
  'http://localhost:*',
];

export class LocalGatewayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalGatewayConfigError';
  }
}

export interface LocalGatewayConfig {
  nodeEnv: string;
  host: string;
  port: number;
  gatewayToken: string;
  sessionId: string;
  userId: string | null;
  cloudMediaUrl: string | null;
  allowedOrigins: string[];
  dataDir: string;
  sessionDir: string;
  webCacheDir: string;
  chromeExecutablePath: string | null;
  headless: boolean;
  noSandbox: boolean;
  maxVisualUploadBytes: number;
  maxAudioUploadBytes: number;
  maxParallelJobs: number;
  jobTimeoutMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  rateLimitSendPerPhonePerHour: number;
  qrTtlMs: number;
  logLevel: string;
  configSourcePath: string | null;
}

export interface CliConfigArgs {
  configPath?: string;
  port?: number;
  host?: string;
  headless?: boolean;
  sessionId?: string;
  gatewayToken?: string;
}

export interface LoadLocalGatewayConfigOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  envFilePath?: string;
  configPath?: string;
  overrides?: Partial<LocalGatewayConfig>;
}

const configBundleSchema = z
  .object({
    version: z.number().optional(),
    userId: z.string().trim().min(1).optional(),
    sessionId: z.string().trim().optional(),
    gatewayToken: z.string().trim().optional(),
    host: z.string().trim().min(1).optional(),
    port: z.number().int().min(0).max(65535).optional(),
    gatewayUrl: z.string().trim().optional(),
    cloudMediaUrl: z.string().trim().nullable().optional(),
    allowedOrigins: z.array(z.string().trim().min(1)).optional(),
    dataDir: z.string().trim().min(1).optional(),
    sessionDir: z.string().trim().min(1).optional(),
    chromeExecutablePath: z.string().trim().nullable().optional(),
    headless: z.boolean().optional(),
  })
  .passthrough();

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

export function parseFlag(raw: string | boolean | undefined, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw;
  if (raw === undefined) return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return fallback;
}

export function parseNumber(
  raw: string | number | undefined,
  fallback: number,
  bounds: { min?: number; max?: number } = {},
): number {
  const { min = -Infinity, max = Infinity } = bounds;
  const value =
    typeof raw === 'number'
      ? raw
      : raw === undefined || String(raw).trim() === ''
        ? NaN
        : Number(raw);
  const resolved = Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, resolved));
}

export function parseCliArgs(argv: string[]): CliConfigArgs {
  const result: CliConfigArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    const next = argv[i + 1];

    const readValue = (flag: string): string | undefined => {
      if (arg === flag && next !== undefined) {
        i++;
        return next;
      }
      if (arg.startsWith(`${flag}=`)) {
        return arg.slice(flag.length + 1);
      }
      return undefined;
    };

    const configVal = readValue('--config') ?? readValue('-c');
    if (configVal !== undefined) {
      result.configPath = configVal.trim();
      continue;
    }
    const portVal = readValue('--port') ?? readValue('-p');
    if (portVal !== undefined) {
      const parsedPort = Number(portVal);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new LocalGatewayConfigError(`Porta inválida via CLI: ${portVal}`);
      }
      result.port = parsedPort;
      continue;
    }
    const hostVal = readValue('--host');
    if (hostVal !== undefined) {
      result.host = hostVal.trim();
      continue;
    }
    const sessionVal = readValue('--session-id');
    if (sessionVal !== undefined) {
      result.sessionId = sessionVal.trim();
      continue;
    }
    const tokenVal = readValue('--token');
    if (tokenVal !== undefined) {
      result.gatewayToken = tokenVal.trim();
      continue;
    }
    const headlessVal = readValue('--headless');
    if (headlessVal !== undefined) {
      result.headless = parseFlag(headlessVal, true);
      continue;
    }
    if (arg === '--no-headless' || arg === '--headed') {
      result.headless = false;
    }
  }
  return result;
}

export function parseDotEnvText(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) continue;
    let val = withoutExport.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
      }
    } else {
      const hashIdx = val.indexOf(' #');
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    out[key] = val;
  }
  return out;
}

export function loadLocalGatewayConfig(options: LoadLocalGatewayConfigOptions = {}): LocalGatewayConfig {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const cli = parseCliArgs(options.argv ?? []);

  // Resolve .env file (without mutating global process.env)
  const resolvedEnvPath = options.envFilePath
    ? path.resolve(cwd, options.envFilePath)
    : path.resolve(cwd, '.env');
  const dotEnv = fs.existsSync(resolvedEnvPath)
    ? parseDotEnvText(fs.readFileSync(resolvedEnvPath, 'utf8'))
    : {};

  // Layer helper: .env overrides env? Wait: if env has explicit value, env wins over .env, or if .env is passed?
  // Precedence order specified: CLI -> JSON config file -> .env -> env vars -> defaults.
  // In order to preserve standard shell env availability while honoring explicit .env files when set:
  const readEnvOrDotEnv = (key: string): string | undefined => {
    const fromDotEnv = dotEnv[key];
    if (fromDotEnv !== undefined && fromDotEnv !== '') return fromDotEnv;
    const fromEnv = env[key];
    if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
    return undefined;
  };

  // Resolve JSON config file path (CLI --config -> STICKERWAVE_GATEWAY_CONFIG)
  const rawConfigPath =
    options.configPath ??
    cli.configPath ??
    readEnvOrDotEnv('STICKERWAVE_GATEWAY_CONFIG');

  let jsonConfig: z.infer<typeof configBundleSchema> | null = null;
  let configSourcePath: string | null = null;

  if (rawConfigPath) {
    configSourcePath = path.resolve(cwd, rawConfigPath);
    if (!fs.existsSync(configSourcePath)) {
      throw new LocalGatewayConfigError(`Arquivo de configuração não encontrado: ${configSourcePath}`);
    }
    let parsedRaw: unknown;
    try {
      const rawText = fs.readFileSync(configSourcePath, 'utf8').replace(/^\uFEFF/, '');
      parsedRaw = JSON.parse(rawText);
    } catch (err) {
      throw new LocalGatewayConfigError(
        `Falha ao ler JSON de configuração (${configSourcePath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const validated = configBundleSchema.safeParse(parsedRaw);
    if (!validated.success) {
      throw new LocalGatewayConfigError(
        `Configuração JSON inválida (${configSourcePath}): ${validated.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    jsonConfig = validated.data;
  }

  const host = (
    options.overrides?.host ??
    cli.host ??
    jsonConfig?.host ??
    readEnvOrDotEnv('HOST') ??
    '127.0.0.1'
  ).trim();

  const port =
    options.overrides?.port !== undefined
      ? parseNumber(options.overrides.port, 3002, { min: 0, max: 65535 })
      : (cli.port ??
        jsonConfig?.port ??
        parseNumber(readEnvOrDotEnv('PORT'), 3002, { min: 0, max: 65535 }));

  const gatewayToken = (
    options.overrides?.gatewayToken ??
    cli.gatewayToken ??
    jsonConfig?.gatewayToken ??
    readEnvOrDotEnv('GATEWAY_TOKEN') ??
    ''
  ).trim();

  if (!gatewayToken) {
    throw new LocalGatewayConfigError(
      'GATEWAY_TOKEN é obrigatório e não pode ser vazio. Gere sua configuração no app StickerWave (/whatsapp) ou defina GATEWAY_TOKEN.',
    );
  }

  const sessionId = (
    options.overrides?.sessionId ??
    cli.sessionId ??
    jsonConfig?.sessionId ??
    readEnvOrDotEnv('SESSION_ID') ??
    'sw_local_dev'
  ).trim();

  if (!SESSION_ID_REGEX.test(sessionId)) {
    throw new LocalGatewayConfigError(
      `SESSION_ID inválido ("${sessionId}"). Use 4 a 64 caracteres alfanuméricos, "_" ou "-".`,
    );
  }

  const rawAllowedOrigins =
    options.overrides?.allowedOrigins ??
    jsonConfig?.allowedOrigins ??
    (readEnvOrDotEnv('ALLOWED_ORIGINS')
      ? readEnvOrDotEnv('ALLOWED_ORIGINS')!
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [...DEFAULT_ALLOWED_ORIGINS]);

  const allowedOrigins = Array.from(new Set(rawAllowedOrigins));

  const baseResolveDir = configSourcePath ? path.dirname(configSourcePath) : cwd;
  const dataDirRaw = options.overrides?.dataDir ?? jsonConfig?.dataDir ?? readEnvOrDotEnv('DATA_DIR') ?? './data';
  const dataDir = path.resolve(baseResolveDir, dataDirRaw);

  const sessionDirRaw = options.overrides?.sessionDir ?? jsonConfig?.sessionDir ?? readEnvOrDotEnv('SESSION_DIR');
  const sessionDir = sessionDirRaw
    ? path.resolve(baseResolveDir, sessionDirRaw)
    : path.join(dataDir, 'wwebjs-auth');

  const webCacheDir = options.overrides?.webCacheDir ?? path.join(dataDir, 'wwebjs-cache');

  const chromeExecutablePath = (
    options.overrides?.chromeExecutablePath ??
    jsonConfig?.chromeExecutablePath ??
    readEnvOrDotEnv('PUPPETEER_EXECUTABLE_PATH') ??
    readEnvOrDotEnv('CHROME_EXECUTABLE_PATH') ??
    ''
  ).trim() || null;

  const cloudMediaUrlRaw =
    options.overrides?.cloudMediaUrl !== undefined
      ? options.overrides.cloudMediaUrl
      : jsonConfig?.cloudMediaUrl !== undefined
        ? jsonConfig.cloudMediaUrl
        : readEnvOrDotEnv('CLOUD_MEDIA_URL') ?? null;

  const headless =
    options.overrides?.headless ??
    cli.headless ??
    jsonConfig?.headless ??
    parseFlag(readEnvOrDotEnv('HEADLESS'), true);

  const noSandbox =
    options.overrides?.noSandbox ??
    parseFlag(readEnvOrDotEnv('PUPPETEER_NO_SANDBOX'), process.platform === 'linux');

  return Object.freeze({
    nodeEnv: options.overrides?.nodeEnv ?? readEnvOrDotEnv('NODE_ENV') ?? 'development',
    host,
    port,
    gatewayToken,
    sessionId,
    userId:
      options.overrides?.userId !== undefined
        ? options.overrides.userId
        : (jsonConfig?.userId ?? readEnvOrDotEnv('USER_ID') ?? null),
    cloudMediaUrl: cloudMediaUrlRaw ? cloudMediaUrlRaw.replace(/\/+$/, '') : null,
    allowedOrigins,
    dataDir,
    sessionDir,
    webCacheDir,
    chromeExecutablePath,
    headless,
    noSandbox,
    maxVisualUploadBytes: parseNumber(
      options.overrides?.maxVisualUploadBytes ?? readEnvOrDotEnv('MAX_VISUAL_UPLOAD_BYTES'),
      25 * 1024 * 1024,
      {
        min: 1024,
        max: 100 * 1024 * 1024,
      },
    ),
    maxAudioUploadBytes: parseNumber(
      options.overrides?.maxAudioUploadBytes ?? readEnvOrDotEnv('MAX_AUDIO_UPLOAD_BYTES'),
      20 * 1024 * 1024,
      {
        min: 1024,
        max: 50 * 1024 * 1024,
      },
    ),
    maxParallelJobs: parseNumber(
      options.overrides?.maxParallelJobs ?? readEnvOrDotEnv('MAX_PARALLEL_JOBS'),
      2,
      { min: 1, max: 4 },
    ),
    jobTimeoutMs: parseNumber(
      options.overrides?.jobTimeoutMs ?? readEnvOrDotEnv('JOB_TIMEOUT_MS'),
      90_000,
      { min: 5_000, max: 300_000 },
    ),
    rateLimitWindowMs: parseNumber(
      options.overrides?.rateLimitWindowMs ?? readEnvOrDotEnv('RATE_LIMIT_WINDOW_MS'),
      60_000,
      { min: 1_000, max: 3_600_000 },
    ),
    rateLimitMaxRequests: parseNumber(
      options.overrides?.rateLimitMaxRequests ?? readEnvOrDotEnv('RATE_LIMIT_MAX_REQUESTS'),
      120,
      { min: 5, max: 5_000 },
    ),
    rateLimitSendPerPhonePerHour: parseNumber(
      options.overrides?.rateLimitSendPerPhonePerHour ??
        readEnvOrDotEnv('RATE_LIMIT_SEND_PER_PHONE_PER_HOUR'),
      30,
      {
        min: 1,
        max: 500,
      },
    ),
    qrTtlMs: parseNumber(
      options.overrides?.qrTtlMs ?? readEnvOrDotEnv('QR_TTL_MS'),
      45_000,
      { min: 10_000, max: 180_000 },
    ),
    logLevel: options.overrides?.logLevel ?? readEnvOrDotEnv('LOG_LEVEL') ?? 'info',
    configSourcePath:
      options.overrides?.configSourcePath !== undefined
        ? options.overrides.configSourcePath
        : configSourcePath,
  });
}
