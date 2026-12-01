import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  GATEWAY_ERROR_CODES,
  type GatewayMetricsSnapshot,
  type StickerJobEvent,
  type StickerSendJobSummary,
} from '@stickerwave/contracts';
import type { LocalGatewayConfig } from '../config.js';
import type { GatewayLogger } from '../logger.js';
import { hashPhoneSha256 } from '../utils/mask.js';
import { validateAudioMedia, validateVisualMedia } from '../utils/media-validation.js';
import { e164ToPairingDigits, validateRecipientPhone } from '../utils/phone.js';
import { SlidingWindowRateLimiter } from '../http/security.js';
import {
  LocalGatewayDomainError,
  type LocalGatewayManager,
} from '../whatsapp/local-gateway-manager.js';

export interface EnqueueLocalStickerInput {
  idempotencyKey?: string;
  recipientPhone: string;
  visualBytes: Buffer;
  visualMime: string;
  visualName: string;
  audioBytes?: Buffer | null;
  audioMime?: string | null;
  audioName?: string | null;
  title?: string;
  author?: string;
  emojis?: string[];
}

interface InternalJobTask {
  jobId: string;
  digits: string;
  input: EnqueueLocalStickerInput;
  createdAtMs: number;
}

export class LocalStickerSendService {
  private readonly jobs = new Map<string, StickerSendJobSummary>();
  private readonly idempotencyMap = new Map<string, string>();
  private readonly emitter = new EventEmitter();
  private readonly phoneRateLimiter: SlidingWindowRateLimiter;
  private readonly queue: InternalJobTask[] = [];
  private activeWorkers = 0;
  private completedDurationsMs: number[] = [];

  constructor(
    private readonly config: LocalGatewayConfig,
    private readonly gateway: LocalGatewayManager,
    private readonly logger: GatewayLogger,
    private readonly startedAtMs = Date.now(),
  ) {
    this.phoneRateLimiter = new SlidingWindowRateLimiter(
      60 * 60 * 1000,
      this.config.rateLimitSendPerPhonePerHour,
    );
  }

  subscribeAll(listener: (event: StickerJobEvent) => void): () => void {
    this.emitter.on('job', listener);
    return () => {
      this.emitter.off('job', listener);
    };
  }

  subscribeJob(jobId: string, listener: (event: StickerJobEvent) => void): () => void {
    const channel = `job:${jobId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  getJob(jobId: string): StickerSendJobSummary | null {
    const found = this.jobs.get(jobId);
    return found ? { ...found } : null;
  }

  listRecentJobs(limit = 30): StickerSendJobSummary[] {
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit || 30)));
    return Array.from(this.jobs.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, safeLimit)
      .map((j) => ({ ...j }));
  }

  getMetrics(): GatewayMetricsSnapshot {
    const all = Array.from(this.jobs.values());
    const avg =
      this.completedDurationsMs.length > 0
        ? Math.round(
            this.completedDurationsMs.reduce((acc, v) => acc + v, 0) /
              this.completedDurationsMs.length,
          )
        : null;

    return {
      uptimeSec: Math.round((Date.now() - this.startedAtMs) / 1000),
      totalJobs: all.length,
      queuedJobs: all.filter((j) => j.status === 'QUEUED').length,
      processingJobs: all.filter(
        (j) =>
          j.status === 'VALIDATING' ||
          j.status === 'UPLOADING' ||
          j.status === 'SENDING',
      ).length,
      sentJobs: all.filter((j) => j.status === 'SENT').length,
      deliveredJobs: all.filter((j) => j.status === 'DELIVERED').length,
      failedJobs: all.filter((j) => j.status === 'FAILED').length,
      cancelledJobs: all.filter((j) => j.status === 'CANCELLED').length,
      unknownJobs: all.filter((j) => j.status === 'UNKNOWN').length,
      authorizedRecipients: 0,
      averageProcessingMs: avg,
    };
  }

  private emitJobUpdate(job: StickerSendJobSummary): void {
    const event: StickerJobEvent = {
      type: 'job',
      job: { ...job },
      timestamp: new Date().toISOString(),
    };
    this.emitter.emit('job', event);
    this.emitter.emit(`job:${job.id}`, event);
  }

  private updateJob(jobId: string, patch: Partial<StickerSendJobSummary>): StickerSendJobSummary {
    const existing = this.jobs.get(jobId);
    if (!existing) {
      throw new Error(`Job ${jobId} não encontrado.`);
    }
    const updated: StickerSendJobSummary = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.jobs.set(jobId, updated);
    this.emitJobUpdate(updated);
    return updated;
  }

  enqueue(input: EnqueueLocalStickerInput): { job: StickerSendJobSummary; deduplicated: boolean } {
    if (input.idempotencyKey) {
      const existingId = this.idempotencyMap.get(input.idempotencyKey);
      if (existingId) {
        const existingJob = this.jobs.get(existingId);
        if (existingJob) {
          return { job: { ...existingJob }, deduplicated: true };
        }
      }
    }

    const phone = validateRecipientPhone(input.recipientPhone);
    if (!phone.valid || !phone.e164) {
      throw new LocalGatewayDomainError(
        400,
        GATEWAY_ERROR_CODES.INVALID_PHONE,
        phone.reason || 'Número de destinatário inválido.',
      );
    }

    const snap = this.gateway.getSnapshot();
    if (snap.status !== 'CONNECTED') {
      throw new LocalGatewayDomainError(
        503,
        GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED,
        'Conecte seu WhatsApp Web no gateway local antes de enviar figurinhas.',
        true,
      );
    }

    if (!input.visualBytes || input.visualBytes.byteLength === 0) {
      throw new LocalGatewayDomainError(
        400,
        GATEWAY_ERROR_CODES.INVALID_MEDIA,
        'Arquivo visual obrigatório ausente (campo "visual" ou "webp").',
      );
    }

    if (input.visualBytes.byteLength > this.config.maxVisualUploadBytes) {
      throw new LocalGatewayDomainError(
        413,
        GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE,
        `Arquivo visual excedeu o limite máximo de ${this.config.maxVisualUploadBytes} bytes.`,
      );
    }

    const visualValidation = validateVisualMedia(input.visualBytes, input.visualMime);
    if (!visualValidation.valid) {
      throw new LocalGatewayDomainError(
        400,
        GATEWAY_ERROR_CODES.INVALID_MEDIA,
        visualValidation.reason,
      );
    }

    let normalizedAudioMime = input.audioMime ?? null;
    if (input.audioBytes && input.audioBytes.byteLength > 0) {
      if (input.audioBytes.byteLength > this.config.maxAudioUploadBytes) {
        throw new LocalGatewayDomainError(
          413,
          GATEWAY_ERROR_CODES.MEDIA_TOO_LARGE,
          `Arquivo de áudio/MP4 excedeu o limite máximo de ${this.config.maxAudioUploadBytes} bytes.`,
        );
      }

      const audioValidation = validateAudioMedia(input.audioBytes, input.audioMime);
      if (!audioValidation.valid) {
        throw new LocalGatewayDomainError(
          400,
          GATEWAY_ERROR_CODES.INVALID_MEDIA,
          audioValidation.reason,
        );
      }
      normalizedAudioMime = audioValidation.detectedMime;
    }

    const normalizedInput: EnqueueLocalStickerInput = {
      ...input,
      visualMime: visualValidation.detectedMime,
      audioMime: normalizedAudioMime,
    };

    const rate = this.phoneRateLimiter.consume(phone.e164);
    if (!rate.allowed) {
      throw new LocalGatewayDomainError(
        429,
        GATEWAY_ERROR_CODES.RATE_LIMITED,
        `Limite de envios para este destinatário excedido. Tente novamente em ${rate.retryAfterSec}s.`,
        true,
      );
    }

    const digits = e164ToPairingDigits(phone.e164);
    const jobId = crypto.randomUUID();
    const now = new Date().toISOString();
    const hasAudio = Boolean(input.audioBytes && input.audioBytes.byteLength > 0);
    const isAnimated =
      normalizedInput.visualMime.includes('video') ||
      normalizedInput.visualMime.includes('gif') ||
      normalizedInput.visualBytes.includes(Buffer.from('ANIM'));

    const job: StickerSendJobSummary = {
      id: jobId,
      status: 'QUEUED',
      progress: 10,
      stageLabel: hasAudio
        ? 'Na fila (WhatsApp Web + fallback de áudio)'
        : 'Na fila (WhatsApp Web)',
      recipientMasked: phone.masked || '***',
      recipientE164Hash: hashPhoneSha256(phone.e164, this.config.sessionId),
      soundStickersEnabled: false,
      stickerAnimated: isAnimated,
      durationMs: null,
      webpBytes: input.visualBytes.byteLength,
      oggBytes: hasAudio ? input.audioBytes!.byteLength : null,
      waMessageId: null,
      deliveryAckStatus: 'none',
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    this.jobs.set(jobId, job);
    if (input.idempotencyKey) {
      this.idempotencyMap.set(input.idempotencyKey, jobId);
    }
    this.emitJobUpdate(job);

    this.queue.push({
      jobId,
      digits,
      input: normalizedInput,
      createdAtMs: Date.now(),
    });
    this.pumpQueue();

    return { job: { ...job }, deduplicated: false };
  }

  private pumpQueue(): void {
    while (this.activeWorkers < this.config.maxParallelJobs && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.activeWorkers++;
      void this.runTask(task).finally(() => {
        this.activeWorkers--;
        this.pumpQueue();
      });
    }
  }

  private async runTask(task: InternalJobTask): Promise<void> {
    const { jobId, digits, input, createdAtMs } = task;
    try {
      this.updateJob(jobId, {
        status: 'SENDING',
        progress: 55,
        stageLabel: 'Enviando figurinha via whatsapp-web.js',
      });

      const result = await this.gateway.sendSticker({
        digits,
        visualBuffer: input.visualBytes,
        visualMime: input.visualMime,
        visualFilename: input.visualName,
        audioBuffer: input.audioBytes ?? null,
        audioMime: input.audioMime ?? null,
        audioFilename: input.audioName ?? null,
        title: input.title,
        author: input.author,
        emojis: input.emojis,
      });

      const elapsed = Math.max(1, Date.now() - createdAtMs);
      this.completedDurationsMs.push(elapsed);
      if (this.completedDurationsMs.length > 100) {
        this.completedDurationsMs.shift();
      }

      this.updateJob(jobId, {
        status: 'SENT',
        progress: 100,
        stageLabel: result.fallbackUsed
          ? 'Figurinha enviada + áudio/MP4 de fallback entregue'
          : 'Figurinha enviada via WhatsApp Web',
        waMessageId: result.stickerMessageId,
        deliveryAckStatus: 'server',
        completedAt: new Date().toISOString(),
      });
    } catch (err) {
      const code =
        err instanceof LocalGatewayDomainError
          ? err.code
          : GATEWAY_ERROR_CODES.WHATSAPP_NOT_CONNECTED;
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn('Falha ao enviar figurinha pelo gateway local.', {
        jobId,
        code,
        error: message,
      });
      this.updateJob(jobId, {
        status: 'FAILED',
        progress: 100,
        stageLabel: 'Falha no envio via WhatsApp Web',
        errorCode: code,
        errorMessage: message,
        completedAt: new Date().toISOString(),
      });
    }
  }
}
