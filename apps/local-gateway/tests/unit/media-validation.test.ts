import assert from 'node:assert/strict';
import test from 'node:test';
import {
  validateAudioMedia,
  validateVisualMedia,
} from '../../src/utils/media-validation.js';

test('validateVisualMedia accepts valid magic bytes and rejects HTML/corrupt payloads', () => {
  const webp = Buffer.from('524946461800000057454250565038200c000000', 'hex');
  assert.deepEqual(validateVisualMedia(webp, 'image/webp'), {
    valid: true,
    detectedMime: 'image/webp',
  });
  assert.deepEqual(validateVisualMedia(webp, 'application/octet-stream'), {
    valid: true,
    detectedMime: 'image/webp',
  });

  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  assert.deepEqual(validateVisualMedia(png, 'image/png'), {
    valid: true,
    detectedMime: 'image/png',
  });

  const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
  assert.deepEqual(validateVisualMedia(jpeg, 'image/jpeg'), {
    valid: true,
    detectedMime: 'image/jpeg',
  });

  const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii');
  assert.deepEqual(validateVisualMedia(gif, 'image/gif'), {
    valid: true,
    detectedMime: 'image/gif',
  });

  const mp4 = Buffer.from('00000018667479706d70343200000000', 'hex');
  assert.deepEqual(validateVisualMedia(mp4, 'video/mp4'), {
    valid: true,
    detectedMime: 'video/mp4',
  });

  const webm = Buffer.from('1a45dfa39f42868101', 'hex');
  assert.deepEqual(validateVisualMedia(webm, 'video/webm'), {
    valid: true,
    detectedMime: 'video/webm',
  });

  // Reject XSS HTML payload even with image/webp MIME or text/html
  const html = Buffer.from('<script>alert(1)</script>', 'utf8');
  assert.equal(validateVisualMedia(html, 'text/html').valid, false);
  assert.equal(validateVisualMedia(html, 'image/webp').valid, false);

  // Reject valid WebP bytes claiming text/html MIME
  assert.equal(validateVisualMedia(webp, 'text/html').valid, false);

  // Reject SVG
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  assert.equal(validateVisualMedia(svg, 'image/svg+xml').valid, false);
});

test('validateAudioMedia accepts Ogg/WAV/MP3/M4A/WebM and rejects arbitrary bytes', () => {
  const ogg = Buffer.from('OggS\x00\x02\x00\x00', 'ascii');
  assert.deepEqual(validateAudioMedia(ogg, 'audio/ogg; codecs=opus'), {
    valid: true,
    detectedMime: 'audio/ogg; codecs=opus',
  });

  const wav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii');
  assert.deepEqual(validateAudioMedia(wav, 'audio/wav'), {
    valid: true,
    detectedMime: 'audio/wav',
  });

  const mp3 = Buffer.from('ID3\x04\x00\x00', 'ascii');
  assert.deepEqual(validateAudioMedia(mp3, 'audio/mpeg'), {
    valid: true,
    detectedMime: 'audio/mpeg',
  });

  const m4a = Buffer.from('00000018667479704d34412000000000', 'hex');
  assert.deepEqual(validateAudioMedia(m4a, 'audio/mp4'), {
    valid: true,
    detectedMime: 'audio/mp4',
  });

  const garbage = Buffer.from('not-audio-payload', 'utf8');
  assert.equal(validateAudioMedia(garbage, 'audio/ogg').valid, false);
  assert.equal(validateAudioMedia(ogg, 'text/plain').valid, false);
});
