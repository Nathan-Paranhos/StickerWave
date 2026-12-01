import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeLocalGatewayBuilt } from './readiness.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

type CleanupFn = () => Promise<void> | void;
const cleanupStack: CleanupFn[] = [];

export function registerCleanup(fn: CleanupFn): void {
  cleanupStack.push(fn);
}

export async function cleanupAll(): Promise<void> {
  while (cleanupStack.length > 0) {
    const fn = cleanupStack.pop();
    if (!fn) continue;
    try {
      await fn();
    } catch {
      // Continue cleaning remaining resources
    }
  }
}

export async function allocateFreePort(host = '127.0.0.1'): Promise<number> {
  const probe = net.createServer();
  probe.listen(0, host);
  await once(probe, 'listening');
  const address = probe.address() as AddressInfo | null;
  const port = address?.port;
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  if (!port) throw new Error('Failed to allocate an ephemeral TCP port.');
  return port;
}

export function toSqliteFileUrl(dbPath: string): string {
  return `file:${dbPath.replace(/\\/g, '/')}`;
}

export async function createE2EWorkDir(prefix = 'stickerwave-e2e-'): Promise<{
  dir: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  registerCleanup(cleanup);
  return { dir, cleanup };
}

export interface StartedCloudMediaEngine {
  runtime: {
    start: () => Promise<{ host: string; port: number }>;
    stop: () => Promise<void>;
    config: Record<string, unknown>;
  };
  host: string;
  port: number;
  baseUrl: string;
  stop: () => Promise<void>;
}

export async function startCloudMediaEngine(
  workDir: string,
  overrides: Record<string, unknown> = {},
): Promise<StartedCloudMediaEngine> {
  const cloudDir = join(workDir, `cloud-media-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const sessionDir = join(cloudDir, 'session');
  await mkdir(sessionDir, { recursive: true });

  const distEntry = resolve(REPO_ROOT, 'apps', 'whatsapp-gateway', 'dist', 'http', 'server.js');
  const srcEntry = resolve(REPO_ROOT, 'apps', 'whatsapp-gateway', 'src', 'http', 'server.ts');
  const modPath = existsSync(distEntry) ? distEntry : srcEntry;
  const { createGatewayRuntime } = (await import(new URL(`file:///${modPath.replace(/\\/g, '/')}`).href)) as {
    createGatewayRuntime: (
      cfg?: Record<string, unknown>,
      deps?: Record<string, unknown>,
    ) => StartedCloudMediaEngine['runtime'];
  };

  const { skipStartupReconnect = true, socketFactory, ffmpegAdapter, ...configOverrides } = overrides;

  const runtime = createGatewayRuntime(
    {
      host: '127.0.0.1',
      port: 0,
      enableWaBot: false,
      enableSoundStickers: true,
      allowedOrigins: ['*'],
      dataDir: cloudDir,
      sessionDir,
      dbPath: join(cloudDir, 'cloud-media.db'),
      rateLimitMaxRequests: 500,
      ...configOverrides,
    },
    {
      skipStartupReconnect: Boolean(skipStartupReconnect),
      ...(socketFactory ? { socketFactory } : {}),
      ...(ffmpegAdapter ? { ffmpegAdapter } : {}),
    },
  );

  const { host, port } = await runtime.start();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await runtime.stop();
  };
  registerCleanup(stop);

  return {
    runtime,
    host,
    port,
    baseUrl: `http://${host}:${port}`,
    stop,
  };
}

export interface StartedWebAppServer {
  server: import('node:http').Server;
  port: number;
  baseUrl: string;
  databaseUrl: string;
  stop: () => Promise<void>;
}

export async function startWebAppServer(
  workDir: string,
  options: {
    gatewayUrl?: string;
    download?: { path: string; name: string };
    setWhatsappGatewayEnv?: boolean;
  } = {},
): Promise<StartedWebAppServer> {
  const webDir = join(workDir, `web-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  await mkdir(webDir, { recursive: true });
  const dbPath = join(webDir, 'web.db');
  const databaseUrl = toSqliteFileUrl(dbPath);

  const prevEnv = process.env.WHATSAPP_GATEWAY_URL;
  const shouldManageEnv = Boolean(options.setWhatsappGatewayEnv && options.gatewayUrl);
  if (shouldManageEnv && options.gatewayUrl) {
    process.env.WHATSAPP_GATEWAY_URL = options.gatewayUrl;
  }

  const servePath = resolve(REPO_ROOT, 'scripts', 'serve.mjs');
  const { closeDistributionServer, createDistributionServer } = (await import(
    new URL(`file:///${servePath.replace(/\\/g, '/')}`).href
  )) as {
    createDistributionServer: (opts: {
      download?: { path: string; name: string };
      databaseUrl?: string;
      gatewayUrl?: string;
    }) => import('node:http').Server;
    closeDistributionServer: (server: import('node:http').Server) => Promise<void>;
  };

  const server = createDistributionServer({
    databaseUrl,
    gatewayUrl: options.gatewayUrl,
    download: options.download,
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const port = address.port;

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (shouldManageEnv) {
      if (prevEnv === undefined) delete process.env.WHATSAPP_GATEWAY_URL;
      else process.env.WHATSAPP_GATEWAY_URL = prevEnv;
    }
    await closeDistributionServer(server);
  };
  registerCleanup(stop);

  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    databaseUrl,
    stop,
  };
}

export interface StartedLocalGatewayProcess {
  child: ChildProcess;
  port: number;
  baseUrl: string;
  stdout: () => string;
  stderr: () => string;
  stop: () => Promise<void>;
}

export async function startLocalGatewayProcess(
  workDir: string,
  opts: {
    config?: Record<string, unknown>;
    configPath?: string;
    envFilePath?: string;
    env?: Record<string, string>;
    port?: number;
    driver?: 'mock' | 'real';
    args?: string[];
    startupTimeoutMs?: number;
  } = {},
): Promise<StartedLocalGatewayProcess> {
  const probe = probeLocalGatewayBuilt(REPO_ROOT);
  if (!probe.built || !probe.entrypoint) {
    throw new Error(probe.reason || 'apps/local-gateway is not built.');
  }

  const port = opts.port ?? (await allocateFreePort('127.0.0.1'));
  const gwDir = join(workDir, `local-gw-${port}`);
  await mkdir(gwDir, { recursive: true });

  let configPath = opts.configPath;
  if (!configPath && opts.config) {
    configPath = join(gwDir, 'gateway-config.json');
    const mergedConfig = {
      host: '127.0.0.1',
      port,
      sessionDir: join(gwDir, 'session'),
      dataDir: join(gwDir, 'data'),
      ...opts.config,
    };
    await writeFile(configPath, JSON.stringify(mergedConfig, null, 2), 'utf8');
  }

  const cliArgs: string[] = opts.args
    ? [...opts.args]
    : configPath
      ? ['--config', configPath]
      : opts.envFilePath
        ? ['--env', opts.envFilePath]
        : [];

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    ...(opts.driver ? { E2E_LOCAL_GW_DRIVER: opts.driver } : {}),
    ...(opts.env ?? {}),
  };

  const child = spawn(process.execPath, [probe.entrypoint, ...cliArgs], {
    cwd: probe.packageDir,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));

  const baseUrl = `http://127.0.0.1:${port}`;
  let stopped = false;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const exited = await Promise.race([
      once(child, 'exit').then(() => true),
      new Promise<boolean>((resolveWait) => setTimeout(() => resolveWait(false), 3000)),
    ]);
    if (!exited && child.exitCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => undefined);
    }
  };
  registerCleanup(stop);

  const timeoutMs = opts.startupTimeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  let healthy = false;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Local gateway exited prematurely with code ${child.exitCode}.\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) {
        healthy = true;
        break;
      }
    } catch {
      // Keep polling until deadline
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!healthy) {
    await stop();
    throw new Error(
      `Local gateway did not become healthy at ${baseUrl}/health within ${timeoutMs}ms.\nSTDOUT:\n${stdoutChunks.join('')}\nSTDERR:\n${stderrChunks.join('')}`,
    );
  }

  return {
    child,
    port,
    baseUrl,
    stdout: () => stdoutChunks.join(''),
    stderr: () => stderrChunks.join(''),
    stop,
  };
}

export async function createNetlifyWebApiHarness(options: { origin?: string } = {}) {
  const origin = (options.origin ?? 'https://stickerwave.netlify.app').replace(/\/+$/, '');
  const apiModPath = resolve(REPO_ROOT, 'server', 'api.mjs');
  const storesModPath = resolve(REPO_ROOT, 'server', 'stores.mjs');

  const [{ handleWebApiRequest }, { createBlobsStore }] = await Promise.all([
    import(new URL(`file:///${apiModPath.replace(/\\/g, '/')}`).href) as Promise<{
      handleWebApiRequest: (request: Request, store: unknown) => Promise<Response>;
    }>,
    import(new URL(`file:///${storesModPath.replace(/\\/g, '/')}`).href) as Promise<{
      createBlobsStore: (blobs: unknown) => unknown;
    }>,
  ]);

  const entries = new Map<string, { json: string; etag: string }>();
  let seq = 0;
  const memoryBlobs = {
    async list({ prefix = '' }: { prefix?: string } = {}) {
      const blobs = [...entries.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, etag: value.etag }));
      return { blobs, directories: [] };
    },
    async get(key: string) {
      const item = entries.get(key);
      return item ? JSON.parse(item.json) : null;
    },
    async getWithMetadata(key: string) {
      const item = entries.get(key);
      return item ? { data: JSON.parse(item.json), etag: item.etag, metadata: {} } : null;
    },
    async setJSON(
      key: string,
      data: unknown,
      opts: { onlyIfNew?: boolean; onlyIfMatch?: string } = {},
    ) {
      const current = entries.get(key);
      if (opts.onlyIfNew && current) return { modified: false };
      if (opts.onlyIfMatch !== undefined && (!current || current.etag !== opts.onlyIfMatch)) {
        return { modified: false };
      }
      const etag = `etag-${++seq}`;
      entries.set(key, { json: JSON.stringify(data), etag });
      return { modified: true, etag };
    },
    async delete(key: string) {
      entries.delete(key);
    },
  };

  const store = createBlobsStore(memoryBlobs);

  return {
    origin,
    blobs: memoryBlobs,
    store,
    callApi(path: string, init: RequestInit = {}): Promise<Response> {
      const cleanPath = path.startsWith('/') ? path : `/${path}`;
      return handleWebApiRequest(new Request(`${origin}${cleanPath}`, init), store);
    },
  };
}
