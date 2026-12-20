import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseManifest } from './updater.js';

const sha = 'a'.repeat(64);

test('compares versions numerically', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
  assert.equal(compareVersions('0.2.0', '1.0.0'), -1);
  assert.equal(compareVersions('kaputt', '0.0.1'), -1);
});

test('accepts only well-formed manifests', () => {
  assert.deepEqual(parseManifest({ version: '0.1.1', file: 'workbench-0.1.1.tar.gz', sha256: sha, size: 1000 })?.version, '0.1.1');
  assert.equal(parseManifest({ version: '0.1.1', file: '../evil.tar.gz', sha256: sha, size: 1000 }), null);
  assert.equal(parseManifest({ version: '0.1.1', file: 'workbench-0.1.2.tar.gz', sha256: sha, size: 1000 }), null);
  assert.equal(parseManifest({ version: '0.1.1', file: 'workbench-0.1.1.tar.gz', sha256: 'xyz', size: 1000 }), null);
  assert.equal(parseManifest({ version: '0.1.1', file: 'workbench-0.1.1.tar.gz', sha256: sha, size: 0 }), null);
  assert.equal(parseManifest(null), null);
});

// boot.mjs: starts the newest update, falls back after two failed starts.
const bootSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'boot.mjs');

function makeApp(dir: string, version: string, label: string): void {
  mkdirSync(path.join(dir, 'dist-electron', 'main'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version, type: 'module' }));
  writeFileSync(path.join(dir, 'dist-electron', 'main', 'index.js'), `console.log(${JSON.stringify(label)});`);
}

test('boot loader picks the update and falls back when it keeps failing', { skip: process.platform !== 'win32' }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-boot-'));
  try {
    const builtin = path.join(tmp, 'app');
    makeApp(builtin, '0.1.0', 'builtin');
    copyFileSync(bootSrc, path.join(builtin, 'boot.mjs'));
    const updates = path.join(tmp, 'appdata', 'Visual Workbench', 'updates');
    makeApp(path.join(updates, '0.1.1'), '0.1.1', 'update');
    writeFileSync(path.join(updates, 'active.json'), JSON.stringify({ version: '0.1.1', dir: '0.1.1' }));
    const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: path.join(tmp, 'appdata') };
    delete env['ELECTRON_RUN_AS_NODE'];
    delete env['WB_NO_UPDATES'];
    const boot = () => spawnSync(process.execPath, [path.join(builtin, 'boot.mjs')], { env, encoding: 'utf8' }).stdout.trim();
    assert.equal(boot(), 'update');
    assert.equal(boot(), 'update'); // 2nd start without "boot ok"
    assert.equal(boot(), 'builtin'); // gave up on 0.1.1
    assert.equal(JSON.parse(readFileSync(path.join(updates, 'bad.json'), 'utf8')).version, '0.1.1');
    assert.equal(boot(), 'builtin');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('boot loader ignores updates that are not newer than the built-in app', { skip: process.platform !== 'win32' }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-boot-'));
  try {
    const builtin = path.join(tmp, 'app');
    makeApp(builtin, '0.2.0', 'builtin');
    copyFileSync(bootSrc, path.join(builtin, 'boot.mjs'));
    const updates = path.join(tmp, 'appdata', 'Visual Workbench', 'updates');
    makeApp(path.join(updates, '0.1.1'), '0.1.1', 'update');
    writeFileSync(path.join(updates, 'active.json'), JSON.stringify({ version: '0.1.1', dir: '0.1.1' }));
    const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: path.join(tmp, 'appdata') };
    delete env['ELECTRON_RUN_AS_NODE'];
    const out = spawnSync(process.execPath, [path.join(builtin, 'boot.mjs')], { env, encoding: 'utf8' }).stdout.trim();
    assert.equal(out, 'builtin');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
