import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildFailureHint, PhoneInstaller, SCAN_PY, buildCommand, changedApks, parseScan, pickApk, scanLocal, type ApkInfo, type BuildScan, type PhoneInstallDeps, type PhoneInstallStatus } from './phoneInstall.js';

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
function world(over: Partial<PhoneInstallDeps> & { phoneAfter?: number; buildFails?: boolean; buildWrites?: boolean; noMirror?: boolean; serverScript?: boolean; noRecipe?: boolean } = {}) {
  let clock = 1_000_000;
  const cache = mkdtempSync(path.join(os.tmpdir(), 'wb-phone-'));
  const calls: string[] = [];
  const statuses: PhoneInstallStatus[] = [];
  let serverApks: ApkInfo[] = [{ path: '/srv/p/app/build/app/outputs/flutter-apk/app-release.apk', size: 5, mtime: 10 }];
  let pcApks: ApkInfo[] = [];
  let polls = 0;
  const deps: PhoneInstallDeps = {
    remote: () => ({
      key: 'env:/srv/p',
      scan: async (): Promise<BuildScan> => {
        calls.push('server-scan');
        if (over.noRecipe) return { kind: null, dir: null, script: null, appId: null, apks: serverApks };
        if (over.serverScript) return { kind: 'npm', dir: '/srv/p', script: 'build:apk', appId: 'com.acme.memo', apks: serverApks };
        return { kind: 'flutter', dir: '/srv/p/app', script: null, appId: 'com.acme.demo', apks: serverApks };
      },
      build: async (dir, cmd, onLine) => {
        calls.push(`server-build ${dir} ${cmd}`);
        onLine('==> aapt2 link');
        // Hand-rolled script: intermediate + final APK; the server clock may be far behind the PC.
        serverApks = [...serverApks, { path: '/srv/p/android/build/apk/unaligned.apk', size: 3, mtime: 5 }, { path: '/srv/p/data/downloads/Memo.apk', size: 9, mtime: 6 }];
      },
      fetch: async (apk, onBytes) => {
        calls.push(`fetch ${apk.path}`);
        onBytes(apk.size);
        return Buffer.alloc(apk.size, 1);
      },
    }),
    localMirror: () => (over.noMirror ? null : 'C:/mirror/p'),
    localProject: () => 'C:/mirror/p',
    scanLocal: (root) =>
      over.noRecipe
        ? { kind: null, dir: null, script: null, appId: null, apks: pcApks }
        : over.serverScript
          ? { kind: 'npm', dir: root, script: 'build:apk', appId: 'com.acme.memo', apks: pcApks }
          : { kind: 'flutter', dir: `${root}/app`, script: null, appId: 'com.acme.demo', apks: pcApks },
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

test('server project with its own build script (npm run build:apk): builds on the server, installs the new APK', async () => {
  const w = world({ serverScript: true });
  try {
    const s = await w.installer.start();
    assert.equal(s.ok, true, s.detail);
    assert.match(s.detail, /Memo\.apk auf Pixel installiert und gestartet/);
    assert.deepEqual(w.calls, ['server-scan', 'server-build /srv/p npm run build:apk', 'server-scan', 'fetch /srv/p/data/downloads/Memo.apk', 'install SER1 cache', 'launch SER1 com.acme.memo']);
    assert.ok(w.statuses.some((x) => /auf dem Server \(npm run build:apk, niedrige Priorität\)/.test(x.detail)));
  } finally {
    w.done();
  }
});

test('no build recipe but an APK exists: installs that APK instead of failing', async () => {
  const w = world({ noRecipe: true });
  try {
    const s = await w.installer.start();
    assert.equal(s.ok, true, s.detail);
    assert.ok(w.calls.includes('fetch /srv/p/app/build/app/outputs/flutter-apk/app-release.apk'));
  } finally {
    w.done();
  }
});

test('changedApks + pickApk: only APKs the build wrote, final over intermediate', () => {
  const before: ApkInfo[] = [{ path: '/p/Memo.apk', size: 9, mtime: 50 }];
  const after: ApkInfo[] = [
    { path: '/p/Memo.apk', size: 9, mtime: 50 },
    { path: '/p/android/build/apk/unaligned.apk', size: 8, mtime: 70 },
    { path: '/p/android/build/apk/aligned.apk', size: 8, mtime: 71 },
    { path: '/p/data/downloads/Memo.apk', size: 9, mtime: 60 },
  ];
  assert.equal(pickApk(changedApks(before, after))?.path, '/p/data/downloads/Memo.apk');
  assert.equal(pickApk(changedApks(after, after)), null);
});

test('buildCommand for build scripts', () => {
  assert.equal(buildCommand('npm', 'posix', 'build:apk'), 'npm run build:apk');
  assert.equal(buildCommand('script', 'posix', 'android/build-apk.sh'), 'bash android/build-apk.sh');
  assert.equal(parseScan('{"kind":"npm","script":"build:apk; rm -rf /"}').script, null);
  assert.equal(parseScan('{"kind":"script","script":"../x.sh"}').script, null);
});

function scriptProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-scan-'));
  mkdirSync(path.join(dir, 'android/build/apk'), { recursive: true });
  mkdirSync(path.join(dir, 'data/downloads'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'node x.mjs', 'build:apk': 'bash android/build-apk.sh', test: 'node --test' } }));
  writeFileSync(path.join(dir, 'android/build-apk.sh'), '#!/bin/bash\n');
  writeFileSync(path.join(dir, 'android/AndroidManifest.xml'), '<?xml version="1.0"?>\n<manifest xmlns:android="x"\n    package="com.acme.memo"\n    android:versionCode="1">\n</manifest>\n');
  writeFileSync(path.join(dir, 'android/build/apk/unaligned.apk'), 'APK');
  writeFileSync(path.join(dir, 'data/downloads/Memo.apk'), 'APK');
  return dir;
}

test('SCAN_PY + scanLocal detect a project with its own build script (package.json build:apk + android/build-apk.sh)', (t) => {
  const dir = scriptProject();
  try {
    const local = scanLocal(dir, () => []);
    assert.equal(local.kind, 'npm');
    assert.equal(local.script, 'build:apk');
    assert.equal(local.dir, dir);
    assert.equal(local.appId, 'com.acme.memo');
    if (spawnSync('python3', ['--version']).status !== 0) return t.skip('no python3');
    const r = spawnSync('python3', ['-', dir], { input: SCAN_PY, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const s = parseScan(r.stdout);
    assert.equal(s.kind, 'npm');
    assert.equal(s.script, 'build:apk');
    assert.equal(s.appId, 'com.acme.memo');
    assert.equal(s.apks.length, 2);
    // Without package.json the shell script itself is the recipe.
    rmSync(path.join(dir, 'package.json'));
    const r2 = parseScan(spawnSync('python3', ['-', dir], { input: SCAN_PY, encoding: 'utf8' }).stdout);
    assert.equal(r2.kind, 'script');
    assert.equal(r2.script, 'android/build-apk.sh');
    assert.equal(r2.dir, dir);
    const l2 = scanLocal(dir, () => []);
    assert.equal(l2.kind, 'script');
    assert.equal(l2.script, 'android/build-apk.sh');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a phone that waits for "Allow" is named while waiting and when giving up', async () => {
  const hint = 'Pixel: am Handy die USB-Debugging-Anfrage „Zulassen“ tippen.';
  const w = world({ phoneAfter: 1e9, phoneHint: () => hint });
  try {
    const s = await w.installer.start({ waitMs: 60_000 });
    assert.equal(s.ok, false);
    assert.match(s.detail, /Zulassen/);
    assert.ok(w.statuses.some((s) => s.step === 'wait' && s.detail.includes('Zulassen')));
  } finally {
    w.done();
  }
});

test('the phone refuses the app: one attempt, clear reason; a dropped connection is tried again', async () => {
  let tries = 0;
  const refused = world({
    install: async () => {
      tries++;
      throw new Error('Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]');
    },
  });
  const dropped = world({
    install: async () => {
      if (++tries < 3) throw new Error("adb: device 'SER1' not found");
    },
  });
  try {
    const s = await refused.installer.start();
    assert.equal(tries, 1);
    assert.match(s.detail, /Speicher/);
    assert.equal((await dropped.installer.start()).ok, true);
    assert.equal(tries, 3);
  } finally {
    refused.done();
    dropped.done();
  }
});

test('a Tauri app is built with the Tauri CLI, not as the Gradle project inside it (PC and server scan)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-tauri-'));
  try {
    mkdirSync(path.join(dir, 'src-tauri/gen/android/app'), { recursive: true });
    writeFileSync(path.join(dir, 'src-tauri/tauri.conf.json'), '{}');
    writeFileSync(path.join(dir, 'src-tauri/gen/android/gradlew'), '');
    writeFileSync(path.join(dir, 'src-tauri/gen/android/app/build.gradle.kts'), 'applicationId = "com.acme.t"');
    const s = scanLocal(dir, () => []);
    assert.equal(s.kind, 'tauri');
    assert.equal(s.dir, dir);
    assert.equal(s.appId, 'com.acme.t');
    assert.match(buildCommand('tauri', 'win32'), /tauri\.js android build --debug --apk/);
    if (spawnSync('python3', ['--version']).status === 0) {
      const r = parseScan(spawnSync('python3', ['-', dir], { input: SCAN_PY, encoding: 'utf8' }).stdout);
      assert.equal(r.kind, 'tauri');
      assert.equal(r.dir, dir);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing tools: says what is missing; installs only after the click, then builds', async () => {
  let there = false;
  const installs: string[] = [];
  const tools = {
    missing: () => (there ? [] : ['Java (OpenJDK 21)', 'Android SDK']),
    install: async (_s: BuildScan, detail: (d: string) => void) => {
      detail('Java (1/2)');
      installs.push('x');
      there = true;
    },
  };
  const w = world({ tools });
  try {
    const no = await w.installer.start();
    assert.equal(no.ok, false);
    assert.deepEqual(no.needsTools, ['Java (OpenJDK 21)', 'Android SDK']);
    assert.match(no.detail, /Java/);
    assert.equal(installs.length, 0);
    const yes = await w.installer.start({ installTools: true });
    assert.equal(yes.ok, true, yes.detail);
    assert.equal(yes.needsTools, undefined);
    assert.equal(installs.length, 1);
    assert.ok(w.statuses.some((s) => s.step === 'tools' && s.detail === 'Java (1/2)'));
  } finally {
    w.done();
  }
});

test('a failed Gradle build shows the reason, not just "Build failed with an exception"', () => {
  const log = ['> Task :app:x FAILED', 'FAILURE: Build failed with an exception.', '* What went wrong:', "Execution failed for task ':app:rustBuild'.", '> npm not found', '* Try:', '> Run with --stacktrace'];
  assert.equal(buildFailureHint(log), "Execution failed for task ':app:rustBuild'. | > npm not found");
  assert.match(buildFailureHint(['a', 'error: boom', 'b']), /boom/);
  const masked = ['failed to build Android app: Failed to create a symbolic link', 'FAILURE: Build failed with an exception.', '* What went wrong:', "> A problem occurred starting process 'command 'npm.bat''", '* Try:'];
  assert.match(buildFailureHint(masked), /symbolic link/);
});
