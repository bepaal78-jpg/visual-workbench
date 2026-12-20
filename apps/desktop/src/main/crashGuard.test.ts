import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReloadGuard, recordGpuCrash, shouldDisableGpuForNextLaunch } from './crashGuard.js';

test('ReloadGuard applies exponential backoff, caps retries in window, and recovers after window/reset', () => {
  let now = 10_000;
  const guard = new ReloadGuard({
    windowMs: 60_000,
    maxReloads: 3,
    baseDelayMs: 500,
    maxDelayMs: 2_000,
    now: () => now,
  });

  assert.deepEqual(guard.record('main'), { allow: true, delayMs: 500, attempt: 1 });
  now += 1_000;
  assert.deepEqual(guard.record('main'), { allow: true, delayMs: 1_000, attempt: 2 });
  now += 1_000;
  assert.deepEqual(guard.record('main'), { allow: true, delayMs: 2_000, attempt: 3 });
  now += 1_000;
  assert.deepEqual(guard.record('main'), { allow: false, delayMs: 0, attempt: 4 });

  // Other keys remain independent.
  assert.deepEqual(guard.record('desktop'), { allow: true, delayMs: 500, attempt: 1 });

  // After the sliding window passes, automatic reload is allowed again.
  now += 61_000;
  assert.deepEqual(guard.record('main'), { allow: true, delayMs: 500, attempt: 1 });

  guard.reset('main');
  assert.deepEqual(guard.record('main'), { allow: true, delayMs: 500, attempt: 1 });
});

test('GPU crash tracker enables software fallback after repeated crashes within window', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-gpu-'));
  try {
    assert.equal(shouldDisableGpuForNextLaunch(dir, 1_000), false);
    assert.equal(recordGpuCrash(dir, 1_000), false);
    assert.equal(shouldDisableGpuForNextLaunch(dir, 2_000), false);
    assert.equal(recordGpuCrash(dir, 2_000), true);
    assert.equal(shouldDisableGpuForNextLaunch(dir, 3_000), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
