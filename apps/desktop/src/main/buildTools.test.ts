import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BuildTools, defaultToolsDir, fetchVerified, neededTools, readNeeds } from './buildTools.js';
import { copyDirFor, depsMissing, installCommands, markDeps, readAndroidOptions, syncCopy } from './tauriBuild.js';

const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), 'wb-tools-'));
const put = (root: string, file: string, text = ''): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};

test('tools folder avoids spaces and umlauts (the NDK cannot handle them)', () => {
  assert.equal(defaultToolsDir({ LOCALAPPDATA: 'C:\\Users\\anna\\AppData\\Local' }, 'win32'), 'C:\\Users\\anna\\AppData\\Local\\VWB');
  assert.equal(defaultToolsDir({ LOCALAPPDATA: 'C:\\Users\\Anna Müller\\AppData\\Local', SystemDrive: 'D:' }, 'win32'), 'D:\\VisualWorkbench');
});

test('needs come from the project: compileSdk, OpenSSL, kind', () => {
  const dir = tmp();
  try {
    put(dir, 'src-tauri/gen/android/app/build.gradle.kts', 'android {\n  compileSdk = 34\n}');
    put(dir, 'src-tauri/Cargo.lock', '[[package]]\nname = "openssl-src"\n');
    const n = readNeeds('tauri', dir);
    assert.deepEqual(n, { kind: 'tauri', compileSdk: 34, openssl: true });
    assert.deepEqual(neededTools(n, 'win32'), ['devmode', 'jdk', 'sdk', 'ndk', 'node', 'rust', 'openssl']);
    assert.deepEqual(neededTools(readNeeds(null, null), 'win32'), ['jdk', 'sdk']);
    put(dir, 'app/build.gradle', 'android {\n  compileSdkVersion 33\n}');
    assert.equal(readNeeds('gradle', dir).compileSdk, 33);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finds own tools and puts them into the build environment', () => {
  const dir = tmp();
  const x = process.platform === 'win32' ? '.exe' : '';
  const tools = new BuildTools({ dir, onlyOwn: true, env: { PATH: 'P' }, onStatus: () => undefined, log: () => undefined });
  try {
    const needs = { kind: 'gradle' as const, compileSdk: 36, openssl: false };
    assert.deepEqual(tools.check(needs).missing, ['jdk', 'sdk']);
    put(dir, 'jdk/release', 'JAVA_VERSION="21.0.1"');
    put(dir, `jdk/bin/javac${x}`);
    put(dir, `sdk/platform-tools/adb${x}`);
    put(dir, 'sdk/platforms/android-36/android.jar');
    put(dir, 'sdk/build-tools/35.0.0/x');
    assert.deepEqual(tools.check(needs).missing, ['sdk'], 'licences not accepted yet');
    put(dir, 'sdk/licenses/android-sdk-license', 'x');
    assert.deepEqual(tools.check(needs).missing, []);
    assert.deepEqual(tools.missingFor({ ...needs, compileSdk: 30 }), ['Android SDK']);
    const env = tools.buildEnv(needs);
    assert.equal(env['JAVA_HOME'], path.join(dir, 'jdk'));
    assert.equal(env['ANDROID_HOME'], path.join(dir, 'sdk'));
    assert.ok(env['PATH']!.startsWith(path.join(dir, 'jdk', 'bin')) && env['PATH']!.endsWith('P'));
    assert.match(env['GRADLE_OPTS']!, /daemon\.registry\.base=.+gradle-daemon/);
    // Someone else's MinGW must not get between Rust and its own linker.
    for (const f of ['rust/cargo/bin/cargo.exe', 'rust/rustup/toolchains/x/y', 'msys64/mingw64/bin/dlltool.exe', 'jdk/bin/javac.exe', 'sdk/platform-tools/adb.exe', 'strawberry/gcc.exe', 'good/tool.exe']) put(dir, f);
    const win = new BuildTools({ dir, onlyOwn: true, platform: 'win32', env: { Path: `${path.join(dir, 'strawberry')};${path.join(dir, 'good')}` }, onStatus: () => undefined, log: () => undefined });
    const p = win.buildEnv({ kind: 'tauri', compileSdk: 36, openssl: false })['Path']!.split(';');
    assert.ok(p.includes(path.join(dir, 'good')) && p.includes(path.join(dir, 'rust', 'cargo', 'bin')) && !p.includes(path.join(dir, 'strawberry')));
    put(dir, 'jdk/release', 'JAVA_VERSION="1.8.0"');
    assert.deepEqual(tools.check(needs).missing, ['jdk'], 'Java 8 is too old');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloads are only accepted with the right checksum', async () => {
  const dir = tmp();
  const body = Buffer.alloc(300_000, 7);
  let hits = 0;
  const srv = http.createServer((_q, s) => (hits++, s.end(body)));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/x.zip`;
  const hash = createHash('sha256').update(body).digest('hex');
  const signal = new AbortController().signal;
  try {
    const file = path.join(dir, 'x.zip');
    await assert.rejects(fetchVerified({ url, hash: '0'.repeat(64) }, file, () => undefined, signal), /Prüfsumme/);
    assert.equal(existsSync(file), false);
    await fetchVerified({ url, hash }, file, () => undefined, signal);
    assert.equal(readFileSync(file).length, body.length);
    await fetchVerified({ url, hash }, file, () => undefined, signal);
    assert.equal(hits, 2, 'a complete download is not fetched again');
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('build copy: only changes, keeps build output, drops deleted files', async () => {
  const a = tmp();
  const b = path.join(tmp(), 'copy');
  try {
    put(a, 'src/x.ts', '1');
    put(a, 'src/y.ts', '1');
    put(a, 'node_modules/z/i.js', '1');
    put(a, 'src-tauri/gen/android/local.properties', 'sdk.dir=/server/sdk');
    assert.deepEqual(await syncCopy(a, b), { copied: 2, removed: 0 });
    put(b, 'src-tauri/target/out', 'built');
    put(a, 'src/x.ts', '22');
    rmSync(path.join(a, 'src/y.ts'));
    assert.deepEqual(await syncCopy(a, b), { copied: 1, removed: 1 });
    assert.equal(readFileSync(path.join(b, 'src/x.ts'), 'utf8'), '22');
    assert.ok(existsSync(path.join(b, 'src-tauri/target/out')));
    assert.ok(!existsSync(path.join(b, 'src/y.ts')) && !existsSync(path.join(b, 'node_modules')));
    assert.match(copyDirFor('T', a), /b.[0-9a-f]{8}$/);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(path.dirname(b), { recursive: true, force: true });
  }
});

test('packages: command per lock file, installed again only when it changed', () => {
  const dir = tmp();
  try {
    assert.equal(depsMissing(dir, true), false, 'no package.json = nothing to install');
    put(dir, 'package.json', '{"packageManager":"pnpm@9.1.2"}');
    assert.match(installCommands(dir).cmds[0]!, /^npm install/);
    put(dir, 'pnpm-lock.yaml', 'a');
    assert.deepEqual(installCommands(dir).cmds, ['npx --yes pnpm@9.1.2 install --frozen-lockfile']);
    assert.equal(depsMissing(dir, true), true);
    mkdirSync(path.join(dir, 'node_modules'));
    markDeps(dir);
    assert.equal(depsMissing(dir, true), false);
    put(dir, 'pnpm-lock.yaml', 'b');
    assert.equal(depsMissing(dir, true), true);
    put(dir, '.workbench.json', '{"android":{"env":{"A":1,"B C":"x"},"prepare":"node x.mjs"}}');
    assert.deepEqual(readAndroidOptions(dir), { env: { A: '1' }, prepare: ['node x.mjs'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
