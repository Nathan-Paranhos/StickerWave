import assert from 'node:assert/strict';
import test from 'node:test';
import { detectChromiumExecutable } from '../../src/browser/chromium-detector.js';

test('detectChromiumExecutable honors explicit override and surfaces honest missing path error', () => {
  const found = detectChromiumExecutable('C:\\custom\\chrome.exe', {
    fileExists: (p) => p === 'C:\\custom\\chrome.exe',
    puppeteerExecutablePath: () => 'C:\\puppeteer\\chrome.exe',
  });
  assert.equal(found.ready, true);
  assert.equal(found.source, 'explicit-override');
  assert.equal(found.executablePath, 'C:\\custom\\chrome.exe');

  const missing = detectChromiumExecutable('C:\\missing\\chrome.exe', {
    fileExists: () => false,
    puppeteerExecutablePath: () => 'C:\\puppeteer\\chrome.exe',
  });
  assert.equal(missing.ready, false);
  assert.equal(missing.source, 'explicit-override');
  assert.match(missing.reason || '', /missing\\chrome\.exe/);
});

test('detectChromiumExecutable falls back from puppeteer to system browser to playwright cache', () => {
  const fromSystem = detectChromiumExecutable(null, {
    platform: 'linux',
    env: {},
    homeDir: '/home/tester',
    puppeteerExecutablePath: () => '/no/puppeteer/chrome',
    fileExists: (p) => p === '/usr/bin/chromium',
    readDir: () => [],
  });
  assert.equal(fromSystem.ready, true);
  assert.equal(fromSystem.source, 'system-browser');
  assert.equal(fromSystem.executablePath, '/usr/bin/chromium');

  const fromPlaywright = detectChromiumExecutable(null, {
    platform: 'linux',
    env: {},
    homeDir: '/home/tester',
    puppeteerExecutablePath: () => null,
    readDir: (d) => (d === '/home/tester/.cache/ms-playwright' ? ['chromium-1254'] : []),
    fileExists: (p) => p === '/home/tester/.cache/ms-playwright/chromium-1254/chrome-linux/chrome',
  });
  assert.equal(fromPlaywright.ready, true);
  assert.equal(fromPlaywright.source, 'playwright-cache');

  const none = detectChromiumExecutable(null, {
    platform: 'linux',
    env: {},
    homeDir: '/home/tester',
    puppeteerExecutablePath: () => null,
    readDir: () => [],
    fileExists: () => false,
  });
  assert.equal(none.ready, false);
  assert.equal(none.source, 'none');
  assert.ok(none.reason);
});
