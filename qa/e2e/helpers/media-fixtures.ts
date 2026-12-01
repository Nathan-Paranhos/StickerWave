import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface GeneratedMediaFixtures {
  dir: string;
  staticPng: string;
  animatedGif: string;
  toneWav: string;
  longToneWav: string;
  clipMp4: string;
  corruptPng: string;
  emptyBin: string;
  repoTransparencyPng: string;
  repoMotionGif: string;
  repoVideoWebm: string;
  repoPopWav: string;
}

export interface FFprobeStream {
  index?: number;
  codec_name?: string;
  codec_type?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
  [key: string]: unknown;
}

export interface FFprobeResult {
  format: {
    filename?: string;
    format_name?: string;
    duration?: string;
    size?: string;
    [key: string]: unknown;
  };
  streams: FFprobeStream[];
}

export interface ZipEntryInfo {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Buffer;
}

export type MagicByteKind = 'webp' | 'ogg' | 'mp4' | 'zip' | 'png';

function ffmpegBinary(): string {
  return process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
}

function ffprobeBinary(): string {
  return process.env.FFPROBE_PATH?.trim() || 'ffprobe';
}

async function runFfmpeg(args: string[]): Promise<void> {
  await execFileAsync(ffmpegBinary(), args, {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function generateMediaFixtures(dir: string): Promise<GeneratedMediaFixtures> {
  await mkdir(dir, { recursive: true });

  const staticPng = join(dir, 'static.png');
  const animatedGif = join(dir, 'animated.gif');
  const toneWav = join(dir, 'tone.wav');
  const longToneWav = join(dir, 'longTone.wav');
  const clipMp4 = join(dir, 'clip.mp4');
  const corruptPng = join(dir, 'corrupt.png');
  const emptyBin = join(dir, 'empty.bin');

  await Promise.all([
    runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x22cc88:s=512x512:d=0.1',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      staticPng,
    ]),
    runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=512x512:r=10:d=1',
      animatedGif,
    ]),
    runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=520:sample_rate=48000:duration=0.8',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      toneWav,
    ]),
    runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=20',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      longToneWav,
    ]),
    runFfmpeg([
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0xc9f45a:s=512x512:r=24:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-shortest',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      clipMp4,
    ]),
    writeFile(corruptPng, 'not-a-valid-png', 'utf8'),
    writeFile(emptyBin, Buffer.alloc(0)),
  ]);

  return {
    dir,
    staticPng,
    animatedGif,
    toneWav,
    longToneWav,
    clipMp4,
    corruptPng,
    emptyBin,
    repoTransparencyPng: resolve(REPO_ROOT, 'qa', 'fixtures', 'transparency.png'),
    repoMotionGif: resolve(REPO_ROOT, 'qa', 'fixtures', 'motion.gif'),
    repoVideoWebm: resolve(REPO_ROOT, 'qa', 'fixtures', 'video.webm'),
    repoPopWav: resolve(REPO_ROOT, 'public', 'sounds', 'pop.wav'),
  };
}

export async function probeMedia(bufferOrPath: Buffer | Uint8Array | string): Promise<FFprobeResult> {
  let targetPath: string;
  let tempDir: string | null = null;

  if (typeof bufferOrPath === 'string') {
    targetPath = bufferOrPath;
  } else {
    tempDir = await mkdtemp(join(tmpdir(), 'stickerwave-ffprobe-'));
    targetPath = join(tempDir, 'probe.bin');
    await writeFile(targetPath, Buffer.from(bufferOrPath));
  }

  try {
    const { stdout } = await execFileAsync(
      ffprobeBinary(),
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', targetPath],
      {
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const parsed = JSON.parse(stdout) as Partial<FFprobeResult>;
    return {
      format: parsed.format ?? {},
      streams: Array.isArray(parsed.streams) ? parsed.streams : [],
    };
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function assertMagicBytes(buf: Buffer | Uint8Array, kind: MagicByteKind): void {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const headHex = buffer.subarray(0, 16).toString('hex');

  switch (kind) {
    case 'webp':
      assert.ok(
        buffer.length >= 12 &&
          buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
          buffer.subarray(8, 12).toString('ascii') === 'WEBP',
        `Expected WebP magic bytes (RIFF....WEBP), got ${headHex}`,
      );
      break;
    case 'ogg':
      assert.ok(
        buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OggS',
        `Expected Ogg magic bytes (OggS), got ${headHex}`,
      );
      break;
    case 'mp4':
      assert.ok(
        buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp',
        `Expected MP4 ftyp box at offset 4, got ${headHex}`,
      );
      break;
    case 'zip':
      assert.ok(
        buffer.length >= 4 &&
          buffer[0] === 0x50 &&
          buffer[1] === 0x4b &&
          ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06)),
        `Expected ZIP magic bytes (PK\\x03\\x04), got ${headHex}`,
      );
      break;
    case 'png': {
      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.ok(
        buffer.length >= 8 && buffer.subarray(0, 8).equals(pngSig),
        `Expected PNG magic bytes, got ${headHex}`,
      );
      break;
    }
  }
}

export function inspectZipEntries(buf: Buffer | Uint8Array): ZipEntryInfo[] {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  assertMagicBytes(buffer, 'zip');

  // Locate End of Central Directory (0x06054b50) scanning backwards from EOF (max comment 65535 bytes)
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP End of Central Directory record not found');

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  assert.ok(
    centralDirOffset + centralDirSize <= eocdOffset,
    `Invalid ZIP central directory bounds: offset=${centralDirOffset}, size=${centralDirSize}, eocd=${eocdOffset}`,
  );

  const entries: ZipEntryInfo[] = [];
  let cursor = centralDirOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    assert.ok(cursor + 46 <= buffer.length, `Truncated ZIP central directory header at index ${index}`);
    assert.equal(
      buffer.readUInt32LE(cursor),
      0x02014b50,
      `Invalid central directory file header signature at offset ${cursor}`,
    );

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLen);
    assert.ok(
      localHeaderOffset + 30 <= buffer.length,
      `Invalid local header offset for ZIP entry "${name}"`,
    );
    assert.equal(
      buffer.readUInt32LE(localHeaderOffset),
      0x04034b50,
      `Invalid local file header signature for ZIP entry "${name}"`,
    );

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    assert.ok(dataEnd <= buffer.length, `Truncated ZIP data for entry "${name}"`);

    const rawSlice = buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (compressionMethod === 0) {
      data = Buffer.from(rawSlice);
    } else if (compressionMethod === 8) {
      data = inflateRawSync(rawSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for entry "${name}"`);
    }

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      data,
    });

    cursor += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}
