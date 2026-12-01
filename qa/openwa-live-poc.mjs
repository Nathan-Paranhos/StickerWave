import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateMediaFixtures, probeMedia } from './e2e/helpers/media-fixtures.ts';

const OPENWA_VERSION = '5.15.0';
const SESSION_ID = 'stickerwave-poc';
const PHONE = /^[1-9][0-9]{6,14}$/;
const SEND_CODES = new Set([
  'CANCELLED', 'INVALID_ARGUMENT', 'INVALID_SEND_RESULT', 'LICENSE_REQUIRED',
  'RUNTIME_UNAVAILABLE', 'SEND_FAILED', 'SEND_UNCONFIRMED', 'SOUND_STICKER_UNSUPPORTED',
]);

async function readSdk(sdkDir) {
  const requireFromSdk = createRequire(join(sdkDir, 'package.json'));
  const entry = requireFromSdk.resolve('@open-wa/wa-automate');
  const pkg = JSON.parse(await readFile(join(dirname(entry), '..', 'package.json'), 'utf8'));
  if (pkg.name !== '@open-wa/wa-automate' || pkg.version !== OPENWA_VERSION) {
    throw new Error('OPENWA_VERSION_MISMATCH');
  }
  // Load the embedded SDK packages without starting the Easy API and archive CLI.
  const resolveFromSdk = createRequire(entry);
  const [core, client, driver] = await Promise.all(
    ['@open-wa/core', '@open-wa/client', '@open-wa/driver-puppeteer']
      .map((name) => import(pathToFileURL(resolveFromSdk.resolve(name)).href)),
  );
  return { createClient: core.createClient, Client: client.Client, PuppeteerDriver: driver.PuppeteerDriver };
}

async function worker({ mode, sdkDir, chrome, sender, recipient, fixtures }) {
  let stage = 'sdk';
  let client;
  let core;
  let sawQr = false;
  const sendCancelled = new AbortController();
  process.on('message', (message) => {
    if (message === 'cancel') {
      sendCancelled.abort();
      void core?.stop('stickerwave-poc-cancelled').catch(() => undefined);
    }
  });
  try {
    const { createClient, Client, PuppeteerDriver } = await readSdk(sdkDir);
    stage = 'startup';
    core = await createClient({
      driver: new PuppeteerDriver(),
      headless: mode === '--probe',
      executablePath: chrome,
      sessionId: SESSION_ID,
      sessionDataPath: process.cwd(),
      sessionDataEncryptionKey: randomBytes(32).toString('base64'),
      authTimeoutMs: 30_000,
      qrTimeoutMs: mode === '--probe' ? 15_000 : 180_000,
      logConsole: false,
      logConsoleErrors: false,
      blockCrashLogs: true,
      eventMode: false,
    });
    core.events.on('launch.auth.qr.generated', (event) => {
      if (!sawQr && typeof event.details?.qr === 'string' && event.details.qr.length > 0) {
        sawQr = true;
        process.send('qr');
      }
    });
    client = new Client({ client: core, transport: core.getTransport() });
    sendCancelled.signal.throwIfAborted();
    await client.start();
    if (mode === '--probe') throw new Error('UNEXPECTED_AUTHENTICATION');
    if (!sawQr || core.getState() !== 'READY' || !core.getReadiness().exposureSafe) {
      throw new Error('WA_NOT_READY');
    }
    stage = 'sender';
    const linkedNumber = await client.getHostNumber();
    if (typeof linkedNumber !== 'string' || linkedNumber.replace(/^\+|@c\.us$/g, '') !== sender) {
      throw new Error('SENDER_MISMATCH');
    }
    process.send('ready');
    const to = `${recipient}@c.us`;
    stage = 'image-audio';
    const options = { signal: sendCancelled.signal, pack: 'StickerWave QA' };
    const imageId = await client.sendSticker(to, fixtures.staticPng, {
      ...options, audio: fixtures.toneWav,
    });
    if (typeof imageId !== 'string' || !imageId) throw new Error('INVALID_SEND_RESULT');
    process.send('image-audio-accepted');

    stage = 'video-audio';
    const videoId = await client.sendSticker(to, fixtures.clipMp4, {
      ...options, trim: [0, 800], audio: true,
    });
    if (typeof videoId !== 'string' || !videoId || videoId === imageId) {
      throw new Error('INVALID_SEND_RESULT');
    }
    process.send('video-audio-accepted');
  } catch (error) {
    // In probe mode the QR event proves startup reached pairing. No scan is expected.
    if (mode === '--probe' && stage === 'startup' && sawQr && core?.getState() !== 'READY') return;
    const code = SEND_CODES.has(error?.code) ? error.code : 'FAILED';
    const submitting = stage === 'image-audio' || stage === 'video-audio';
    const outcome = !submitting || error?.outcome === 'not_sent' ? 'not_sent' : 'unknown';
    process.send({ stage, code, outcome });
    process.exitCode = 1;
  } finally {
    try {
      if (client) await client.stop('stickerwave-poc-finished');
      else if (core) await core.stop('stickerwave-poc-finished');
    } catch {
      process.send('stop-failed');
      process.exitCode = 1;
    }
    process.disconnect();
  }
}

async function runWorker(request, workDir) {
  const env = { ...process.env };
  delete env.STICKERWAVE_POC_SENDER;
  delete env.STICKERWAVE_POC_RECIPIENT;
  const child = fork(fileURLToPath(import.meta.url), ['--worker'], {
    cwd: workDir,
    env,
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  const messages = {
    qr: 'QR real emitido. O conteúdo permaneceu privado.',
    ready: 'Conta emissora autorizada conectada.',
    'image-audio-accepted': 'WhatsApp retornou um ID para imagem com áudio.',
    'video-audio-accepted': 'WhatsApp retornou um ID para vídeo com áudio próprio.',
    'stop-failed': 'Falha ao fechar a sessão de PoC.',
  };
  child.on('message', (event) => {
    if (Object.hasOwn(messages, event)) console.log(messages[event]);
    else if (event?.stage) console.error(`OpenWA ${event.stage} ${event.code} ${event.outcome}`);
  });
  const cancel = () => {
    if (child.connected) child.send('cancel', () => undefined);
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    await new Promise((finished, failed) => {
      child.once('error', failed);
      child.once('exit', (code) => {
        if (code === 0) finished();
        else failed(new Error('OPENWA_WORKER_FAILED'));
      });
      child.send(request);
    });
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

async function main(mode) {
  if (process.argv.length !== 3 || !['--prepare', '--probe', '--send'].includes(mode)) {
    console.error('Uso: node qa/openwa-live-poc.mjs --prepare | --probe | --send');
    process.exitCode = 1;
    return;
  }
  const sender = process.env.STICKERWAVE_POC_SENDER;
  const recipient = process.env.STICKERWAVE_POC_RECIPIENT;
  if (mode === '--send' && (
    process.env.STICKERWAVE_POC_AUTHORIZED !== 'yes' ||
    !PHONE.test(sender ?? '') || !PHONE.test(recipient ?? '') || sender === recipient
  )) {
    console.error('Confirme a autorização de dois números de teste distintos antes de usar --send.');
    process.exitCode = 1;
    return;
  }
  const sdkDir = process.env.STICKERWAVE_POC_OPENWA_DIR ?? '';
  const chrome = process.env.STICKERWAVE_POC_CHROME ?? '';
  if (mode !== '--prepare' && (
    !isAbsolute(sdkDir) || !isAbsolute(chrome) || !await stat(chrome).then((file) => file.isFile(), () => false)
  )) {
    console.error('Informe caminhos absolutos para o SDK OpenWA e o executável do Chrome.');
    process.exitCode = 1;
    return;
  }

  const tempRoot = resolve(tmpdir());
  const workDir = await mkdtemp(join(tempRoot, 'sw-openwa-poc-'));
  try {
    let fixtures;
    if (mode !== '--probe') {
      fixtures = await generateMediaFixtures(join(workDir, 'fixtures'));
      const [png, wav, mp4] = await Promise.all(
        [fixtures.staticPng, fixtures.toneWav, fixtures.clipMp4].map(probeMedia),
      );
      if (!png.streams.some((stream) => stream.codec_name === 'png') ||
          !wav.streams.some((stream) => stream.codec_type === 'audio') ||
          !['audio', 'video'].every((type) => mp4.streams.some((stream) => stream.codec_type === type))) {
        throw new Error('FIXTURE_VERIFICATION_FAILED');
      }
      console.log('FFmpeg e FFprobe confirmaram PNG, áudio WAV e MP4 com áudio original.');
    }
    if (mode !== '--prepare') {
      await runWorker({ mode, sdkDir, chrome, sender, recipient, fixtures }, workDir);
    }
  } finally {
    if (dirname(workDir) !== tempRoot || !basename(workDir).startsWith('sw-openwa-poc-')) {
      throw new Error('UNSAFE_TEMP_DIRECTORY');
    }
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (process.argv[2] === '--worker' && process.send) {
  process.once('message', (request) => void worker(request));
} else {
  try {
    await main(process.argv[2]);
  } catch {
    console.error('A execução não concluiu. Confira o estágio e confirme o chat antes de repetir um envio.');
    process.exitCode = 1;
  }
}
