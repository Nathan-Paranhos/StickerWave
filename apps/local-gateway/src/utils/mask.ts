import crypto from 'node:crypto';

/**
 * Masks E.164 phone numbers so logs and status views never expose full subscriber numbers.
 * Example: "+5511999887766" -> "+5511*****7766"
 */
export function maskPhone(e164OrDigits: string | null | undefined): string {
  if (!e164OrDigits) return '***';
  const cleaned = e164OrDigits.trim();
  const prefix = cleaned.startsWith('+') ? '+' : '';
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length === 0) return '***';
  if (digits.length <= 4) return `${prefix}${'*'.repeat(Math.max(2, digits.length))}`;
  if (digits.length <= 7) {
    return `${prefix}${digits.slice(0, 2)}${'*'.repeat(digits.length - 4)}${digits.slice(-2)}`;
  }
  return `${prefix}${digits.slice(0, 4)}${'*'.repeat(digits.length - 8)}${digits.slice(-4)}`;
}

/**
 * Masks WhatsApp JIDs (`5511999887766@c.us` or `5511999887766:1@s.whatsapp.net`) preserving domain.
 */
export function maskJid(jid: string | null | undefined): string {
  if (!jid) return 'jid:unknown';
  const [userPart, domain = ''] = jid.split('@');
  if (!userPart) return 'jid:unknown';
  const baseUser = userPart.split(':')[0] ?? userPart;
  return `${maskPhone(baseUser)}${domain ? `@${domain}` : ''}`;
}

export function hashPhoneSha256(e164: string, salt = ''): string {
  return crypto.createHash('sha256').update(`${salt}:${e164}`).digest('hex').slice(0, 24);
}

/**
 * Strips raw phone numbers, gateway tokens, bearer tokens, QR data URLs, and WhatsApp media URLs from logs.
 */
export function sanitizeLogString(text: string): string {
  return text
    .replace(/(bearer\s+)[a-zA-Z0-9._\-+/=]+/gi, '$1<redacted>')
    .replace(/\bswgw_[a-zA-Z0-9._\-+/=]+/gi, 'swgw_<redacted>')
    .replace(/(x-gateway-token\s*[:=]\s*)[a-zA-Z0-9._\-+/=]+/gi, '$1<redacted>')
    .replace(/\bhttps:\/\/mmg\.whatsapp\.net\/[^\s"')]+/gi, '<redacted-wa-media-url>')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '<redacted-data-url>')
    .replace(/\+\d{8,15}/g, (match) => maskPhone(match))
    .replace(/\b(\d{10,15})(?::\d+)?@(c\.us|s\.whatsapp\.net|lid|g\.us)/g, (_m, user, dom) => `${maskPhone(user)}@${dom}`);
}
