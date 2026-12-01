import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import QRCode from 'qrcode';
import {
  GATEWAY_ERROR_CODES,
  type LocalGatewayConnectionEvent,
  type LocalGatewayConnectionStatus,
  type LocalGatewayStatusSnapshot,
} from '@stickerwave/contracts';
import {
  detectChromiumExecutable,
  type ChromiumDetectionResult,
} from '../browser/chromium-detector.js';
import type { LocalGatewayConfig } from '../config.js';
import type { GatewayLogger } from '../logger.js';
import { maskPhone } from '../utils/mask.js';
import { e164ToPairingDigits, validateRecipientPhone } from '../utils/phone.js';
import {
  createRealWhatsAppWebAdapter,
  type SendStickerPayload,
  type SendStickerResult,
  type WhatsAppWebAdapter,
  type WhatsAppWebAdapterFactory,
} from './client-adapter.js';

export class LocalGatewayDomainError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'LocalGatewayDomainError';
  }
}

export async function removeDirectoryWithRetry(
  targetDir: string,
  maxAttempts = 15,
): Promise<void> {
  if (!fs.existsSync(targetDir)) return;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.promises.rm(targetDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY';
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(1000, 120 * attempt);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export class LocalGatewayManager {
  private readonly emitter = new EventEmitter();
  private adapter: WhatsAppWebAdapter;
  private chromium: ChromiumDetectionResult;
  private snapshot: LocalGatewayStatusSnapshot;
  private lifecycleMutex: Promise<void> = Promise.resolve();
  private qrReceivedSignal: { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } | null = null;
  private shuttingDown = false;
  private manualDisconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly config: LocalGatewayConfig,
    private readonly logger: GatewayLogger,
    private readonly adapterFactory: WhatsAppWebAdapterFactory = createRealWhatsAppWebAdapter,
    private readonly chromiumDetector: (overridePath: string | null) => ChromiumDetectionResult = detectChromiumExecutable,
  ) {
    this.adapter = this.adapterFactory(this.config, this.logger);
    this.chromium = this.chromiumDetector(this.config.chromeExecutablePath);
    const sessionDir = this.adapter.getSessionUserDataDir();
    const now = new Date().toISOString();

    this.snapshot = {
      engine: 'whatsapp-web.js',
      sessionId: this.config.sessionId,
      status: 'DISCONNECTED',
      whatsappConnected: false,
      connectedPhoneMasked: null,
      connectedPushName: null,
      qrCodeDataUrl: null,
      qrExpiresAt: null,
      qrGeneration: 0,
      pairingCode: null,
      pairingCodeIssuedAt: null,
      pairingPhoneMasked: null,
      chromiumExecutablePath: this.chromium.executablePath,
      chromiumReady: this.chromium.ready,
      lastError: this.chromium.reason,
      lastErrorCode: this.chromium.ready ? null : GATEWAY_ERROR_CODES.CHROMIUM_UNAVAILABLE,
      reconnectAttempts: 0,
      sessionPersisted: fs.existsSync(sessionDir),
      connectedAt: null,
      updatedAt: now,
    };
  }

  getChromiumDiagnostics(): ChromiumDetectionResult {
    this.chromium = this.chromiumDetector(this.config.chromeExecutablePath);
    return this.chromium;
  }

  getSnapshot(): LocalGatewayStatusSnapshot {
    const sessionDir = this.adapter.getSessionUserDataDir();
    return {
      ...this.snapshot,
      sessionPersisted: fs.existsSync(sessionDir),
    };
  }

  subscribe(listener: (event: LocalGatewayConnectionEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }

  private emitEvent(event: LocalGatewayConnectionEvent): void {
    this.emitter.emit('event', event);
  }

  private updateSnapshot(patch: Partial<LocalGatewayStatusSnapshot>): LocalGatewayStatusSnapshot {
    const sessionDir = this.adapter.getSessionUserDataDir();
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      sessionPersisted: fs.existsSync(sessionDir),
      updatedAt: new Date().toISOString(),
    };
    this.emitEvent({
      type: 'snapshot',
      snapshot: this.getSnapshot(),
      timestamp: this.snapshot.updatedAt,
    });
    return this.getSnapshot();
  }

  private withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleMutex.then(fn, fn);
    this.lifecycleMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private createQrWaiter(): void {
    let resolveFn!: () => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    // Prevent unhandled rejection when no caller awaits it directly
    promise.catch(() => undefined);
    this.qrReceivedSignal = { promise, resolve: resolveFn, reject: rejectFn };
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.manualDisconnect) return;
    if (this.snapshot.reconnectAttempts >= 6) return;
    this.clearReconnectTimer();
    const attempt = this.snapshot.reconnectAttempts + 1;
    const delayMs = Math.min(30_000, 1500 * Math.pow(2, attempt - 1));
    this.updateSnapshot({ status: 'RECONNECTING', reconnectAttempts: attempt });
    this.reconnectTimer = setTimeout(() => {
      void this.connect(false).catch((err) => {
        this.logger.warn('Tentativa de reconexão automática falhou.', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, delayMs);
  }

  private async initializeClientInternal(): Promise<void> {
    const chromium = this.getChromiumDiagnostics();
    if (!chromium.ready || !chromium.executablePath) {
      const msg = chromium.reason || 'Nenhum navegador Chromium/Chrome detectado nesta máquina.';
      this.updateSnapshot({
        status: 'ERROR',
        whatsappConnected: false,
        chromiumReady: false,
        chromiumExecutablePath: null,
        lastError: msg,
        lastErrorCode: GATEWAY_ERROR_CODES.CHROMIUM_UNAVAILABLE,
      });
      throw new LocalGatewayDomainError(503, GATEWAY_ERROR_CODES.CHROMIUM_UNAVAILABLE, msg, true);
    }

    this.manualDisconnect = false;
    this.clearReconnectTimer();
    this.createQrWaiter();

    this.updateSnapshot({
      status: 'CONNECTING',
      whatsappConnected: false,
      chromiumReady: true,
      chromiumExecutablePath: chromium.executablePath,
      lastError: null,
      lastErrorCode: null,
    });

    await this.adapter.destroy();
    this.adapter = this.adapterFactory(this.config, this.logger);

    try {
      await this.adapter.initialize(
        {
          onQr: async (qrRaw) => {
            try {
              const qrCodeDataUrl = await QRCode.toDataURL(qrRaw, { width: 320, margin: 2 });
              const qrGeneration = this.snapshot.qrGeneration + 1;
              const qrExpiresAt = new Date(Date.now() + this.config.qrTtlMs).toISOString();
              const nextStatus: LocalGatewayConnectionStatus =
                this.snapshot.status === 'WAITING_PAIRING_CODE' ? 'WAITING_PAIRING_CODE' : 'WAITING_QR';
              this.updateSnapshot({
                status: nextStatus,
                whatsappConnected: false,
                qrCodeDataUrl,
                qrExpiresAt,
                qrGeneration,
                lastError: null,
                lastErrorCode: null,
              });
              this.emitEvent({
                type: 'qr',
                qrCodeDataUrl,
                qrExpiresAt,
                qrGeneration,
                timestamp: new Date().toISOString(),
              });
            } finally {
              this.qrReceivedSignal?.resolve();
            }
          },
          onPairingCode: (code) => {
            const pairingCodeIssuedAt = new Date().toISOString();
            this.updateSnapshot({
              status: 'WAITING_PAIRING_CODE',
              pairingCode: code,
              pairingCodeIssuedAt,
              lastError: null,
              lastErrorCode: null,
            });
            this.emitEvent({
              type: 'pairing_code',
              pairingCode: code,
              phoneMasked: this.snapshot.pairingPhoneMasked || '***',
              timestamp: pairingCodeIssuedAt,
            });
          },
          onAuthenticated: () => {
            this.updateSnapshot({
              status: 'CONNECTING',
              qrCodeDataUrl: null,
              qrExpiresAt: null,
              pairingCode: null,
              lastError: null,
              lastErrorCode: null,
            });
          },
          onAuthFailure: (message) => {
            this.qrReceivedSignal?.reject(new Error(message));
            this.updateSnapshot({
              status: 'ERROR',
              whatsappConnected: false,
              lastError: message,
              lastErrorCode: GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY,
            });
            this.emitEvent({
              type: 'error',
              code: GATEWAY_ERROR_CODES.UNAUTHORIZED_GATEWAY,
              message,
              timestamp: new Date().toISOString(),
            });
          },
          onReady: ({ phoneDigits, pushName }) => {
            this.qrReceivedSignal?.resolve();
            this.updateSnapshot({
              status: 'CONNECTED',
              whatsappConnected: true,
              connectedPhoneMasked: phoneDigits ? maskPhone(`+${phoneDigits}`) : null,
              connectedPushName: pushName,
              qrCodeDataUrl: null,
              qrExpiresAt: null,
              pairingCode: null,
              pairingCodeIssuedAt: null,
              reconnectAttempts: 0,
              connectedAt: new Date().toISOString(),
              lastError: null,
              lastErrorCode: null,
            });
          },
          onDisconnected: (reason) => {
            const wasManual = this.manualDisconnect || this.shuttingDown;
            const loggedOut = reason.toUpperCase().includes('LOGOUT');
            this.qrReceivedSignal?.reject(new Error(`WhatsApp desconectado: ${reason}`));
            this.updateSnapshot({
              status: loggedOut ? 'LOGGED_OUT' : 'DISCONNECTED',
              whatsappConnected: false,
              qrCodeDataUrl: null,
              qrExpiresAt: null,
              pairingCode: null,
              lastError: wasManual ? null : `Conexão encerrada: ${reason}`,
              lastErrorCode: wasManual ? null : GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
            });
            if (!wasManual && !loggedOut) {
              this.scheduleReconnect();
            }
          },
        },
        chromium.executablePath,
      );

      if (this.snapshot.status === 'CONNECTING' && this.qrReceivedSignal) {
        await Promise.race([
          this.qrReceivedSignal.promise,
          new Promise<void>((resolve) => setTimeout(resolve, 15_000)),
        ]).catch(() => undefined);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.qrReceivedSignal?.reject(new Error(msg));
      this.updateSnapshot({
        status: 'ERROR',
        whatsappConnected: false,
        lastError: msg,
        lastErrorCode: GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
      });
      throw new LocalGatewayDomainError(502, GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED, msg, true);
    }
  }

  async connect(forceNewQr = false): Promise<LocalGatewayStatusSnapshot> {
    return this.withMutex(async () => {
      if (this.snapshot.status === 'CONNECTED' && !forceNewQr) {
        return this.getSnapshot();
      }
      if (forceNewQr && this.snapshot.status !== 'DISCONNECTED') {
        await this.adapter.destroy();
      }
      await this.initializeClientInternal();
      return this.getSnapshot();
    });
  }

  async reconnect(): Promise<LocalGatewayStatusSnapshot> {
    return this.withMutex(async () => {
      await this.adapter.destroy();
      await this.initializeClientInternal();
      return this.getSnapshot();
    });
  }

  async requestPairingCode(rawPhoneNumber: string): Promise<{
    pairingCode: string;
    phoneMasked: string;
    snapshot: LocalGatewayStatusSnapshot;
  }> {
    const validation = validateRecipientPhone(rawPhoneNumber);
    if (!validation.valid || !validation.e164) {
      throw new LocalGatewayDomainError(
        400,
        GATEWAY_ERROR_CODES.INVALID_PHONE,
        validation.reason || 'Número de telefone inválido para pareamento.',
      );
    }
    const pairingDigits = e164ToPairingDigits(validation.e164);
    const phoneMasked = validation.masked || maskPhone(validation.e164);

    return this.withMutex(async () => {
      if (this.snapshot.status === 'CONNECTED') {
        throw new LocalGatewayDomainError(
          409,
          GATEWAY_ERROR_CODES.JOB_NOT_CANCELLABLE,
          'Este gateway local já está conectado ao WhatsApp.',
        );
      }

      if (
        this.snapshot.status === 'DISCONNECTED' ||
        this.snapshot.status === 'LOGGED_OUT' ||
        this.snapshot.status === 'ERROR'
      ) {
        await this.initializeClientInternal();
      }

      // Wait briefly for WhatsApp Web to reach unpaired QR-ready state if still initializing
      if (this.snapshot.status === 'CONNECTING' && this.qrReceivedSignal) {
        await Promise.race([
          this.qrReceivedSignal.promise,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('Tempo esgotado aguardando WhatsApp Web ficar pronto para pareamento.')), 25_000),
          ),
        ]).catch((err) => {
          throw new LocalGatewayDomainError(
            502,
            GATEWAY_ERROR_CODES.PAIRING_CODE_FAILED,
            err instanceof Error ? err.message : String(err),
            true,
          );
        });
      }

      try {
        const pairingCode = await this.adapter.requestPairingCode(pairingDigits);
        const issuedAt = new Date().toISOString();
        const updated = this.updateSnapshot({
          status: 'WAITING_PAIRING_CODE',
          pairingCode,
          pairingCodeIssuedAt: issuedAt,
          pairingPhoneMasked: phoneMasked,
          lastError: null,
          lastErrorCode: null,
        });
        this.emitEvent({
          type: 'pairing_code',
          pairingCode,
          phoneMasked,
          timestamp: issuedAt,
        });
        return {
          pairingCode,
          phoneMasked,
          snapshot: updated,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.updateSnapshot({
          lastError: msg,
          lastErrorCode: GATEWAY_ERROR_CODES.PAIRING_CODE_FAILED,
        });
        throw new LocalGatewayDomainError(
          502,
          GATEWAY_ERROR_CODES.PAIRING_CODE_FAILED,
          `Falha ao solicitar código de pareamento: ${msg}`,
          true,
        );
      }
    });
  }

  async disconnect(clearSession = false): Promise<LocalGatewayStatusSnapshot> {
    return this.withMutex(async () => {
      this.manualDisconnect = true;
      this.clearReconnectTimer();

      if (clearSession && this.snapshot.status === 'CONNECTED') {
        await this.adapter.logout();
      }
      await this.adapter.destroy();

      if (clearSession) {
        await removeDirectoryWithRetry(this.adapter.getSessionUserDataDir());
      }

      return this.updateSnapshot({
        status: clearSession ? 'LOGGED_OUT' : 'DISCONNECTED',
        whatsappConnected: false,
        connectedPhoneMasked: null,
        connectedPushName: null,
        qrCodeDataUrl: null,
        qrExpiresAt: null,
        pairingCode: null,
        pairingCodeIssuedAt: null,
        pairingPhoneMasked: null,
        connectedAt: null,
        lastError: null,
        lastErrorCode: null,
      });
    });
  }

  async sendSticker(payload: SendStickerPayload): Promise<SendStickerResult> {
    if (this.snapshot.status !== 'CONNECTED') {
      throw new LocalGatewayDomainError(
        503,
        GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
        'WhatsApp Web não está conectado neste gateway local. Faça o pareamento primeiro.',
        true,
      );
    }
    return this.adapter.sendSticker(payload);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearReconnectTimer();
    await this.withMutex(async () => {
      await this.adapter.destroy();
    });
  }
}
