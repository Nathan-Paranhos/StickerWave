import type { PersonalWhatsAppStatus } from '@stickerwave/contracts';
import type { SoundStickerPayloadInput } from './sound-sticker-protocol.js';

export type ProviderStatus = Omit<PersonalWhatsAppStatus, 'capabilities'>;

export interface WhatsAppProvider {
  connect(): Promise<ProviderStatus>;
  disconnect(unlink: boolean): Promise<void>;
  getStatus(): ProviderStatus;
  restoreSession(): Promise<ProviderStatus>;
  sendSticker(e164: string, webp: Buffer, isAnimated: boolean): Promise<void>;
  sendSoundSticker(e164: string, payload: SoundStickerPayloadInput): Promise<void>;
  getCapabilities(): PersonalWhatsAppStatus['capabilities'];
}
