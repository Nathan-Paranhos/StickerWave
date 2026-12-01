import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';
import type { PhoneValidationResult } from '@stickerwave/contracts';
import { maskPhone } from './mask.js';

/**
 * Validates and normalizes recipient or pairing phone numbers to canonical E.164 (`+5511999887766`).
 */
export function validateRecipientPhone(
  rawInput: string,
  defaultCountry: CountryCode = 'BR',
): PhoneValidationResult {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed || trimmed.length > 32) {
    return {
      valid: false,
      e164: null,
      masked: null,
      countryCode: null,
      nationalNumber: null,
      reason: 'Número de telefone vazio ou muito longo.',
    };
  }

  if (/[^\d+\s().-]/.test(trimmed)) {
    return {
      valid: false,
      e164: null,
      masked: null,
      countryCode: null,
      nationalNumber: null,
      reason: 'Número de telefone contém caracteres inválidos.',
    };
  }

  const normalizedCandidate = trimmed.startsWith('00') ? `+${trimmed.slice(2)}` : trimmed;
  const parsed = normalizedCandidate.startsWith('+')
    ? parsePhoneNumberFromString(normalizedCandidate)
    : parsePhoneNumberFromString(normalizedCandidate, defaultCountry);

  if (!parsed || !parsed.isValid()) {
    return {
      valid: false,
      e164: null,
      masked: null,
      countryCode: parsed?.country ?? null,
      nationalNumber: null,
      reason: 'Número de telefone não é um E.164 internacional válido.',
    };
  }

  const e164 = parsed.number;
  return {
    valid: true,
    e164,
    masked: maskPhone(e164),
    countryCode: parsed.country ?? parsed.countryCallingCode,
    nationalNumber: parsed.nationalNumber,
  };
}

/**
 * Converts E.164 (`+5511999887766`) into symbol-free digits (`5511999887766`) required by
 * whatsapp-web.js `client.requestPairingCode(phoneNumber)`.
 */
export function e164ToPairingDigits(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    throw new Error('Dígitos E.164 inválidos para código de pareamento.');
  }
  return digits;
}

/**
 * Converts E.164 (`+5511999887766`) into canonical whatsapp-web.js 1:1 chat ID (`5511999887766@c.us`).
 */
export function e164ToWhatsAppWebChatId(e164: string): string {
  return `${e164ToPairingDigits(e164)}@c.us`;
}

export function normalizeJidDigits(jid: string): string | null {
  const base = jid.split('@')[0]?.split(':')[0] ?? '';
  const digits = base.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}
