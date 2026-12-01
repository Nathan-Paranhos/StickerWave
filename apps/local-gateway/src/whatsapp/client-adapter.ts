import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import pkg from 'whatsapp-web.js';
import type WAWebJS from 'whatsapp-web.js';
import {
  buildPuppeteerLaunchOptions,
  clearStaleChromiumLocks,
} from '../browser/chromium-detector.js';
import type { LocalGatewayConfig } from '../config.js';
import type { GatewayLogger } from '../logger.js';

const { Client, LocalAuth, MessageMedia, Events } = pkg;

export interface WhatsAppAdapterEvents {
  onQr?: (qr: string) => void;
  onPairingCode?: (code: string) => void;
  onAuthenticated?: () => void;
  onAuthFailure?: (message: string) => void;
  onReady?: (info: { phoneDigits: string | null; pushName: string | null }) => void;
  onDisconnected?: (reason: string) => void;
  onStateChanged?: (state: string) => void;
}

export interface SendStickerPayload {
  digits: string;
  visualBuffer: Buffer;
  visualMime: string;
  visualFilename: string;
  audioBuffer?: Buffer | null;
  audioMime?: string | null;
  audioFilename?: string | null;
  title?: string;
  author?: string;
  emojis?: string[];
}

export interface SendStickerResult {
  stickerMessageId: string | null;
  fallbackUsed: boolean;
  fallbackMode: 'none' | 'sticker-plus-audio-or-mp4';
  fallbackMessageId: string | null;
}

export interface WhatsAppWebAdapter {
  initialize(events: WhatsAppAdapterEvents, executablePath: string): Promise<void>;
  requestPairingCode(digits: string): Promise<string>;
  cancelPairingCode(): Promise<void>;
  sendSticker(payload: SendStickerPayload): Promise<SendStickerResult>;
  logout(): Promise<void>;
  destroy(): Promise<void>;
  getSessionUserDataDir(): string;
}

export function hasWebpExifChunk(buffer: Buffer): boolean {
  if (buffer.byteLength < 12) return false;
  if (buffer.subarray(0, 4).toString('ascii') !== 'RIFF') return false;
  if (buffer.subarray(8, 12).toString('ascii') !== 'WEBP') return false;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const fourcc = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (fourcc === 'EXIF') return true;
    const paddedSize = chunkSize + (chunkSize % 2);
    offset += 8 + paddedSize;
  }
  return false;
}

export function getLocalAuthSessionDir(sessionDir: string, sessionId: string): string {
  return path.join(sessionDir, `session-${sessionId}`);
}

function isTransientNavigationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ERR_ABORTED|Navigation failed|Execution context was destroyed|Target closed|Session closed|Attempted to use detached Frame|Cannot find context|frame was detached|Protocol error/i.test(
    msg,
  );
}

async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function ensureWwebjsLoginSocketCompat(
  page: Page | null | undefined,
  logger: GatewayLogger,
  timeoutMs = 35_000,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || !page || page.isClosed()) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted || page.isClosed()) return;
    const ready = await page
      .evaluate(
        `Boolean(window.Debug?.VERSION && (window.require?.('WAWebSocketModel')?.Socket?.state || window.require?.('WAWebBackendEventBus')?.BackendEventBus?.socketState))`,
      )
      .catch(() => false);
    if (ready || signal?.aborted || page.isClosed()) break;
    await abortableSleep(250, signal);
  }

  if (signal?.aborted || page.isClosed()) return;
  const installScript = `(() => {
    const origReq = window.require;
    if (!origReq) return 'no-require';
    try {
      if (origReq('WAWebSocketModel')?.Socket) return 'native';
    } catch {}
    const bus = origReq('WAWebBackendEventBus')?.BackendEventBus;
    if (!bus) return 'no-bus';
    const listenerMap = new WeakMap();
    const socketProxy = {
      get state() { return bus.socketState; },
      get hasSynced() { return Boolean(bus.isMainStreamReadyMd); },
      on(evt, fn) {
        const mapped = evt === 'change:state' ? 'set_socket_state' : evt === 'change:hasSynced' ? 'open_socket_stream' : evt;
        const wrapper = evt === 'change:state' ? (st) => fn(null, st) : (...args) => fn(...args);
        listenerMap.set(fn, { mapped, wrapper });
        bus.on(mapped, wrapper);
      },
      off(evt, fn) {
        const rec = listenerMap.get(fn);
        if (rec) bus.off(rec.mapped, rec.wrapper);
        else bus.off(evt, fn);
      }
    };
    window.require = new Proxy(origReq, {
      apply(target, thisArg, args) {
        if (args[0] === 'WAWebSocketModel') return { Socket: socketProxy };
        return Reflect.apply(target, thisArg, args);
      }
    });
    return 'shimmed:' + window.require('WAWebSocketModel')?.Socket?.state;
  })()`;

  try {
    await page.evaluate(installScript);
  } catch (err) {
    if (signal?.aborted || page.isClosed() || isTransientNavigationError(err)) return;
    logger.warn('Falha ao aplicar compatibilidade de login do WhatsApp Web.', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

type BrowserChildProcess = NonNullable<ReturnType<Browser['process']>>;

function isProcessExited(proc: BrowserChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export async function waitForBrowserProcessExit(
  proc: BrowserChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (isProcessExited(proc)) {
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off('exit', onDone);
      proc.off('close', onDone);
      resolve(exited);
    };
    const onDone = () => finish(true);
    const timer = setTimeout(() => finish(isProcessExited(proc)), timeoutMs);
    proc.once('exit', onDone);
    proc.once('close', onDone);
  });
}

async function waitForPidReleased(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

export async function waitForLockfileReleased(
  lockfilePath: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fh = await fs.promises.open(lockfilePath, 'r+');
      await fh.close();
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return;
      }
      if (Date.now() >= deadline) {
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }
}

export class RealWhatsAppWebAdapter implements WhatsAppWebAdapter {
  private client: WAWebJS.Client | null = null;
  private launchedBrowser: Browser | null = null;
  private adapterAbort: AbortController | null = null;
  private activeJunctionPath: string | null = null;
  private destroyInFlight: Promise<void> | null = null;
  private readonly sessionUserDataDir: string;

  constructor(
    private readonly config: LocalGatewayConfig,
    private readonly logger: GatewayLogger,
  ) {
    this.sessionUserDataDir = getLocalAuthSessionDir(config.sessionDir, config.sessionId);
  }

  getSessionUserDataDir(): string {
    return this.sessionUserDataDir;
  }

  private cleanupJunction(): void {
    const junction = this.activeJunctionPath;
    this.activeJunctionPath = null;
    if (!junction) return;
    try {
      const stat = fs.lstatSync(junction);
      if (stat.isSymbolicLink()) {
        fs.rmdirSync(junction);
      }
    } catch {
      try {
        fs.unlinkSync(junction);
      } catch {
        // ignore
      }
    }
  }

  private resolveLaunchUserDataDir(): string {
    // On Windows, Chrome's deeply nested Service Worker / IndexedDB files inside userDataDir
    // exceed the 260-char MAX_PATH limit when sessionUserDataDir > ~100 chars, causing WhatsApp Web
    // origin storage failures and immediate ?post_logout=1 redirects. Using a short NTFS junction
    // keeps all persisted session files inside sessionUserDataDir while keeping Chrome paths short.
    if (process.platform === 'win32' && this.sessionUserDataDir.length > 95) {
      this.cleanupJunction();
      const hash = crypto
        .createHash('sha1')
        .update(this.sessionUserDataDir)
        .digest('hex')
        .slice(0, 10);
      const junctionPath = path.join(os.tmpdir(), `swgw-${hash}`);
      try {
        try {
          if (fs.lstatSync(junctionPath).isSymbolicLink()) {
            fs.rmdirSync(junctionPath);
          }
        } catch {
          // ignore if absent
        }
        fs.symlinkSync(this.sessionUserDataDir, junctionPath, 'junction');
        this.activeJunctionPath = junctionPath;
        return junctionPath;
      } catch {
        this.activeJunctionPath = null;
      }
    }
    return this.sessionUserDataDir;
  }

  private async launchWarmedBrowser(executablePath: string): Promise<Browser> {
    const launchOpts = buildPuppeteerLaunchOptions({
      executablePath,
      headless: this.config.headless,
      noSandbox: this.config.noSandbox,
    });
    const launchUserDataDir = this.resolveLaunchUserDataDir();
    clearStaleChromiumLocks(launchUserDataDir);

    const browser = await puppeteer.launch({
      executablePath: launchOpts.executablePath,
      headless: launchOpts.headless,
      userDataDir: launchUserDataDir,
      args: [...launchOpts.args, '--disable-blink-features=AutomationControlled'],
    });
    this.launchedBrowser = browser;

    try {
      const existingPages = await browser.pages().catch(() => []);
      const warmupPage = existingPages[0];
      if (warmupPage) {
        await warmupPage.goto('about:blank', { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      }
      // Chrome 146+ on Windows aborts immediate cross-origin navigations right after launch
      // while its network service initializes; settling 1.5s prevents net::ERR_ABORTED.
      await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
      return browser;
    } catch (err) {
      await browser.close().catch(() => undefined);
      throw err;
    }
  }

  async initialize(events: WhatsAppAdapterEvents, executablePath: string): Promise<void> {
    if (this.client || this.launchedBrowser) {
      await this.destroy();
    }

    fs.mkdirSync(this.config.sessionDir, { recursive: true });
    fs.mkdirSync(this.sessionUserDataDir, { recursive: true });
    fs.mkdirSync(this.config.webCacheDir, { recursive: true });
    clearStaleChromiumLocks(this.sessionUserDataDir);

    const maxAttempts = 2;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let browser: Browser | null = null;
      let client: WAWebJS.Client | null = null;
      const attemptAbort = new AbortController();
      this.adapterAbort = attemptAbort;

      try {
        browser = await this.launchWarmedBrowser(executablePath);
        this.launchedBrowser = browser;

        const authStrategy = new LocalAuth({
          clientId: this.config.sessionId,
          dataPath: this.config.sessionDir,
          rmMaxRetries: 15,
        });

        client = new Client({
          authStrategy,
          webVersionCache: {
            type: 'local',
            path: this.config.webCacheDir,
          },
          authTimeoutMs: 45_000,
          puppeteer: {
            browserWSEndpoint: browser.wsEndpoint(),
          },
        });

        const clientInternal = client as unknown as {
          inject: () => Promise<void>;
          _registerFramenavigatedHandler: () => void;
          _framenavigatedRegistered?: boolean;
          pupPage?: Page | null;
          lastLoggedOut?: boolean;
        };
        const originalInject = clientInternal.inject.bind(client);
        let activeCompatAbort: AbortController | null = null;

        clientInternal.inject = async () => {
          if (attemptAbort.signal.aborted) return;
          activeCompatAbort?.abort();
          const compatAbort = new AbortController();
          activeCompatAbort = compatAbort;
          const onAttemptAbort = () => compatAbort.abort();
          attemptAbort.signal.addEventListener('abort', onAttemptAbort, { once: true });

          try {
            await ensureWwebjsLoginSocketCompat(
              clientInternal.pupPage,
              this.logger,
              35_000,
              compatAbort.signal,
            );
            if (
              compatAbort.signal.aborted ||
              attemptAbort.signal.aborted ||
              !clientInternal.pupPage ||
              clientInternal.pupPage.isClosed()
            ) {
              return;
            }
            return await originalInject();
          } finally {
            attemptAbort.signal.removeEventListener('abort', onAttemptAbort);
            if (activeCompatAbort === compatAbort) {
              activeCompatAbort = null;
            }
          }
        };

        clientInternal._registerFramenavigatedHandler = () => {
          if (clientInternal._framenavigatedRegistered || !clientInternal.pupPage) return;
          clientInternal._framenavigatedRegistered = true;

          clientInternal.pupPage.on('framenavigated', (frame) => {
            void (async () => {
              if (attemptAbort.signal.aborted || frame.parentFrame() !== null) return;
              const page = clientInternal.pupPage;
              if (!page || page.isClosed()) return;

              const isLogout =
                frame.url().includes('post_logout=1') || Boolean(clientInternal.lastLoggedOut);

              if (isLogout) {
                client?.emit(Events.DISCONNECTED, 'LOGOUT');
                await authStrategy.logout();
                await authStrategy.beforeBrowserInitialized();
                await authStrategy.afterBrowserInitialized();
                clientInternal.lastLoggedOut = false;
              }

              if (attemptAbort.signal.aborted || page.isClosed()) return;
              const storeAvailable = await page.evaluate(() => {
                return typeof (window as unknown as { WWebJS?: unknown }).WWebJS !== 'undefined';
              });

              if (!isLogout && storeAvailable) return;
              if (attemptAbort.signal.aborted || page.isClosed()) return;

              await clientInternal.inject();
            })().catch((err) => {
              if (
                attemptAbort.signal.aborted ||
                clientInternal.pupPage?.isClosed() ||
                isTransientNavigationError(err)
              ) {
                return;
              }
              this.logger.warn('Erro tolerado no listener framenavigated do whatsapp-web.js.', {
                error: err instanceof Error ? err.message : String(err),
              });
            });
          });
        };

        let settledSignalResolve: (() => void) | null = null;
        let settled = false;
        const settledPromise = new Promise<void>((resolve) => {
          settledSignalResolve = resolve;
        });
        const markSettled = () => {
          if (settled) return;
          settled = true;
          settledSignalResolve?.();
        };

        client.on(Events.QR_RECEIVED, (qr: string) => {
          markSettled();
          events.onQr?.(qr);
        });

        client.on(Events.CODE_RECEIVED, (code: string) => {
          events.onPairingCode?.(code);
        });

        client.on(Events.AUTHENTICATED, () => {
          events.onAuthenticated?.();
        });

        client.on(Events.AUTHENTICATION_FAILURE, (message: string) => {
          markSettled();
          events.onAuthFailure?.(message || 'Falha de autenticação no WhatsApp Web.');
        });

        client.on(Events.READY, () => {
          markSettled();
          const phoneDigits = client?.info?.wid?.user ?? null;
          const pushName = client?.info?.pushname ?? null;
          events.onReady?.({ phoneDigits, pushName });
        });

        client.on(Events.STATE_CHANGED, (state: string) => {
          events.onStateChanged?.(String(state));
        });

        client.on(Events.DISCONNECTED, (reason: string) => {
          events.onDisconnected?.(String(reason || 'DISCONNECTED'));
        });

        this.client = client;
        await client.initialize();
        if (!settled && !attemptAbort.signal.aborted) {
          let settleTimer: ReturnType<typeof setTimeout> | null = null;
          await Promise.race([
            settledPromise,
            new Promise<void>((resolve) => {
              settleTimer = setTimeout(resolve, 15_000);
            }),
          ]);
          if (settleTimer) clearTimeout(settleTimer);
        }
        if (!settled && !attemptAbort.signal.aborted) {
          throw new Error('Navigation failed: WhatsApp Web inicializou sem emitir QR ou sessão pronta.');
        }
        return;
      } catch (err) {
        lastError = err;
        await this.destroy();
        clearStaleChromiumLocks(this.sessionUserDataDir);

        if (attempt < maxAttempts && isTransientNavigationError(err)) {
          this.logger.warn('Navegação inicial abortada pelo Chromium; tentando inicializar novamente.', {
            attempt,
            error: err instanceof Error ? err.message : String(err),
          });
          await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  }

  async requestPairingCode(digits: string): Promise<string> {
    if (!this.client) {
      throw new Error('Cliente whatsapp-web.js não inicializado.');
    }
    return this.client.requestPairingCode(digits, true, 180_000);
  }

  async cancelPairingCode(): Promise<void> {
    if (!this.client) return;
    await this.client.cancelPairingCode().catch(() => undefined);
  }

  async sendSticker(payload: SendStickerPayload): Promise<SendStickerResult> {
    if (!this.client) {
      throw new Error('Cliente whatsapp-web.js não conectado.');
    }

    const registered = await this.client.getNumberId(payload.digits);
    if (!registered) {
      throw new Error('Número de destino não possui conta ativa no WhatsApp.');
    }

    const chatId = registered._serialized || `${payload.digits}@c.us`;
    const isVideoVisual = payload.visualMime.startsWith('video/');

    // If audio is paired with an MP4 or caller supplied an MP4 fallback directly without WebP, handle honestly.
    const visualMedia = new MessageMedia(
      payload.visualMime,
      payload.visualBuffer.toString('base64'),
      payload.visualFilename,
      payload.visualBuffer.byteLength,
    );

    const hasTitleOrAuthor = Boolean(payload.title?.trim() || payload.author?.trim());
    const preserveExistingExif =
      payload.visualMime === 'image/webp' && hasWebpExifChunk(payload.visualBuffer) && !hasTitleOrAuthor;

    const stickerOptions: WAWebJS.MessageSendOptions = {
      sendMediaAsSticker: true,
      ...(preserveExistingExif
        ? {}
        : {
            stickerName: payload.title?.trim() || 'StickerWave',
            stickerAuthor: payload.author?.trim() || 'StickerWave',
          }),
      ...(payload.emojis?.length ? { stickerCategories: payload.emojis } : {}),
    };

    const stickerMsg = await this.client.sendMessage(chatId, visualMedia, stickerOptions);
    const stickerMessageId = stickerMsg?.id?._serialized ?? null;

    if (!payload.audioBuffer || payload.audioBuffer.byteLength === 0) {
      return {
        stickerMessageId,
        fallbackUsed: false,
        fallbackMode: isVideoVisual ? 'sticker-plus-audio-or-mp4' : 'none',
        fallbackMessageId: null,
      };
    }

    const audioMime = (payload.audioMime || 'audio/ogg; codecs=opus').toLowerCase();
    const audioMedia = new MessageMedia(
      audioMime,
      payload.audioBuffer.toString('base64'),
      payload.audioFilename || (audioMime.includes('mp4') ? 'sticker-sound.mp4' : 'sticker-audio.ogg'),
      payload.audioBuffer.byteLength,
    );

    const isMp4Fallback = audioMime.includes('mp4') || audioMime.startsWith('video/');
    const fallbackOptions: WAWebJS.MessageSendOptions = isMp4Fallback
      ? {
          caption: payload.title?.trim()
            ? `${payload.title.trim()} (StickerWave com som)`
            : 'StickerWave com som',
        }
      : {
          sendAudioAsVoice: audioMime.includes('ogg') || audioMime.includes('opus'),
        };

    const fallbackMsg = await this.client.sendMessage(chatId, audioMedia, fallbackOptions);
    return {
      stickerMessageId,
      fallbackUsed: true,
      fallbackMode: 'sticker-plus-audio-or-mp4',
      fallbackMessageId: fallbackMsg?.id?._serialized ?? null,
    };
  }

  async logout(): Promise<void> {
    if (!this.client) return;
    try {
      await Promise.race([
        this.client.logout(),
        new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
      ]);
    } catch (err) {
      this.logger.warn('Erro tolerado durante client.logout() do whatsapp-web.js.', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyInFlight) {
      await this.destroyInFlight;
      return;
    }
    this.destroyInFlight = this.performDestroy().finally(() => {
      this.destroyInFlight = null;
    });
    await this.destroyInFlight;
  }

  private async performDestroy(): Promise<void> {
    this.adapterAbort?.abort();
    this.adapterAbort = null;
    const current = this.client;
    const browser = this.launchedBrowser;
    this.client = null;
    this.launchedBrowser = null;

    if (current?.pupPage) {
      try {
        current.pupPage.removeAllListeners('framenavigated');
        current.pupPage.removeAllListeners('response');
      } catch {
        // ignore
      }
    }

    const browserProcess =
      browser?.process?.() ?? current?.pupBrowser?.process?.() ?? null;
    const browserPid = browserProcess?.pid ?? null;

    let observedExit = browserProcess ? isProcessExited(browserProcess) : true;
    const onEarlyExit = () => {
      observedExit = true;
    };
    if (browserProcess && !observedExit) {
      browserProcess.once('exit', onEarlyExit);
      browserProcess.once('close', onEarlyExit);
    }

    if (current) {
      try {
        await Promise.race([
          current.destroy(),
          new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
        ]);
      } catch (err) {
        this.logger.warn('Erro tolerado durante client.destroy() do whatsapp-web.js.', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (browser) {
      if (browser.isConnected()) {
        try {
          await Promise.race([
            browser.close(),
            new Promise<void>((resolve) => setTimeout(resolve, 4_500)),
          ]);
        } catch {
          // ignore
        }
      } else {
        try {
          await browser.disconnect();
        } catch {
          // ignore
        }
      }
    }

    // Always await OS browserProcess exit (even when browser.isConnected() became false
    // after current.destroy() sent CDP Browser.close), then escalate to SIGKILL if needed.
    if (browserProcess) {
      browserProcess.off('exit', onEarlyExit);
      browserProcess.off('close', onEarlyExit);

      if (!observedExit && !isProcessExited(browserProcess)) {
        await waitForBrowserProcessExit(browserProcess, 4_500);
      }

      if (!isProcessExited(browserProcess)) {
        try {
          browserProcess.kill('SIGKILL');
        } catch {
          // ignore if already exited
        }
        await waitForBrowserProcessExit(browserProcess, 4_000);
      }

      if (browserPid && isPidAlive(browserPid)) {
        await waitForPidReleased(browserPid, 2_000);
      }

      for (const stream of [browserProcess.stdin, browserProcess.stdout, browserProcess.stderr]) {
        try {
          stream?.destroy();
        } catch {
          // ignore
        }
      }
      try {
        (browserProcess as unknown as { disconnect?: () => void }).disconnect?.();
      } catch {
        // ignore
      }
      try {
        browserProcess.unref();
      } catch {
        // ignore
      }
    }

    if (process.platform === 'win32') {
      const lockTargets = [path.join(this.sessionUserDataDir, 'lockfile')];
      if (this.activeJunctionPath) {
        lockTargets.push(path.join(this.activeJunctionPath, 'lockfile'));
      }
      for (const lockTarget of lockTargets) {
        await waitForLockfileReleased(lockTarget, 3_000);
      }
    }

    this.cleanupJunction();
  }
}

export type WhatsAppWebAdapterFactory = (
  config: LocalGatewayConfig,
  logger: GatewayLogger,
) => WhatsAppWebAdapter;

export const createRealWhatsAppWebAdapter: WhatsAppWebAdapterFactory = (config, logger) =>
  new RealWhatsAppWebAdapter(config, logger);
