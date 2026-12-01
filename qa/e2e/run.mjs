import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, '..', '..');
const HELPERS_DIR = join(E2E_DIR, 'helpers');
const TIERS_DIR = join(E2E_DIR, 'tiers');

function parseArgs(argv) {
  let harnessCheck = false;
  let headed = false;
  const tiers = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--harness-check') {
      harnessCheck = true;
    } else if (arg === '--headed') {
      headed = true;
    } else if (arg.startsWith('--tier=')) {
      const raw = arg.slice('--tier='.length);
      for (const part of raw.split(',')) {
        const num = Number(part.trim());
        if (!Number.isInteger(num) || num < 1 || num > 5) {
          throw new Error(`Invalid tier value in "${arg}". Expected 1..5.`);
        }
        tiers.add(num);
      }
    } else if (arg === '--tier') {
      const next = argv[i + 1];
      if (!next) throw new Error('Missing value after --tier');
      i += 1;
      for (const part of next.split(',')) {
        const num = Number(part.trim());
        if (!Number.isInteger(num) || num < 1 || num > 5) {
          throw new Error(`Invalid tier value "${next}". Expected 1..5.`);
        }
        tiers.add(num);
      }
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        [
          'StickerWave E2E Test Runner',
          '',
          'Usage: node qa/e2e/run.mjs [options]',
          '',
          'Options:',
          '  --harness-check   Run syntax/typecheck + harness self-check; skip unavailable legacy milestones',
          '  --tier=1[,2,...]  Filter tier test files (1..4)',
          '  --headed          Launch Chromium in headed mode (E2E_HEADED=1)',
          '',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  return { harnessCheck, headed, tiers };
}

function collectTsFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

function collectTierTestFiles(tiersFilter) {
  if (!existsSync(TIERS_DIR)) return [];
  const files = readdirSync(TIERS_DIR)
    .filter((name) => name.endsWith('.test.ts'))
    .sort();

  if (tiersFilter.size === 0) {
    return files.map((name) => join(TIERS_DIR, name));
  }

  const pattern = new RegExp(`^tier(?:${[...tiersFilter].join('|')})(?:[^0-9]|$)`, 'i');
  return files
    .filter((name) => pattern.test(name))
    .map((name) => join(TIERS_DIR, name));
}

function runSyntaxAndTypecheck() {
  process.stdout.write('[harness-check] 1/3 Checking qa/e2e/run.mjs syntax...\n');
  const syntax = spawnSync(process.execPath, ['--check', join(E2E_DIR, 'run.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (syntax.status !== 0) {
    throw new Error(`node --check failed with status ${syntax.status ?? 1}`);
  }

  const tsFiles = collectTsFiles(E2E_DIR);
  if (tsFiles.length === 0) return;

  process.stdout.write(`[harness-check] 2/3 Typechecking ${tsFiles.length} TypeScript file(s)...\n`);
  const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tscBin)) {
    throw new Error(`TypeScript compiler not found at ${tscBin}`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'stickerwave-e2e-tsc-'));
  try {
    const tempTsconfig = join(tempDir, 'tsconfig.json');
    const tsconfigData = {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        resolveJsonModule: true,
        isolatedModules: true,
        allowImportingTsExtensions: true,
        noEmit: true,
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        skipLibCheck: true,
        typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
        baseUrl: REPO_ROOT,
        paths: {
          '@stickerwave/contracts': ['./packages/contracts/src/index.ts'],
        },
      },
      files: tsFiles,
    };
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(tempTsconfig, JSON.stringify(tsconfigData, null, 2), 'utf8');

    const tscRes = spawnSync(process.execPath, [tscBin, '-p', tempTsconfig], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (tscRes.status !== 0) {
      throw new Error(`TypeScript check failed with status ${tscRes.status ?? 1}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function runHarnessSelfCheck(env) {
  process.stdout.write('[harness-check] 3/3 Running live harness self-check (Chromium, FFmpeg/FFprobe, ZIP, Cloud Media, Web API)...\n');

  const browserUrl = pathToFileURL(join(HELPERS_DIR, 'browser.ts')).href;
  const mediaUrl = pathToFileURL(join(HELPERS_DIR, 'media-fixtures.ts')).href;
  const serversUrl = pathToFileURL(join(HELPERS_DIR, 'servers.ts')).href;
  const authUrl = pathToFileURL(join(HELPERS_DIR, 'auth.ts')).href;
  const readinessUrl = pathToFileURL(join(HELPERS_DIR, 'readiness.ts')).href;

  const selfCheckScript = `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const browserMod = await import(${JSON.stringify(browserUrl)});
const mediaMod = await import(${JSON.stringify(mediaUrl)});
const serversMod = await import(${JSON.stringify(serversUrl)});
const authMod = await import(${JSON.stringify(authUrl)});
const readinessMod = await import(${JSON.stringify(readinessUrl)});

let workDirPath = '';
let browser = null;

try {
  // 1) Chromium discovery & launch
  const chromiumPath = browserMod.discoverChromiumPath();
  console.log('[harness-check] Chromium discovered:', chromiumPath);
  browser = await browserMod.launchE2EBrowser();
  console.log('[harness-check] Chromium launched:', browser.version());

  // 2) Ephemeral temp workspace & FFmpeg/FFprobe fixture synthesis
  const work = await serversMod.createE2EWorkDir('stickerwave-harness-check-');
  workDirPath = work.dir;
  const fixtures = await mediaMod.generateMediaFixtures(join(work.dir, 'fixtures'));

  const pngProbe = await mediaMod.probeMedia(fixtures.staticPng);
  assert.equal(pngProbe.streams[0]?.width, 512);
  assert.equal(pngProbe.streams[0]?.height, 512);

  const gifProbe = await mediaMod.probeMedia(fixtures.animatedGif);
  assert.equal(gifProbe.streams[0]?.codec_name, 'gif');

  const wavProbe = await mediaMod.probeMedia(fixtures.toneWav);
  assert.equal(wavProbe.streams[0]?.codec_name, 'pcm_s16le');
  assert.equal(wavProbe.streams[0]?.sample_rate, '48000');

  const mp4Probe = await mediaMod.probeMedia(fixtures.clipMp4);
  assert.ok(mp4Probe.streams.some((s) => s.codec_type === 'video' && s.width === 512));
  assert.ok(mp4Probe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));

  assert.equal(await readFile(fixtures.corruptPng, 'utf8'), 'not-a-valid-png');
  assert.equal((await readFile(fixtures.emptyBin)).byteLength, 0);
  console.log('[harness-check] FFmpeg/FFprobe fixtures verified.');

  // 3) Start Cloud Media Engine + Web App Server on ephemeral ports
  const cloud = await serversMod.startCloudMediaEngine(work.dir);
  const web = await serversMod.startWebAppServer(work.dir, {
    gatewayUrl: cloud.baseUrl,
    setWhatsappGatewayEnv: true,
  });

  const cloudHealth = await authMod.apiFetch(cloud.baseUrl, '/health');
  assert.equal(cloudHealth.status, 200);
  const cloudReady = await authMod.apiFetch(cloud.baseUrl, '/ready');
  assert.equal(cloudReady.status, 200);
  const cloudCaps = await authMod.apiFetch(cloud.baseUrl, '/api/v1/capabilities');
  assert.equal(cloudCaps.status, 200);

  // Convert PNG -> WebP and GIF -> .wastickers ZIP, verify magic bytes + ffprobe + ZIP central directory
  const pngBytes = await readFile(fixtures.staticPng);
  const webpForm = new FormData();
  webpForm.set('format', 'webp');
  webpForm.set('visual', new Blob([pngBytes], { type: 'image/png' }), 'static.png');
  const webpRes = await fetch(cloud.baseUrl + '/api/v1/media/convert', { method: 'POST', body: webpForm });
  assert.equal(webpRes.status, 200);
  const webpBuf = Buffer.from(await webpRes.arrayBuffer());
  mediaMod.assertMagicBytes(webpBuf, 'webp');
  const webpProbe = await mediaMod.probeMedia(webpBuf);
  assert.equal(webpProbe.streams[0]?.codec_name, 'webp');
  assert.equal(webpProbe.streams[0]?.width, 512);

  const gifBytes = await readFile(fixtures.repoMotionGif);
  const zipForm = new FormData();
  zipForm.set('format', 'wastickers');
  zipForm.set('title', 'Harness Check Pack');
  zipForm.set('visual', new Blob([gifBytes], { type: 'image/gif' }), 'motion.gif');
  const zipRes = await fetch(cloud.baseUrl + '/api/v1/media/convert', { method: 'POST', body: zipForm });
  assert.equal(zipRes.status, 200);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  const zipEntries = mediaMod.inspectZipEntries(zipBuf);
  const entryNames = zipEntries.map((e) => e.name);
  assert.ok(entryNames.includes('title.txt'), 'ZIP missing title.txt');
  assert.ok(entryNames.includes('tray.png'), 'ZIP missing tray.png');
  assert.ok(entryNames.includes('1.webp'), 'ZIP missing 1.webp');
  console.log('[harness-check] Cloud Media Engine + ZIP inspection verified (' + entryNames.join(', ') + ').');

  // 4) Web API + Netlify Blobs harness + Browser /whatsapp check
  const webHealth = await authMod.apiFetch(web.baseUrl, '/api/health');
  assert.equal(webHealth.status, 200);
  const reg = await authMod.registerUserApi(web.baseUrl, {
    name: 'Harness Check',
    email: 'harness-check@example.com',
    password: 'password123',
  });
  assert.equal(reg.user.email, 'harness-check@example.com');

  const netlify = await serversMod.createNetlifyWebApiHarness();
  const netlifyHealth = await netlify.callApi('/api/health');
  assert.equal(netlifyHealth.status, 200);

  const tracked = await browserMod.createTrackedContext(browser);
  const page = await tracked.newPage();
  await page.goto(web.baseUrl + '/whatsapp', { waitUntil: 'networkidle' });
  await browserMod.assertNoHorizontalOverflow(page, '/whatsapp desktop');
  await browserMod.runAxeAudit(page, { label: '/whatsapp harness-check a11y' });
  tracked.assertZeroErrors();

  // 5) Readiness probes (legacy M2/M3 checks do not establish hosted readiness)
  const m1 = readinessMod.probeLocalGatewayBuilt();
  const m2 = await readinessMod.probeUserGatewayApi(web.baseUrl, reg.cookie);
  const m3 = await readinessMod.probeRedesignedWhatsappUi(page);
  console.log('[harness-check] Milestone probes:', JSON.stringify({
    M1_localGatewayBuilt: m1.built,
    M2_legacyUserGatewayApi: m2.ready,
    M3_legacyGatewayConfigUi: m3.ready,
  }));
  if (!m1.built) console.log('[PENDING_MILESTONE:M1]', m1.reason);
  if (!m2.ready) console.log('[LEGACY_PROBE:M2]', m2.reason);
  if (!m3.ready) console.log('[LEGACY_PROBE:M3]', m3.reason);

  await tracked.close();
} finally {
  if (browser) await browser.close().catch(() => undefined);
  await serversMod.cleanupAll();
  if (workDirPath) {
    assert.equal(existsSync(workDirPath), false, 'Temp workDir should be cleaned up: ' + workDirPath);
  }
}
console.log('[harness-check] All harness self-checks passed cleanly.');
`;

  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-'],
    {
      cwd: REPO_ROOT,
      env,
      input: selfCheckScript,
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
    },
  );

  if (result.status !== 0) {
    throw new Error(`Harness self-check failed with exit code ${result.status ?? 1}`);
  }
}

function main() {
  const { harnessCheck, headed, tiers } = parseArgs(process.argv.slice(2));
  const env = {
    ...process.env,
    E2E_MODE: harnessCheck ? 'harness-check' : 'strict',
    E2E_HEADED: headed ? '1' : process.env.E2E_HEADED || '0',
  };

  if (harnessCheck) {
    runSyntaxAndTypecheck();
    runHarnessSelfCheck(env);
  }

  const tierFiles = collectTierTestFiles(tiers);
  if (tierFiles.length === 0) {
    if (harnessCheck) {
      process.stdout.write(
        '[harness-check] No tier test files found in qa/e2e/tiers/ yet; harness check completed with exit 0.\n',
      );
      process.exit(0);
    }
    process.stderr.write(
      `[strict] Error: No matching E2E tier test files found in ${TIERS_DIR}.\n`,
    );
    process.exit(1);
  }

  process.stdout.write(
    `[e2e:${env.E2E_MODE}] Running ${tierFiles.length} test file(s): ${tierFiles.map((f) => f.slice(REPO_ROOT.length + 1)).join(', ')}\n`,
  );

  const testResult = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', ...tierFiles],
    {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
      windowsHide: true,
    },
  );

  process.exit(testResult.status ?? 1);
}

main();
