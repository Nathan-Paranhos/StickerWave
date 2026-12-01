import { createHmac } from 'node:crypto';
import path from 'node:path';
import { GATEWAY_ERROR_CODES } from '@stickerwave/contracts';
import type { GatewayConfig } from '../config.js';
import type { CompositionPipeline, ProcessStickerMediaRequest } from '../media/composition-pipeline.js';
import type { GatewayDatabase } from '../storage/database.js';
import type { ProviderStatus, WhatsAppProvider } from '../whatsapp/provider.js';
import { JobDomainError } from './sticker-job-service.js';

interface ActiveSession {
  provider: WhatsAppProvider;
  lastActivity: number;
  operation?: Promise<unknown>;
}

interface SendInput extends ProcessStickerMediaRequest {
  recipient: string;
  key: string;
  kind: 'sticker' | 'sound';
}

const DISCONNECTED: ProviderStatus = {
  status: 'DISCONNECTED', linked: false, qrCodeDataUrl: null, qrExpiresAt: null,
};

export class PersonalWhatsAppService {
  private readonly active = new Map<string, ActiveSession>();
  private readonly stopSignal = new AbortController();
  private maintenance: ReturnType<typeof setInterval> | undefined;
  private uploads = 0;

  constructor(
    private readonly config: GatewayConfig,
    private readonly db: GatewayDatabase,
    private readonly pipeline: CompositionPipeline,
    private readonly createProvider: (directory: string, secret: string, claim: (jid: string) => boolean, release: () => void) => WhatsAppProvider,
    private readonly soundEnabled: boolean,
  ) {}

  start(): void {
    this.db.recoverPersonalSends();
    this.db.purgePersonalSends();
    this.maintenance = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, Math.min(30_000, this.config.userSessionIdleMs ?? 900_000));
    this.maintenance.unref();
  }

  private async sweep(): Promise<void> {
    const idleBefore = Date.now() - (this.config.userSessionIdleMs ?? 900_000);
    await Promise.allSettled([...this.active].map(async ([owner, session]) => {
      if (session.operation || session.lastActivity > idleBefore) return;
      await this.run(session, () => session.provider.disconnect(false));
      this.active.delete(owner);
    }));
    this.db.purgePersonalSends();
  }

  async stop(): Promise<void> {
    if (this.maintenance) clearInterval(this.maintenance);
    this.stopSignal.abort();
    await Promise.allSettled([...this.active.values()].map(async (session) => {
      const pending = session.operation;
      if (pending) void pending.catch(() => undefined);
      await session.provider.disconnect(false);
      await pending?.catch(() => undefined);
    }));
    this.active.clear();
  }

  private digest(purpose: string, ...values: (string | Buffer)[]): string {
    const mac = createHmac('sha256', this.config.userGatewaySecret!);
    mac.update(purpose);
    for (const value of values) {
      mac.update(String(Buffer.byteLength(value)));
      mac.update(':');
      mac.update(value);
    }
    return mac.digest('hex');
  }

  private ownerId(userId: string): string {
    return this.digest('owner', userId);
  }

  private run<T>(session: ActiveSession, fn: () => Promise<T>): Promise<T> {
    if (this.stopSignal.signal.aborted) {
      throw new JobDomainError(503, 'GW-5030', 'Serviço encerrando.');
    }
    if (session.operation) {
      throw new JobDomainError(409, 'GW-4090', 'Já existe uma operação em andamento.');
    }
    const operation = Promise.resolve().then(fn).finally(() => {
      if (session.operation === operation) session.operation = undefined;
    });
    session.operation = operation;
    return operation;
  }

  private open(owner: string): ActiveSession {
    const existing = this.active.get(owner);
    if (existing) return existing;
    if (this.active.size >= (this.config.maxUserSessions ?? 8)) {
      throw new JobDomainError(503, 'GW-5030', 'Limite de sessões simultâneas atingido. Tente novamente mais tarde.');
    }
    const provider = this.createProvider(
      path.join(this.config.dataDir, 'personal-sessions', owner),
      this.digest('credential-key', owner, this.config.sessionSecret),
      (jid) => this.db.claimPersonalAccount(owner, this.digest('account', jid)),
      () => this.db.releasePersonalAccount(owner),
    );
    const session = { provider, lastActivity: Date.now() };
    this.active.set(owner, session);
    return session;
  }

  status(userId: string) {
    const owner = this.ownerId(userId);
    const session = this.active.get(owner);
    const capabilities = session?.provider.getCapabilities() ?? {
      sticker: true,
      soundSticker: this.soundEnabled ? 'experimental' as const : 'unverified' as const,
    };
    const state = session?.provider.getStatus() ?? { ...DISCONNECTED, linked: this.db.hasPersonalAccount(owner) };
    return { ...state, capabilities };
  }

  async connect(userId: string) {
    const owner = this.ownerId(userId);
    const session = this.open(owner);
    if (session.operation) return this.status(userId);
    session.lastActivity = Date.now();
    await this.run(session, async () => {
      if (session.provider.getStatus().status === 'DISCONNECTED' && this.db.hasPersonalAccount(owner)) {
        await session.provider.restoreSession();
      }
      await session.provider.connect();
    });
    return this.status(userId);
  }

  async unlink(userId: string) {
    const owner = this.ownerId(userId);
    const session = this.open(owner);
    await this.run(session, () => session.provider.disconnect(true));
    this.db.releasePersonalAccount(owner);
    this.active.delete(owner);
    return this.status(userId);
  }

  receipt(userId: string, key: string) {
    const record = this.db.getPersonalSend(this.ownerId(userId), key);
    return record ? { status: record.status } : null;
  }

  reserveUpload(): () => void {
    if (this.uploads >= this.config.maxParallelJobs) {
      throw new JobDomainError(503, 'GW-5030', 'Processamento ocupado. Tente novamente mais tarde.');
    }
    this.uploads += 1;
    return () => { this.uploads -= 1; };
  }

  async send(userId: string, input: SendInput) {
    const owner = this.ownerId(userId);
    const fingerprint = this.digest(
      'request', input.kind, input.recipient, input.visualBytes, input.audioBytes ?? '',
      JSON.stringify(input.shapeOptions ?? null), JSON.stringify(input.audioOptions ?? null),
    );
    const prior = this.db.getPersonalSend(owner, input.key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw new JobDomainError(409, 'GW-4090', 'A chave de envio já foi usada com outra composição.');
      }
      return { status: prior.status };
    }

    const session = this.active.get(owner);
    if (!session || session.provider.getStatus().status !== 'CONNECTED') {
      throw new JobDomainError(409, 'GW-4090', 'Conecte seu WhatsApp antes de enviar.');
    }
    if (input.kind === 'sound' && session.provider.getCapabilities().soundSticker !== 'experimental') {
      throw new JobDomainError(422, 'GW-4220', 'Envio nativo com som ainda não homologado para este provedor.');
    }

    return this.run(session, async () => {
      if (!this.db.admitPersonalSend(owner, input.key, fingerprint, this.digest('recipient', input.recipient))) {
        throw new JobDomainError(429, GATEWAY_ERROR_CODES.RATE_LIMITED, 'Limite de envios atingido.');
      }
      session.lastActivity = Date.now();
      const signals = [AbortSignal.timeout(this.config.jobTimeoutMs), this.stopSignal.signal];
      if (input.signal) signals.push(input.signal);
      const signal = AbortSignal.any(signals);
      let sending = false;
      try {
        const request = { ...input, signal };
        if (input.kind === 'sound') {
          const result = await this.pipeline.process(request);
          if (!result.validation.valid) throw new Error('Invalid sound sticker.');
          signal.throwIfAborted();
          this.db.setPersonalSendStatus(owner, input.key, 'SENDING');
          sending = true;
          await session.provider.sendSoundSticker(input.recipient, {
            webpBuffer: result.webpBuffer,
            oggBuffer: result.oggBuffer,
            isAnimated: result.isAnimated,
            seconds: result.secondsField,
            waveform: result.waveform,
          });
        } else {
          const result = await this.pipeline.processInternalSticker(request, { visualOnly: true });
          if (!result.encodedSticker.validation.valid) throw new Error('Invalid conventional sticker.');
          signal.throwIfAborted();
          this.db.setPersonalSendStatus(owner, input.key, 'SENDING');
          sending = true;
          await session.provider.sendSticker(input.recipient, result.webpBuffer, result.encodedSticker.animated);
        }
        this.db.setPersonalSendStatus(owner, input.key, 'RELAYED');
        return { status: 'RELAYED' as const };
      } catch {
        const status = sending ? 'UNKNOWN' : 'FAILED';
        this.db.setPersonalSendStatus(owner, input.key, status);
        return { status };
      } finally {
        session.lastActivity = Date.now();
      }
    });
  }
}
