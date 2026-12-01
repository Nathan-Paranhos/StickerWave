import type { PersonalSendStatus, PersonalWhatsAppStatus } from '@stickerwave/contracts';

export class PersonalWhatsAppError extends Error {
  constructor(public readonly status: number) {
    super(`WhatsApp status ${status}`);
  }
}

async function personalRequest<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`/api/user/whatsapp/${path}`, {
    credentials: 'same-origin', cache: 'no-store', ...init,
  });
  if (!response.ok) throw new PersonalWhatsAppError(response.status);
  return response.json() as Promise<T>;
}

export function getPersonalWhatsAppStatus(signal?: AbortSignal) {
  return personalRequest<PersonalWhatsAppStatus>('status', { signal });
}

export function changePersonalWhatsApp(action: 'connect' | 'unlink', signal?: AbortSignal) {
  return personalRequest<PersonalWhatsAppStatus>(action, { method: 'POST', signal });
}

export function sendPersonalSticker(form: FormData, key: string, signal?: AbortSignal) {
  return personalRequest<{ status: PersonalSendStatus }>('send', {
    method: 'POST', body: form, headers: { 'Idempotency-Key': key }, signal,
  });
}

export function getPersonalStickerReceipt(key: string, signal?: AbortSignal) {
  return personalRequest<{ status: PersonalSendStatus }>(`receipts/${key}`, { signal });
}
