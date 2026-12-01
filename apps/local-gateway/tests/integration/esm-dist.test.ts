import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(THIS_DIR, '../..');

test('Compiled dist/index.js loads cleanly in Node ESM without whatsapp-web.js named-export SyntaxError', async () => {
  const distEntry = path.join(PKG_ROOT, 'dist', 'index.js');
  if (!fs.existsSync(distEntry)) {
    await execFileAsync('npm', ['run', 'build'], { cwd: PKG_ROOT, shell: process.platform === 'win32' });
  }

  const distUrl = new URL(`file:///${distEntry.replace(/\\/g, '/')}`).href;
  const script = `
    import(${JSON.stringify(distUrl)}).then((mod) => {
      if (typeof mod.createLocalGatewayRuntime !== 'function') throw new Error('missing createLocalGatewayRuntime');
      if (typeof mod.RealWhatsAppWebAdapter !== 'function') throw new Error('missing RealWhatsAppWebAdapter');
      if (typeof mod.detectChromiumExecutable !== 'function') throw new Error('missing detectChromiumExecutable');
      console.log('ESM_DIST_OK');
    });
  `;

  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: PKG_ROOT,
  });
  assert.match(stdout, /ESM_DIST_OK/);
});
