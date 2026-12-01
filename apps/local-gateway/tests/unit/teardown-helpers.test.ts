import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearStaleChromiumLocks } from '../../src/browser/chromium-detector.js';
import {
  waitForBrowserProcessExit,
  waitForLockfileReleased,
} from '../../src/whatsapp/client-adapter.js';

test('waitForBrowserProcessExit resolves immediately if process already exited and waits for async exit event otherwise', async () => {
  const alreadyExited = Object.assign(new EventEmitter(), {
    exitCode: 0,
    signalCode: null,
  });
  assert.equal(
    await waitForBrowserProcessExit(
      alreadyExited as unknown as Parameters<typeof waitForBrowserProcessExit>[0],
      50,
    ),
    true,
  );

  const pending = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  setTimeout(() => {
    pending.exitCode = 0;
    pending.emit('exit', 0, null);
  }, 40);
  assert.equal(
    await waitForBrowserProcessExit(
      pending as unknown as Parameters<typeof waitForBrowserProcessExit>[0],
      500,
    ),
    true,
  );

  const hung = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  assert.equal(
    await waitForBrowserProcessExit(
      hung as unknown as Parameters<typeof waitForBrowserProcessExit>[0],
      40,
    ),
    false,
  );
});

test('waitForLockfileReleased returns when lockfile is absent or unlocked, and clearStaleChromiumLocks cleans unlocked lockfile', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swgw-lock-unit-'));
  const lockPath = path.join(tempDir, 'lockfile');
  const singletonPath = path.join(tempDir, 'SingletonLock');

  try {
    // Absent lockfile returns immediately
    await waitForLockfileReleased(lockPath, 100);

    // Existing unlocked lockfile is readable/writable and cleared by clearStaleChromiumLocks
    fs.writeFileSync(lockPath, '');
    fs.writeFileSync(singletonPath, '1234');
    await waitForLockfileReleased(lockPath, 100);

    const removed = clearStaleChromiumLocks(tempDir);
    assert.ok(removed.includes('lockfile'));
    assert.ok(removed.includes('SingletonLock'));
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(singletonPath), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
