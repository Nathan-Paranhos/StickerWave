export type MediaValidationResult =
  | { valid: true; detectedMime: string }
  | { valid: false; reason: string };

function normalizeBaseMime(raw?: string | null): string {
  if (!raw) return '';
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function detectVisualMagicMime(buffer: Buffer): string | null {
  if (buffer.byteLength >= 12) {
    if (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
      return 'video/mp4';
    }
  }

  if (
    buffer.byteLength >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  if (buffer.byteLength >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  if (buffer.byteLength >= 6) {
    const sig = buffer.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return 'image/gif';
    }
  }

  if (
    buffer.byteLength >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return 'video/webm';
  }

  return null;
}

export function detectAudioMagicMime(buffer: Buffer): string | null {
  if (buffer.byteLength >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }

  if (
    buffer.byteLength >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }

  if (buffer.byteLength >= 3) {
    if (
      buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
      (buffer[0] === 0xff && ((buffer[1] ?? 0) & 0xe0) === 0xe0)
    ) {
      return 'audio/mpeg';
    }
  }

  if (buffer.byteLength >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'audio/mp4';
  }

  if (
    buffer.byteLength >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return 'audio/webm';
  }

  return null;
}

const VISUAL_DECLARED_COMPAT: Record<string, ReadonlySet<string>> = {
  'image/webp': new Set(['image/webp']),
  'image/png': new Set(['image/png']),
  'image/jpeg': new Set(['image/jpeg', 'image/jpg']),
  'image/gif': new Set(['image/gif']),
  'video/mp4': new Set(['video/mp4']),
  'video/webm': new Set(['video/webm']),
};

const AUDIO_DECLARED_COMPAT: Record<string, ReadonlySet<string>> = {
  'audio/ogg': new Set(['audio/ogg', 'application/ogg', 'audio/opus']),
  'audio/wav': new Set(['audio/wav', 'audio/x-wav', 'audio/wave']),
  'audio/mpeg': new Set(['audio/mpeg', 'audio/mp3']),
  'audio/mp4': new Set(['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'video/mp4']),
  'audio/webm': new Set(['audio/webm', 'video/webm']),
};

export function validateVisualMedia(
  buffer: Buffer,
  declaredMime?: string | null,
): MediaValidationResult {
  if (!buffer || buffer.byteLength === 0) {
    return { valid: false, reason: 'Arquivo visual vazio.' };
  }

  const detected = detectVisualMagicMime(buffer);
  if (!detected) {
    return {
      valid: false,
      reason: 'Formato visual inválido ou não suportado (aceitos: WebP, PNG, JPEG, GIF, MP4, WebM).',
    };
  }

  const baseMime = normalizeBaseMime(declaredMime);
  if (baseMime && baseMime !== 'application/octet-stream') {
    const allowed = VISUAL_DECLARED_COMPAT[detected];
    if (!allowed || !allowed.has(baseMime)) {
      return {
        valid: false,
        reason: `MIME visual declarado ("${baseMime}") incompatível com os bytes detectados (${detected}).`,
      };
    }
  }

  return { valid: true, detectedMime: baseMime && baseMime !== 'application/octet-stream' ? baseMime : detected };
}

export function validateAudioMedia(
  buffer: Buffer,
  declaredMime?: string | null,
): MediaValidationResult {
  if (!buffer || buffer.byteLength === 0) {
    return { valid: false, reason: 'Arquivo de áudio vazio.' };
  }

  const detected = detectAudioMagicMime(buffer);
  if (!detected) {
    return {
      valid: false,
      reason: 'Formato de áudio inválido ou não suportado (aceitos: Ogg/Opus, WAV, MP3, M4A/MP4, WebM).',
    };
  }

  const baseMime = normalizeBaseMime(declaredMime);
  if (baseMime && baseMime !== 'application/octet-stream') {
    const allowed = AUDIO_DECLARED_COMPAT[detected];
    if (!allowed || !allowed.has(baseMime)) {
      return {
        valid: false,
        reason: `MIME de áudio declarado ("${baseMime}") incompatível com os bytes detectados (${detected}).`,
      };
    }
  }

  const normalizedOut =
    baseMime && baseMime !== 'application/octet-stream'
      ? (declaredMime || detected).trim().toLowerCase()
      : detected;

  return { valid: true, detectedMime: normalizedOut };
}
