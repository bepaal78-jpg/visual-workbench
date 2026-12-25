import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DevServerManager,
  FrameworkAppAdapter,
  SUPPORTED_FRAMEWORKS,
  buildChildEnv,
  classifyLogLine,
  createAppAdapter,
  detectProject,
  detectProjectFramework,
  extractLocalUrl,
  isIgnoredPath,
  isNativeChangeFile,
  descendantsOf,
  parseNetstatOutput,
  stripAnsi,
  type ReloadEvent,
} from './index.js';

const tempDirs: string[] = [];
function tempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 't3wb-adapters-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

// DevServerManager unrefs its timers (they must never keep the app alive). On Node 22 the test
// runner then sees an empty event loop while a test awaits them, so keep one handle open.
const keepAlive = setInterval(() => {}, 1000);

after(() => {
  clearInterval(keepAlive);
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* Windows may still hold a handle for a moment */
    }
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function pkg(deps: Record<string, string>, scripts: Record<string, string> = { dev: 'x' }): string {
  return JSON.stringify({ name: 'demo', scripts, dependencies: deps });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('detectProjectFramework', () => {
  it('detects all supported frameworks', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ 'package.json': pkg({ vite: '^6', react: '^19' }) }, 'web-vite'],
      [{ 'package.json': pkg({ next: '^15', react: '^19' }) }, 'web-nextjs'],
      [{ 'package.json': pkg({ express: '^4' }, { start: 'node server.js' }) }, 'web-generic'],
      [{ 'index.html': '<h1>hi</h1>' }, 'web-generic'],
      [{ 'package.json': pkg({ electron: '^35', vite: '^6' }) }, 'electron'],
      [{ 'package.json': pkg({ '@tauri-apps/cli': '^2', vite: '^6' }, { dev: 'vite', tauri: 'tauri' }), 'src-tauri/tauri.conf.json': JSON.stringify({ build: { devUrl: 'http://localhost:1420' } }) }, 'tauri'],
      [{ 'package.json': pkg({ expo: '^52', 'react-native': '0.76' }), 'app.json': JSON.stringify({ expo: { android: { package: 'com.demo.app' } } }) }, 'expo-react-native'],
      [{ 'pubspec.yaml': 'name: demo_app\ndependencies:\n  flutter:\n    sdk: flutter\n', 'web/index.html': '' }, 'flutter'],
      [{ 'App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>' }, 'native-windows'],
      [{ 'main.py': 'print(1)' }, 'native-windows'],
      [{ 'README.md': '# nothing' }, 'unknown'],
    ];
    for (const [files, expected] of cases) {
      const dir = tempProject(files);
      assert.equal(await detectProjectFramework(dir), expected, `files ${Object.keys(files).join(',')}`);
    }
    assert.deepEqual([...SUPPORTED_FRAMEWORKS].sort(), ['electron', 'expo-react-native', 'flutter', 'native-windows', 'tauri', 'web-generic', 'web-nextjs', 'web-vite']);
  });

  it('runs native Electron apps through the fast wb-electron runner', async () => {
    const native = await detectProject(
      tempProject({ 'package.json': JSON.stringify({ name: 'a', main: 'dist/main/app.cjs', scripts: { build: 'tsc --noEmit && node build.mjs', start: 'node scripts/start.cjs' }, devDependencies: { electron: '45' } }) }),
    );
    assert.equal(native.devCommand, 'wb-electron');
    const forge = await detectProject(tempProject({ 'package.json': JSON.stringify({ name: 'a', scripts: { start: 'electron-forge start' }, devDependencies: { electron: '45' } }) }));
    assert.equal(forge.devCommand, 'npm run start');
    const own = await detectProject(tempProject({ 'package.json': JSON.stringify({ name: 'a', scripts: { dev: 'electron .' }, devDependencies: { electron: '45' } }) }));
    assert.equal(own.devCommand, 'npm run dev');
  });

  it('derives dev commands, URLs and package managers', async () => {
    const vite = await detectProject(tempProject({ 'package.json': pkg({ vite: '^6' }), 'pnpm-lock.yaml': '' }));
    assert.equal(vite.packageManager, 'pnpm');
    assert.equal(vite.devCommand, 'pnpm run dev');
    assert.equal(vite.desktopUrl, 'http://localhost:5173/');

    const tauri = await detectProject(
      tempProject({
        'package.json': pkg({ '@tauri-apps/cli': '^2' }, { tauri: 'tauri' }),
        'src-tauri/tauri.conf.json': JSON.stringify({ build: { devUrl: 'http://localhost:1430' } }),
      }),
    );
    assert.equal(tauri.devCommand, 'npm run tauri dev');
    const tauriWeb = await detectProject(
      tempProject({
        'package.json': pkg({ '@tauri-apps/cli': '^2', next: '^15' }, { dev: 'next dev -p 3023', tauri: 'tauri' }),
        'src-tauri/tauri.conf.json': JSON.stringify({ build: { devUrl: 'http://localhost:3023' } }),
      }),
    );
    assert.equal(tauriWeb.devCommand, 'npm run dev');
    assert.equal(tauriWeb.desktopUrl, 'http://localhost:3023/');
    assert.equal(tauri.desktopUrl, 'http://localhost:1430/');

    const tauriBase = await detectProject(
      tempProject({
        'package.json': pkg({ '@tauri-apps/cli': '^2', next: '^15' }, { dev: 'next dev -p 3023' }),
        'src-tauri/tauri.conf.json': JSON.stringify({ build: { devUrl: 'http://localhost:3023' } }),
        'next.config.mjs': "const basePath = isDesktop ? '' : (process.env.WEB_BASE_PATH || '/messenger')\nexport default { basePath }",
      }),
    );
    assert.equal(tauriBase.desktopUrl, 'http://localhost:3023/messenger/');

    const expo = await detectProject(tempProject({ 'package.json': pkg({ expo: '^52' }), 'app.json': JSON.stringify({ expo: { android: { package: 'com.demo.app' } } }) }));
    assert.equal(expo.devCommand, 'npx expo start --web');
    assert.equal(expo.androidPackage, 'com.demo.app');

    const flutter = await detectProject(tempProject({ 'pubspec.yaml': 'name: demo\nflutter:\n  uses-material-design: true\n', 'web/index.html': '' }));
    assert.match(flutter.devCommand ?? '', /^flutter run -d web-server/);

    const dotnet = await detectProject(tempProject({ 'src/Demo.csproj': '<Project/>' }));
    assert.match(dotnet.devCommand ?? '', /^dotnet watch run --project "src[\\/]Demo\.csproj"$/);
    assert.deepEqual(dotnet.nativeWindow, { processName: 'Demo' });

    const next = await detectProject(tempProject({ 'package.json': pkg({ next: '^15' }, { dev: 'next dev --port 3100' }) }));
    assert.equal(next.desktopUrl, 'http://localhost:3100/');

    const monorepo = await detectProject(
      tempProject({
        'package.json': JSON.stringify({ name: 'mono', private: true }),
        'apps/web/package.json': pkg({ vite: '^6' }, { dev: 'vite --port 5175' }),
        'apps/mobile/package.json': pkg({ expo: '^52' }),
      }),
    );
    assert.ok((monorepo.targets?.length ?? 0) >= 2);
    assert.ok(monorepo.targets?.some((t) => t.id === 'apps/web' && t.kind === 'web'));
    assert.ok(monorepo.targets?.some((t) => t.id === 'apps/mobile' && t.kind === 'mobile'));
  });
});

describe('.workbench.json', () => {
  it('overrides detection with an explicit dev setup', async () => {
    const dir = tempProject({
      'package.json': pkg({ vite: '^6' }),
      '.workbench.json': JSON.stringify({ dev: 'wb-serve --root web --port 5190', url: 'http://localhost:5190', cwd: 'app' }),
    });
    const det = await detectProject(dir);
    assert.equal(det.framework, 'web-generic');
    assert.equal(det.reason, '.workbench.json');
    assert.equal(det.devCommand, 'cd "app" && wb-serve --root web --port 5190');
    assert.equal(det.desktopUrl, 'http://localhost:5190/');
    assert.equal(det.mobileUrl, 'http://localhost:5190/');
    assert.deepEqual(det.targets, []);
  });

  it('ignores an invalid file', async () => {
    const det = await detectProject(tempProject({ 'package.json': pkg({ vite: '^6' }), '.workbench.json': '{"dev": ""}' }));
    assert.equal(det.framework, 'web-vite');
  });
});

describe('log classification', () => {
  it('recognises HMR/reload completion per framework', () => {
    assert.equal(classifyLogLine('web-vite', '10:01:02 AM [vite] hmr update /src/App.tsx'), 'reload-complete');
    assert.equal(classifyLogLine('web-vite', '10:01:02 AM [vite] page reload src/main.ts'), 'reload-complete');
    assert.equal(classifyLogLine('web-vite', '10:01:02 AM [vite] hmr update /src/error-page.tsx'), 'reload-complete');
    assert.equal(classifyLogLine('web-vite', '[vite] Internal server error: Transform failed'), 'reload-error');
    assert.equal(classifyLogLine('web-vite', '  VITE v6.3.2  ready in 312 ms'), 'ready');
    assert.equal(classifyLogLine('web-nextjs', ' ○ Compiling /page ...'), 'reload-start');
    assert.equal(classifyLogLine('web-nextjs', ' ✓ Compiled /page in 412ms (523 modules)'), 'reload-complete');
    assert.equal(classifyLogLine('web-nextjs', 'Failed to compile.'), 'reload-error');
    assert.equal(classifyLogLine('expo-react-native', 'Web Bundled 312ms index.js (1 module)'), 'reload-complete');
    assert.equal(classifyLogLine('expo-react-native', 'Android Bundling failed 120ms'), 'reload-error');
    assert.equal(classifyLogLine('flutter', 'Performing hot reload...'), 'reload-start');
    assert.equal(classifyLogLine('flutter', 'Reloaded 1 of 783 libraries in 412ms (compile: 30 ms).'), 'reload-complete');
    assert.equal(classifyLogLine('flutter', 'Restarted application in 1,201ms.'), 'reload-complete');
    assert.equal(classifyLogLine('tauri', '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 4.12s'), 'reload-complete');
    assert.equal(classifyLogLine('native-windows', 'dotnet watch 🔥 Hot reload of changes succeeded.'), 'reload-complete');
    assert.equal(classifyLogLine('native-windows', 'dotnet watch ❌ Build failed'), 'reload-error');
    assert.equal(classifyLogLine('web-vite', 'just some text'), null);
  });

  it('extracts local URLs and strips ANSI codes', () => {
    assert.equal(stripAnsi('\u001b[32m➜\u001b[39m  Local: \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m'), '➜  Local: http://localhost:5173/');
    assert.equal(extractLocalUrl('  ➜  Local:   http://localhost:5173/'), 'http://localhost:5173/');
    assert.equal(extractLocalUrl('  - Local:        http://localhost:3000'), 'http://localhost:3000');
    assert.equal(extractLocalUrl('Listening on http://0.0.0.0:8080.'), 'http://localhost:8080');
    assert.equal(extractLocalUrl('  ➜  Network: http://192.168.0.5:5173/'), null);
    assert.equal(extractLocalUrl('A Dart VM Service on Chrome is available at: http://127.0.0.1:50123/abc=/'), null);
    assert.equal(extractLocalUrl('ws debug url: http://127.0.0.1:44456/ljfv4SLcNy0=/ws#/'), null);
  });

  it('classifies native changes and ignored paths', () => {
    assert.ok(isNativeChangeFile('android/app/src/main/AndroidManifest.xml'));
    assert.ok(isNativeChangeFile('src-tauri\\Cargo.toml'));
    assert.ok(isNativeChangeFile('App/App.csproj'));
    assert.ok(!isNativeChangeFile('src/App.tsx'));
    assert.ok(isIgnoredPath('node_modules/react/index.js'));
    assert.ok(isIgnoredPath('.git\\index'));
    assert.ok(isIgnoredPath('.t3workbench-cache/shot.png'));
    assert.ok(!isIgnoredPath('src/App.tsx'));
  });

  it('builds a child env without ELECTRON_RUN_AS_NODE', () => {
    process.env['ELECTRON_RUN_AS_NODE'] = '1';
    try {
      const env = buildChildEnv({ FOO: 'bar' });
      assert.equal(env['ELECTRON_RUN_AS_NODE'], undefined);
      assert.equal(env['BROWSER'], 'none');
      assert.equal(env['FOO'], 'bar');
    } finally {
      delete process.env['ELECTRON_RUN_AS_NODE'];
    }
  });
});

const FIXTURE_SERVER = `
const fs = require('fs');
fs.writeFileSync(process.argv[2], String(process.pid));
console.log('\\u001b[32m  VITE v6.0.0  ready in 120 ms\\u001b[0m');
console.log('  ➜  Local:   http://localhost:5599/');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (d.trim() === 'r') {
    console.log('Performing hot reload...');
    setTimeout(() => console.log('Reloaded 1 of 10 libraries in 42ms.'), 40);
  }
});
setInterval(() => {}, 1000);
`;

function fixtureCommand(dir: string): { command: string; pidFile: string } {
  const script = path.join(dir, 'fixture-server.cjs');
  writeFileSync(script, FIXTURE_SERVER);
  const pidFile = path.join(dir, 'server.pid');
  return { command: `"${process.execPath}" "${script}" "${pidFile}"`, pidFile };
}

describe('DevServerManager', () => {
  it('starts, streams logs, detects URL, hot reloads via stdin and kills the whole tree', async () => {
    const dir = tempProject({ 'pubspec.yaml': 'name: demo\nflutter:\n' });
    const { command, pidFile } = fixtureCommand(dir);
    const manager = new DevServerManager({ enableFileWatcher: false });
    const logs: string[] = [];
    const reloads: ReloadEvent[] = [];
    manager.on('log', (e) => logs.push(e.text));
    manager.on('reload', (e) => reloads.push(e));
    try {
      await manager.start({ projectPath: dir, framework: 'flutter', command });
      await waitFor(() => manager.getState().status === 'running' && manager.getState().desktopUrl !== null, 10000, 'running + url');
      const state = manager.getState();
      assert.equal(state.desktopUrl, 'http://localhost:5599/');
      assert.equal(state.mobileUrl, 'http://localhost:5599/');
      assert.equal(state.framework, 'flutter');
      assert.ok(logs.some((l) => l.includes('VITE v6.0.0') && !l.includes('\u001b')), 'ANSI stripped log line');
      await waitFor(() => existsSync(pidFile), 5000, 'pid file');

      const wait = manager.waitForReload(5000);
      await manager.triggerManualReload();
      const result = await wait;
      assert.equal(result.reloaded, true, result.errorMessage ?? '');
      assert.equal(result.errorMessage, null);
      assert.ok(result.durationMs >= 0);
      assert.equal(reloads.at(-1)?.source, 'log');
      assert.ok(manager.getState().lastReloadAt);

      // A reload that just finished satisfies an immediate wait (AI calls wait right after edit).
      const immediate = await manager.waitForReload(200);
      assert.equal(immediate.reloaded, true);
    } finally {
      await manager.stop();
    }
    assert.equal(manager.getState().status, 'stopped');
    const serverPid = Number(readFileSync(pidFile, 'utf8'));
    await waitFor(() => !isAlive(serverPid), 5000, 'grandchild process to die');
    assert.equal(isAlive(serverPid), false, 'no orphan dev server process');
  });

  it('reports a crash loop of the server supervisor with its reason and recovers by itself', async () => {
    const dir = tempProject({});
    const script = path.join(dir, 'supervisor.cjs');
    writeFileSync(
      script,
      `console.log('[workbench] Pakete fehlen – werden auf dem Server installiert …');
       setTimeout(() => console.log('[workbench] Pakete installiert.'), 300);
       let n = 0;
       const t = setInterval(() => {
         if (++n > 3) return clearInterval(t);
         console.log('  Local: http://localhost:5598/');
         console.error('sh: 1: next: not found');
         console.log('[workbench] Dev-Server abgestürzt (Code 127) – startet in 2 s automatisch neu.');
       }, 500);
       setInterval(() => {}, 1000);`,
    );
    let up = false;
    const manager = new DevServerManager({
      enableFileWatcher: false,
      fetchImpl: (async () => {
        if (!up) throw new Error('refused');
        return new Response('ok');
      }) as unknown as typeof fetch,
    });
    const phases = new Set<string>();
    manager.on('state', (s) => s.phase && phases.add(s.phase));
    try {
      await manager.start({ projectPath: dir, framework: 'web-vite', command: `"${process.execPath}" "${script}"`, desktopUrl: 'http://localhost:5598/' });
      await waitFor(() => manager.getState().status === 'error', 15000, 'crash loop reported');
      assert.match(manager.getState().errorMessage ?? '', /immer wieder ab.*"next" nicht gefunden/);
      assert.ok(phases.has('installing'));
      up = true;
      await waitFor(() => manager.getState().status === 'running', 15000, 'recovered');
      assert.equal(manager.getState().errorMessage, null);
    } finally {
      await manager.dispose();
    }
  });

  it('times out honestly when no reload happens', async () => {
    const dir = tempProject({});
    const { command } = fixtureCommand(dir);
    const manager = new DevServerManager({ enableFileWatcher: false });
    try {
      await manager.start({ projectPath: dir, framework: 'web-vite', command });
      await waitFor(() => manager.getState().status === 'running', 10000, 'running');
      const result = await manager.waitForReload(150);
      assert.equal(result.reloaded, false);
      assert.match(result.errorMessage ?? '', /Kein Reload-Signal/);
    } finally {
      await manager.dispose();
    }
  });

  it('falls back to the local file watcher when the server prints no reload signal', async () => {
    const dir = tempProject({ 'index.html': '<h1>v1</h1>' });
    const { command } = fixtureCommand(dir);
    const manager = new DevServerManager({ watcherFallbackMs: 250, watchDebounceMs: 50 });
    const reloads: ReloadEvent[] = [];
    manager.on('reload', (e) => reloads.push(e));
    try {
      await manager.start({ projectPath: dir, framework: 'web-generic', command });
      await waitFor(() => manager.getState().status === 'running', 10000, 'running');
      await new Promise((r) => setTimeout(r, 150)); // let fs.watch settle
      const wait = manager.waitForReload(5000);
      writeFileSync(path.join(dir, 'index.html'), '<h1>v2</h1>');
      const result = await wait;
      assert.equal(result.reloaded, true, result.errorMessage ?? '');
      assert.equal(reloads.at(-1)?.source, 'file-watcher');
    } finally {
      await manager.dispose();
    }
  });

  it('manual reload for HMR web frameworks emits a notify reload', async () => {
    const dir = tempProject({});
    const { command } = fixtureCommand(dir);
    const adapter = createAppAdapter('web-vite', { enableFileWatcher: false });
    assert.ok(adapter instanceof FrameworkAppAdapter);
    assert.equal(adapter.id, 'vite-web');
    const events: ReloadEvent[] = [];
    const off = adapter.onReloadComplete((e) => events.push(e));
    try {
      const session = await adapter.startDev(dir, { command });
      assert.equal(session.framework, 'web-vite');
      // Vite prints "ready" before the "Local:" line, so wait for the URL, not just the status.
      await waitFor(() => adapter.manager.getState().status === 'running' && adapter.manager.getState().desktopUrl !== null, 10000, 'running + url');
      assert.deepEqual(adapter.getDesktopTarget(), { kind: 'url', url: 'http://localhost:5599/' });
      assert.deepEqual(adapter.getMobileTarget(), { kind: 'url', url: 'http://localhost:5599/' });
      await adapter.triggerManualReload();
      assert.equal(events.at(-1)?.source, 'manual');
      const r = await adapter.waitForReload(100);
      assert.equal(r.reloaded, true);
    } finally {
      off();
      await adapter.stopDev();
    }
  });

  it('reports a clear error when no dev command exists', async () => {
    const dir = tempProject({ 'README.md': 'x' });
    const manager = new DevServerManager({ enableFileWatcher: false });
    const state = await manager.start({ projectPath: dir });
    assert.equal(state.status, 'error');
    assert.match(state.errorMessage ?? '', /Kein Dev-Befehl/);
    const r = await manager.waitForReload(100);
    assert.equal(r.reloaded, false);
  });

  it('marks the server as errored when the process exits unexpectedly', async () => {
    const dir = tempProject({});
    const manager = new DevServerManager({ enableFileWatcher: false });
    await manager.start({ projectPath: dir, framework: 'web-generic', command: `"${process.execPath}" -e "process.exit(3)"` });
    await waitFor(() => manager.getState().status === 'error', 10000, 'error state');
    assert.match(manager.getState().errorMessage ?? '', /Code 3/);
  });
});

describe('DevServerManager command rewriting', () => {
  it('spawns the resolved command with its env but logs the original', async () => {
    const dir = tempProject({});
    const manager = new DevServerManager({
      enableFileWatcher: false,
      resolveCommand: (cmd) =>
        cmd.startsWith('wb-serve')
          ? { command: `"${process.execPath}" -e "console.log('Local: http://localhost:5199/ '+process.env.WB_FLAG); setInterval(()=>{},1000)"`, env: { WB_FLAG: 'ok' } }
          : null,
    });
    await manager.start({ projectPath: dir, framework: 'web-generic', command: 'wb-serve --port 5199' });
    await waitFor(() => manager.getState().status === 'running', 10000, 'running');
    assert.equal(manager.getState().desktopUrl, 'http://localhost:5199/');
    await waitFor(() => manager.getLogs().some((l) => /5199\/ ok/.test(l.text)), 5000, 'env log');
    assert.ok(manager.getLogs().some((l) => l.text.includes('▶ wb-serve --port 5199')));
    await manager.stop();
  });
});

describe('detectProject targets', () => {
  it('does not lock a guessed 8080 URL on generic multi-app targets', async () => {
    const dir = tempProject({
      'package.json': JSON.stringify({ name: 'mono', private: true }),
      'apps/web/package.json': JSON.stringify({ name: 'web', scripts: { dev: 'node server.cjs' } }),
      'apps/admin/package.json': JSON.stringify({ name: 'admin', scripts: { dev: 'node server.cjs --port 5612' } }),
    });
    const det = await detectProject(dir);
    const web = det.targets?.find((t) => t.id === 'apps/web');
    const admin = det.targets?.find((t) => t.id === 'apps/admin');
    assert.ok(web && admin);
    assert.equal(web.defaultUrl, null);
    assert.equal(admin.defaultUrl, 'http://localhost:5612/');
  });

  it('returns null URL for generic web root scripts without an explicit port', async () => {
    const dir = tempProject({
      'package.json': JSON.stringify({ name: 'generic-site', scripts: { dev: 'node server.js' } }),
    });
    const det = await detectProject(dir);
    assert.equal(det.framework, 'web-generic');
    assert.equal(det.desktopUrl, null);
    assert.equal(det.mobileUrl, null);
  });

  it('detects Flutter monorepo sub-apps under app/ without root markers', async () => {
    const dir = tempProject({
      'README.md': '# Acme v2',
      'app/pubspec.yaml': 'name: acme\ndependencies:\n  flutter:\n    sdk: flutter\n',
      'app/web/index.html': '<!doctype html>',
    });
    const det = await detectProject(dir);
    assert.equal(det.framework, 'flutter');
    assert.equal(det.desktopUrl, 'http://localhost:8686/');
    assert.equal(det.targets?.[0]?.cwd, path.join(dir, 'app'));
  });

  it('preserves Next.js basePath for Tauri + Next.js projects', async () => {
    const dir = tempProject({
      'package.json': JSON.stringify({
        name: 'acme-next-tauri',
        scripts: { dev: 'next dev -p 3023' },
        dependencies: { next: '^15', '@tauri-apps/api': '^2' },
      }),
      'next.config.mjs': 'export default { basePath: process.env.BASE || "/messenger" };\n',
      'src-tauri/tauri.conf.json': JSON.stringify({ build: { devUrl: 'http://localhost:3023' } }),
    });
    const det = await detectProject(dir);
    assert.equal(det.framework, 'tauri');
    assert.equal(det.desktopUrl, 'http://localhost:3023/messenger/');
    assert.equal(det.mobileUrl, 'http://localhost:3023/messenger/');
  });
});

describe('parseNetstatOutput', () => {
  it('parses localized IPv4 and IPv6 listening sockets and ignores established connections', () => {
    const sample = [
      '  TCP    0.0.0.0:3023           0.0.0.0:0              ABHÖREN         4120',
      '  TCP    127.0.0.1:8686         0.0.0.0:0              LISTENING       5100',
      '  TCP    127.0.0.1:8686         127.0.0.1:54321        HERGESTELLT     5100',
      '  TCP    [::]:5173              [::]:0                 ABHÖREN         6200',
      '  TCP    [::1]:8686             [::]:0                 LISTENING       5101',
    ].join('\n');
    const ports = parseNetstatOutput(sample);
    assert.deepEqual(ports.get(3023), [4120]);
    assert.deepEqual(ports.get(8686)?.sort(), [5100, 5101]);
    assert.deepEqual(ports.get(5173), [6200]);
    assert.equal(ports.get(54321), undefined);
  });
});

describe('DevServerManager reliability & speed', () => {
  it('updates desktopUrl and mobileUrl when the dev server binds a different port than the hint', async () => {
    const dir = tempProject({});
    const manager = new DevServerManager({ enableFileWatcher: false });
    await manager.start({
      projectPath: dir,
      framework: 'web-vite',
      desktopUrl: 'http://localhost:3000/',
      mobileUrl: 'http://localhost:3000/',
      command: `"${process.execPath}" -e "console.log('Local: http://localhost:3001/'); setTimeout(()=>console.log('Other: http://localhost:9999/'),120); setInterval(()=>{},1000)"`,
    });
    await waitFor(() => manager.getState().status === 'running', 8000, 'running');
    assert.equal(manager.getState().desktopUrl, 'http://localhost:3001/');
    assert.equal(manager.getState().mobileUrl, 'http://localhost:3001/');
    await waitFor(() => manager.getLogs().some((l) => l.text.includes('9999')), 5000, 'second url');
    assert.equal(manager.getState().desktopUrl, 'http://localhost:3001/');
    await manager.stop();
  });

  it('marks server running quickly via HTTP ready probe even without log signals', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const dir = tempProject({});
      const manager = new DevServerManager({ enableFileWatcher: false });
      // Windows: process start + port lookup are much slower – the probe must still beat the log fallback.
      const limit = process.platform === 'win32' ? 10000 : 2000;
      const t0 = Date.now();
      try {
        await manager.start({
          projectPath: dir,
          framework: 'web-generic',
          desktopUrl: `http://127.0.0.1:${port}/`,
          command: `"${process.execPath}" -e "setInterval(()=>{},1000)"`,
        });
        await waitFor(() => manager.getState().status === 'running', limit + 1000, 'fast ready probe');
        assert.ok(Date.now() - t0 < limit, `expected fast probe (<${limit}ms), got ${Date.now() - t0}ms`);
      } finally {
        await manager.stop();
      }
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('reports actionable crash hints for common startup failures', async () => {
    const dir = tempProject({});
    const manager = new DevServerManager({ enableFileWatcher: false });
    await manager.start({
      projectPath: dir,
      framework: 'web-generic',
      command: `"${process.execPath}" -e "console.error('Error: listen EADDRINUSE: address already in use :::3000'); process.exit(1)"`,
    });
    await waitFor(() => manager.getState().status === 'error', 8000, 'error');
    assert.match(manager.getState().errorMessage ?? '', /Port ist schon belegt/);

    await manager.start({
      projectPath: dir,
      framework: 'web-generic',
      command: `"${process.execPath}" -e "console.error('Error: Cannot find module foo'); process.exit(1)"`,
    });
    await waitFor(() => manager.getState().status === 'error', 8000, 'module error');
    assert.match(manager.getState().errorMessage ?? '', /Abhängigkeiten fehlen/);
  });
});

describe('process tree', () => {
  it('never counts strangers whose dead parent had the same number', () => {
    const rows = [
      { pid: 700, ppid: 400, created: 10 }, // csrss: its parent 400 is long gone …
      { pid: 710, ppid: 700, created: 11 },
      { pid: 400, ppid: 50, created: 5000 }, // … and our dev server got the number 400
      { pid: 401, ppid: 400, created: 5001 },
      { pid: 402, ppid: 401, created: 5002 },
      { pid: 403, ppid: 402, created: 4000 },
    ];
    assert.deepEqual(descendantsOf(rows, 400).map((r) => r.pid), [402, 401]);
    assert.deepEqual(descendantsOf(rows, 999), []);
  });
});
