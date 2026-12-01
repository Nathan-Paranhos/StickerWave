import { prepareWAMessageMedia } from '@whiskeysockets/baileys';
import type { ProviderStatus, WhatsAppProvider } from './provider.js';
import type { WhatsAppConnectionManager } from './connection-manager.js';
import type { SoundStickerPayloadInput } from './sound-sticker-protocol.js';

export class BaileysProvider implements WhatsAppProvider {
  constructor(
    private readonly manager: WhatsAppConnectionManager,
    private readonly experimentalSound: boolean,
  ) {}

  async connect(): Promise<ProviderStatus> {
    const state = this.getStatus();
    if (state.status === 'WAITING_QR' && !state.qrCodeDataUrl) await this.manager.disconnect();
    if (state.status !== 'CONNECTING' && state.status !== 'RECONNECTING'
      && !(state.status === 'WAITING_QR' && state.qrCodeDataUrl)) {
      await this.manager.connect();
    }
    return this.getStatus();
  }

  async restoreSession(): Promise<ProviderStatus> {
    await this.manager.restoreSession();
    return this.getStatus();
  }

  async disconnect(unlink: boolean): Promise<void> {
    await this.manager.disconnect(unlink);
  }

  getStatus(): ProviderStatus {
    const snapshot = this.manager.getSnapshot();
    const validQr = snapshot.status === 'WAITING_QR' && snapshot.qrExpiresAt
      && Date.parse(snapshot.qrExpiresAt) > Date.now();
    return {
      status: snapshot.status,
      linked: snapshot.sessionPersisted,
      qrCodeDataUrl: validQr ? snapshot.qrCodeDataUrl : null,
      qrExpiresAt: validQr ? snapshot.qrExpiresAt : null,
    };
  }

  getCapabilities(): ReturnType<WhatsAppProvider['getCapabilities']> {
    return { sticker: true, soundSticker: this.experimentalSound ? 'experimental' : 'unverified' };
  }

  async sendSticker(e164: string, webp: Buffer, isAnimated: boolean): Promise<void> {
    await this.manager.sendVisualStickerToRecipient(e164, async (upload) => {
      return prepareWAMessageMedia({ sticker: webp, isAnimated }, { upload });
    });
  }

  async sendSoundSticker(e164: string, payload: SoundStickerPayloadInput): Promise<void> {
    if (!this.experimentalSound) throw new Error('Native sound sticker sending is unavailable.');
    await this.manager.sendSoundStickerToRecipient({ e164, payload });
  }
}
