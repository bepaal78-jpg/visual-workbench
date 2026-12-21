import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PhoneInstaller, SCAN_PY, buildCommand, parseScan, pickApk, type ApkInfo, type BuildScan, type PhoneInstallDeps, type PhoneInstallStatus } from './phoneInstall.js';

test('pickApk: newest app build, never test APKs, respects notBefore', () => {
  const apks: ApkInfo[] = [
    { path: '/p/build/app/outputs/flutter-apk/app-release.apk', size: 10, mtime: 100 },
    { path: '/p/build/app/outputs/apk/androidTest/app-debug-androidTest.apk', size: 10, mtime: 300 },
    { path: '/p/build/app/outputs/apk/debug/app-debug.apk', size: 10, mtime: 200 },
    { path: '/p/empty.apk', size: 0, mtime: 400 },
  ];
  assert.equal(pickApk(apks)?.path, '/p/build/app/outputs/apk/debug/app-debug.apk');
  assert.equal(pickApk(apks, 250), null);
  assert.equal(pickApk([]), null);
});

test('parseScan tolerates noise and bad fields', () => {
  const s = parseScan('warning: x\n{"kind":"flutter","dir":"/a","appId":"com.acme.app","apks":[{"path":"/a/x.apk","size":1,"mtime":2},{"path":3}]}\n');
  assert.equal(s.kind, 'flutter');
  assert.equal(s.appId, 'com.acme.app');
  assert.equal(s.apks.length, 1);
  assert.equal(parseScan('{"kind":"evil","appId":"a;rm -rf /"}').kind, null);
  assert.equal(parseScan('{"kind":"evil","appId":"a;rm -rf /"}').appId, null);
});

test('buildCommand per kind and platform', () => {
  assert.equal(buildCommand('flutter', 'posix'), 'flutter build apk --debug');
  assert.match(buildCommand('gradle', 'posix'), /\.\/gradlew assembleDebug/);
  assert.equal(buildCommand('gradle', 'win32'), 'gradlew.bat assembleDebug');
  assert.equal(buildCommand('flutter', 'win32'), 'flutter build apk --debug');
});

test('SCAN_PY finds the Flutter app, its applicationId and APKs (skips node_modules)', (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('no python3');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-scan-'));
  try {
    mkdirSync(path.join(dir, 'app/android/app'), { recursive: true });
    writeFileSync(path.join(dir, 'app/pubspec.yaml'), 'name: demo\n');
    writeFileSync(path.join(dir, 'app/android/app/build.gradle.kts'), 'android {\n  defaultConfig {\n    applicationId = "com.acme.demo"\n  }\n}\n');
    mkdirSync(path.join(dir, 'app/build/app/outputs/flutter-apk'), { recursive: true });
    writeFileSync(path.join(dir, 'app/build/app/outputs/flutter-apk/app-release.apk'), 'APK');
    mkdirSync(path.join(dir, 'node_modules/x'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules/x/other.apk'), 'APK');
    const r = spawnSync('python3', ['-', dir], { input: SCAN_PY, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const s = parseScan(r.stdout);
    assert.equal(s.kind, 'flutter');
    assert.equal(s.dir, path.join(dir, 'app'));
    assert.equal(s.appId, 'com.acme.demo');
    assert.deepEqual(
      s.apks.map((a) => path.relative(dir, a.path)),
      [path.join('app/build/app/outputs/flutter-apk/app-release.apk')],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Fake world: a server project mirrored to the PC; the PC build writes a fresh APK; the phone shows up later. */
function world(over: Partial<PhoneInstallDeps> & { phoneAfter?: number; buildFails?: boolean; buildWrites?: boolean; noMirror?: boolean } = {}) {
  let clock = 1_000_000;
  const cache = mkdtempSync(path.join(os.tmpdir(), 'wb-phone-'));
  const calls: string[] = [];
  const statuses: PhoneInstallStatus[] = [];
  const serverApks: ApkInfo[] = [{ path: '/srv/p/app/build/app/outputs/flutter-apk/app-release.apk', size: 5, mtime: 10 }];
  let pcApks: ApkInfo[] = [];
  let polls = 0;
  const deps: PhoneInstallDeps = {
    remote: () => ({
      key: 'env:/srv/p',
      scan: async (): Promise<BuildScan> => {
        calls.push('server-scan');
        return { kind: 'flutter', dir: '/srv/p/app', appId: 'com.acme.demo', apks: serverApks };
      },
      fetch: async (apk, onBytes) => {
        calls.push(`fetch ${apk.path}`);
        onBytes(apk.size);
        return Buffer.alloc(apk.size, 1);
      },
    }),
    localMirror: () => (over.noMirror ? null : 'C:/mirror/p'),
    localProject: () => 'C:/mirror/p',
    scanLocal: (root) => ({ kind: 'flutter', dir: `${root}/app`, appId: 'com.acme.demo', apks: pcApks }),
    buildLocal: async (dir, cmd, onLine) => {
      calls.push(`build ${dir} ${cmd}`);
      onLine("Running Gradle task 'assembleDebug'...");
      if (over.buildFails) {
        onLine('FAILURE: Build failed with an exception.');
        throw new Error('Code 1');
      }
      if (over.buildWrites !== false) pcApks = [{ path: `${dir}/build/app/outputs/flutter-apk/app-debug.apk`, size: 7, mtime: clock }];
    },
    cacheDir: cache,
    pickDevice: async () => (++polls > (over.phoneAfter ?? 0) ? { serial: 'SER1', label: 'Pixel' } : null),
    reconnect: async () => {
      calls.push('reconnect');
    },
    install: async (serial, apkPath) => {
      calls.push(`install ${serial} ${path.dirname(apkPath) === cache ? 'cache' : apkPath}`);
    },
    packageName: async () => null,
    launch: async (serial, pkg) => {
      calls.push(`launch ${serial} ${pkg}`);
    },
    log: () => undefined,
    onStatus: (s) => statuses.push(s),
    platform: 'win32',
    now: () => clock,
    sleep: async (ms) => {
      await new Promise((r) => setImmediate(r));
      clock += ms;
    },
    ...over,
  };
  return { installer: new PhoneInstaller(deps), calls, statuses, cache, done: () => rmSync(cache, { recursive: true, force: true }) };
}

test('server project: builds on the PC (never on the server) → wait for phone → install → start', async () => {
  const w = world({ phoneAfter: 3 });
  try {
    const s = await w.installer.start();
    assert.equal(s.ok, true, s.detail);
    assert.equal(s.step, 'done');
    assert.match(s.detail, /app-debug\.apk auf Pixel installiert und gestartet/);
    assert.deepEqual(
      w.calls.filter((c) => c !== 'reconnect'),
      ['build C:/mirror/p/app flutter build apk --debug', 'install SER1 C:/mirror/p/app/build/app/outputs/flutter-apk/app-debug.apk', 'launch SER1 com.acme.demo'],
    );
    assert.ok(w.calls.includes('reconnect'), 'tries to reconnect a saved WLAN phone while waiting');
    assert.ok(!w.calls.includes('server-scan'), 'a build does not touch the server');
    const steps = [...new Set(w.statuses.map((x) => x.step))];
    assert.deepEqual(steps, ['scan', 'build', 'wait', 'install', 'done']);
  } finally {
    w.done();
  }
});

test('second install of the same APK uses the cache (no download)', async () => {
  const w = world({ buildWrites: false });
  try {
    assert.equal((await w.installer.start({ build: false })).ok, true);
    assert.equal((await w.installer.start({ build: false })).ok, true);
    assert.equal(w.calls.filter((c) => c.startsWith('fetch')).length, 1);
    assert.equal(w.calls.filter((c) => c.startsWith('install')).length, 2);
  } finally {
    w.done();
  }
});

test('a second start joins the running job instead of starting another', async () => {
  const w = world({ phoneAfter: 2 });
  try {
    const [a, b] = await Promise.all([w.installer.start(), w.installer.start()]);
    assert.equal(a, b);
    assert.equal(w.calls.filter((c) => c.startsWith('build')).length, 1);
  } finally {
    w.done();
  }
});

test('no phone within waitMs → clear error', async () => {
  const w = world({ phoneAfter: 1e9 });
  try {
    const s = await w.installer.start({ waitMs: 60_000 });
    assert.equal(s.ok, false);
    assert.equal(s.step, 'error');
    assert.match(s.detail, /Kein Handy verbunden/);
  } finally {
    w.done();
  }
});

test('cancel while waiting for the phone', async () => {
  const w = world({ phoneAfter: 1e9 });
  try {
    const run = w.installer.start();
    while (w.installer.getStatus().step !== 'wait') await new Promise((r) => setImmediate(r));
    assert.equal(w.installer.cancel(), true);
    const s = await run;
    assert.equal(s.step, 'cancelled');
    assert.equal(s.running, false);
    assert.equal(w.installer.cancel(), false);
  } finally {
    w.done();
  }
});

test('build failure reports the error lines', async () => {
  const w = world({ buildFails: true });
  try {
    const s = await w.installer.start();
    assert.equal(s.ok, false);
    assert.match(s.detail, /Build fehlgeschlagen: FAILURE/);
    assert.ok(s.log?.length);
  } finally {
    w.done();
  }
});

test('a build that writes no new APK does not install the stale one', async () => {
  const w = world({ buildWrites: false });
  try {
    const s = await w.installer.start();
    assert.equal(s.ok, false);
    assert.match(s.detail, /keine neue APK/);
    assert.equal(w.calls.filter((c) => c.startsWith('install')).length, 0);
  } finally {
    w.done();
  }
});

test('signature conflict → tells to uninstall once; dropped connection → reconnect + retry', async () => {
  const sig = world({
    install: async () => {
      throw new Error('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]');
    },
  });
  try {
    const s = await sig.installer.start();
    assert.match(s.detail, /anders signierte Version/);
  } finally {
    sig.done();
  }
  let tries = 0;
  const flaky = world({
    install: async () => {
      if (++tries === 1) throw new Error('device offline');
    },
  });
  try {
    const s = await flaky.installer.start();
    assert.equal(s.ok, true, s.detail);
    assert.equal(tries, 2);
  } finally {
    flaky.done();
  }
});

test('stale file in the cache with another size is downloaded again', async () => {
  const w = world({ buildWrites: false });
  try {
    assert.equal((await w.installer.start({ build: false })).ok, true);
    const files = (await import('node:fs')).readdirSync(w.cache).filter((f) => f.endsWith('.apk'));
    writeFileSync(path.join(w.cache, files[0]!), 'x');
    utimesSync(path.join(w.cache, files[0]!), new Date(), new Date());
    assert.equal((await w.installer.start({ build: false })).ok, true);
    assert.equal(w.calls.filter((c) => c.startsWith('fetch')).length, 2);
  } finally {
    w.done();
  }
});

test('no build without the local mirror; missing Flutter on the PC gives an install hint', async () => {
  const a = world({ noMirror: true });
  try {
    assert.match((await a.installer.start()).detail, /noch nicht auf diesen PC gespiegelt/);
  } finally {
    a.done();
  }
  const b = world({
    buildLocal: async () => {
      throw new Error("spawn flutter ENOENT");
    },
  });
  try {
    assert.match((await b.installer.start()).detail, /Flutter ist auf diesem PC nicht installiert/);
  } finally {
    b.done();
  }
});

test('without rebuild: a newer APK on the PC wins over the server one (no download)', async () => {
  const w = world();
  try {
    assert.equal((await w.installer.start()).ok, true); // PC build → newer than the server APK
    assert.equal((await w.installer.start({ build: false })).ok, true);
    assert.equal(w.calls.filter((c) => c.startsWith('fetch')).length, 0);
    assert.equal(w.calls.filter((c) => c.includes('app-debug.apk')).length, 2);
  } finally {
    w.done();
  }
});
