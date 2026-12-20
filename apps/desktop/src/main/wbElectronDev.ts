/**
 * `wb-electron` – the Workbench's fast dev runner for Electron apps without their own dev server
 * (apps whose `main` lives in build output, e.g. esbuild bundles). Runs on Electron's Node
 * (ELECTRON_RUN_AS_NODE=1) on the user's machine:
 *
 *  - builds once without the type check (`tsc --noEmit` & co. are dropped – they only check, they
 *    never produce the app), then starts the app with its own `start` script (or `electron .`);
 *  - watches the project; after a change it rebuilds the same way (seconds, not minutes) and only
 *    does what the change needs:
 *      · only stylesheets changed  → swapped live in the open windows (state stays),
 *      · renderer / preload code   → the app's own windows reload (tabs with web pages are untouched),
 *      · main-process code         → the app restarts (the Workbench docks the new window at once);
 *  - a tiny hook is loaded into the app's main process (NODE_OPTIONS --require) for the live swap and
 *    to lift minimum window sizes so the app fits the preview format.
 *
 * Log lines match the Workbench's electron patterns: `starting electron app` (ready), `rebuilding …`
 * (reload start), `built in N ms` / `electron app restarted` (reload done), `ERROR in build` (failed).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface Pkg {
  main?: string;
  scripts?: Record<string, string>;
}

/** Steps of a build script that only check (type check, lint) – skipped for the dev loop. */
const CHECK_ONLY = [
  /^\s*(?:(?:npx|pnpm\s+exec|yarn)\s+)?(?:tsc|tsgo|vue-tsc)\b.*\s--noEmit\b/i,
  /^\s*(?:(?:npx|pnpm\s+exec|yarn)\s+)?(?:eslint|svelte-check|stylelint)\b/i,
  /^\s*(?:(?:npx|pnpm\s+exec|yarn)\s+)?(?:biome\s+(?:check|lint)|prettier\s+--check)\b/i,
];
const RUN_CHECK = /^\s*(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|check|lint|tsc)\b/i;

/** The build script without its check-only steps; null = nothing left to run. */
export function fastBuild(script: string | undefined): string | null {
  if (!script) return null;
  const steps = script
    .split('&&')
    .map((s) => s.trim())
    .filter((s) => s && !CHECK_ONLY.some((re) => re.test(s)) && !RUN_CHECK.test(s));
  return steps.length ? steps.join(' && ') : null;
}

/** Top folder of the build output (`dist/main/app.cjs` → `dist`), or null when `main` is source. */
export function outputRoot(main: string | undefined): string | null {
  if (!main) return null;
  const m = /^(?:\.\/)?([^/\\]+)[/\\]/.exec(main);
  return m && /^(dist|build|out|app-dist|dist-electron|\.vite)$/i.test(m[1]!) ? m[1]! : null;
}

export type ChangeAction = 'none' | 'css' | 'reload' | 'restart';

/**
 * What a set of changed output files needs. `mainModules` = files the app's main process loaded
 * (absolute, lower-case); without it, `main/` folders and the main entry count as main code.
 */
export function classifyChanges(changed: string[], mainEntry: string | null, mainModules: Set<string> | null): ChangeAction {
  if (!changed.length) return 'none';
  let action: ChangeAction = 'css';
  for (const f of changed) {
    const lower = f.toLowerCase();
    const norm = lower.replace(/\\/g, '/');
    if (norm.endsWith('.map')) continue;
    const isMain = mainModules
      ? mainModules.has(lower) || /worker\.c?js$/.test(norm)
      : (mainEntry && lower === mainEntry.toLowerCase()) || /\/(main|electron|background)\//.test(norm) || /worker\.c?js$/.test(norm);
    if (isMain) return 'restart';
    if (!norm.endsWith('.css')) action = 'reload';
  }
  return action;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', '.cache', '.vite', 'release', 'releases', 'coverage', '.turbo', '.next', 'tests', 'test']);

function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          out.set(p, createHash('sha1').update(readFileSync(p)).digest('hex'));
        } catch {
          /* vanished */
        }
      }
    }
  };
  walk(dir);
  return out;
}

function diff(a: Map<string, string>, b: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [k, v] of b) if (a.get(k) !== v) changed.push(k);
  for (const k of a.keys()) if (!b.has(k)) changed.push(k);
  return changed;
}

/** Hook loaded into the app's main process. Plain CJS, no dependencies; does nothing outside Electron's main. */
const HOOK = String.raw`
'use strict';
if (process.type === 'browser' && process.env.WB_ELECTRON_CTRL && !global.__wbElectronHook) {
  global.__wbElectronHook = true;
  // Loaded before Electron's own init: 'electron' resolves only once the app's code starts loading.
  // Take it at that very first load (synchronously, so switches like the render scale still apply).
  const Module = require('module');
  const origLoad = Module._load;
  let booted = false;
  const run = (electron) => {
    if (booted) return;
    booted = true;
    try { start(electron); } catch (e) { console.error('[wb-electron hook]', e && e.message); }
  };
  Module._load = function (request, parent, isMain) {
    if (!booted) {
      let electron = null;
      try { electron = origLoad.call(this, 'electron', parent, false); } catch {}
      if (electron && electron.app) { Module._load = origLoad; run(electron); }
    }
    return origLoad.apply(this, arguments);
  };
  let tries = 0;
  const later = () => {
    if (booted) return;
    let electron;
    try { electron = require('electron'); } catch { if (++tries < 400) setTimeout(later, tries < 50 ? 0 : 10); return; }
    Module._load = origLoad;
    run(electron);
  };
  setImmediate(later);
  function start({ app, webContents }) {
  // Lay out at the preview format's width and render scaled into the panel (like the web preview).
  const scale = Number(process.env.WB_FORCE_SCALE);
  if (scale > 0 && !app.isReady()) {
    app.commandLine.appendSwitch('force-device-scale-factor', String(scale));
  }
  const net = require('net');
  const path = require('path');
  // The app's own pages (file:// or its own scheme like app://) – never web pages shown in it.
  const WEB = /^(https?|about|data|blob|devtools|chrome|chrome-extension|chrome-untrusted|crx|view-source|wss?|ftp|mailto):$/i;
  const inProject = (u) => {
    try { const p = new URL(u).protocol; return !!u && !WEB.test(p); } catch { return false; }
  };
  const own = () => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && inProject(w.getURL()));
  // The Workbench writes the pid of the window it docked into this file.
  const fs = require('fs');
  const dockFile = process.env.WB_DOCK_FILE;
  const docked = () => { try { return JSON.parse(fs.readFileSync(dockFile, 'utf8')).pid === process.pid; } catch { return false; } };
  let firstWindow = true;
  app.on('browser-window-created', (_e, w) => {
    // The preview decides the size: a minimum size larger than the preview would spill over it.
    const lift = () => { try { if (!w.isDestroyed()) w.setMinimumSize(1, 1); } catch {} };
    lift();
    w.once('ready-to-show', lift);
    setTimeout(lift, 500);
    // The main window opens off-screen until the Workbench has docked it: never seen as a loose window.
    if (!firstWindow || !dockFile || w.getParentWindow()) return;
    firstWindow = false;
    const t0 = Date.now();
    let active = true;
    const away = () => { try { if (active && !w.isDestroyed() && !docked() && w.getBounds().x > -20000) w.setPosition(-30000, -30000); } catch {} };
    away();
    w.on('show', away);
    w.once('ready-to-show', away);
    const iv = setInterval(() => {
      if (w.isDestroyed()) return clearInterval(iv);
      if (docked()) { active = false; clearInterval(iv); return; }
      if (Date.now() - t0 > 10000) {
        // Not docked (released, other platform …): show it normally.
        active = false;
        clearInterval(iv);
        try { w.center(); } catch {}
        return;
      }
      away();
    }, 40);
  });
  const sock = net.connect(process.env.WB_ELECTRON_CTRL);
  sock.on('error', () => {});
  let buf = '';
  const send = (o) => { try { sock.write(JSON.stringify(o) + '\n'); } catch {} };
  sock.on('connect', () => send({ hello: process.pid }));
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.op === 'modules') {
        send({ id: m.id, modules: Object.keys(require.cache).map((k) => k.toLowerCase()) });
      } else if (m.op === 'css') {
        const names = m.files.map((f) => path.basename(f).toLowerCase());
        const js = '(' + function (names, t) {
          let n = 0;
          for (const l of document.querySelectorAll('link[rel="stylesheet"]')) {
            const base = (l.getAttribute('href') || '').split(/[?#]/)[0].split('/').pop().toLowerCase();
            if (!names.includes(base)) continue;
            const href = l.href.split('?')[0] + '?wb=' + t;
            const nl = l.cloneNode(); nl.href = href;
            nl.onload = () => l.remove(); l.after(nl); n++;
          }
          return n;
        } + ')(' + JSON.stringify(names) + ',' + Date.now() + ')';
        const list = own();
        Promise.all(list.map((w) => w.executeJavaScript(js, true).catch(() => 0))).then((r) => {
          const n = r.reduce((a, b) => a + (b || 0), 0);
          if (!n) list.forEach((w) => w.reloadIgnoringCache());
          send({ id: m.id, done: true, swapped: n, views: list.length });
        });
      } else if (m.op === 'reload') {
        const list = own();
        list.forEach((w) => w.reloadIgnoringCache());
        send({ id: m.id, done: true, views: list.length });
      }
    }
  });
  }
}
`;

function main(): void {
  const cwd = process.cwd();
  const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as Pkg;
  const scripts = pkg.scripts ?? {};
  const build = fastBuild(scripts['build']);
  const outRoot = outputRoot(pkg.main);
  const outDir = outRoot ? path.join(cwd, outRoot) : null;
  const mainEntry = pkg.main ? path.resolve(cwd, pkg.main) : null;
  const binDir = path.join(cwd, 'node_modules', '.bin');
  const sep = process.platform === 'win32' ? ';' : ':';
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}${sep}${process.env['PATH'] ?? process.env['Path'] ?? ''}` };
  delete baseEnv['ELECTRON_RUN_AS_NODE'];
  delete baseEnv['Path'];

  // Control channel + hook file.
  const id = createHash('sha1').update(cwd.toLowerCase()).digest('hex').slice(0, 10);
  const ctrl = process.platform === 'win32' ? `\\\\.\\pipe\\wb-electron-${id}-${process.pid}` : path.join(os.tmpdir(), `wb-electron-${id}-${process.pid}.sock`);
  const hookDir = path.join(os.tmpdir(), 'wb-electron');
  mkdirSync(hookDir, { recursive: true });
  const hookFile = path.join(hookDir, `hook-${id}.cjs`);
  writeFileSync(hookFile, HOOK);
  const nodeOptions = [process.env['NODE_OPTIONS'], `--require "${hookFile.replace(/\\/g, '/')}"`].filter(Boolean).join(' ');

  let client: net.Socket | null = null;
  let seq = 0;
  const waiting = new Map<number, (v: Record<string, unknown>) => void>();
  const server = net.createServer((s) => {
    client = s;
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line) as Record<string, unknown>;
          const cb = typeof m['id'] === 'number' ? waiting.get(m['id']) : undefined;
          if (cb) {
            waiting.delete(m['id'] as number);
            cb(m);
          }
        } catch {
          /* ignore */
        }
      }
    });
    s.on('error', () => undefined);
    s.on('close', () => {
      if (client === s) client = null;
    });
  });
  server.listen(ctrl);
  const ask = (msg: Record<string, unknown>, timeoutMs = 4000): Promise<Record<string, unknown> | null> =>
    new Promise((resolve) => {
      if (!client) return resolve(null);
      const n = ++seq;
      const t = setTimeout(() => {
        waiting.delete(n);
        resolve(null);
      }, timeoutMs);
      waiting.set(n, (v) => {
        clearTimeout(t);
        resolve(v);
      });
      client.write(JSON.stringify({ ...msg, id: n }) + '\n');
    });

  const runBuild = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (!build) return resolve(true);
      const child = spawn(build, { cwd, env: baseEnv, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let err = '';
      child.stdout?.on('data', (d) => process.stdout.write(d));
      child.stderr?.on('data', (d) => {
        err += d.toString();
        process.stderr.write(d);
      });
      child.on('exit', (code) => {
        if (code !== 0) console.log(`ERROR in build: ${err.trim().split('\n').slice(-3).join(' | ') || `exit ${code}`}`);
        resolve(code === 0);
      });
      child.on('error', (e) => {
        console.log(`ERROR in build: ${e.message}`);
        resolve(false);
      });
    });

  const startScript = scripts['start'] && !/\bwb-electron\b/.test(scripts['start']) ? scripts['start'] : null;
  /** The project's Electron binary (started directly: no console window in between). */
  const electronBin = (): string | null => {
    try {
      const p = createRequire(path.join(cwd, 'package.json'))('electron') as unknown;
      return typeof p === 'string' && existsSync(p) ? p : null;
    } catch {
      return null;
    }
  };
  // Render scale: the app lays out at the chosen format width (e.g. 1920) and is scaled into the panel.
  const scaleFile = process.env['WB_NATIVE_SCALE_FILE'] ?? null;
  const readScale = (): number | null => {
    if (!scaleFile) return null;
    try {
      const v = (JSON.parse(readFileSync(scaleFile, 'utf8')) as { scale?: unknown }).scale;
      return typeof v === 'number' && v >= 0.25 && v <= 4 ? v : null;
    } catch {
      return null;
    }
  };
  let appScale: number | null = null;
  let app: ChildProcess | null = null;
  let stopping = false;
  const startApp = (restart: boolean): void => {
    appScale = readScale();
    const env: NodeJS.ProcessEnv = { ...baseEnv, NODE_OPTIONS: nodeOptions, WB_ELECTRON_CTRL: ctrl, WB_ELECTRON_ROOT: cwd, WB_EMBED: '1' };
    if (appScale) env['WB_FORCE_SCALE'] = String(appScale);
    else delete env['WB_FORCE_SCALE'];
    const bin = startScript ? null : electronBin();
    // Never a visible terminal: the start script's shell/node run hidden (the app's own window is a GUI window).
    const child = bin
      ? spawn(bin, ['.'], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform !== 'win32' })
      : spawn(startScript ?? 'electron .', { cwd, env, shell: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: process.platform !== 'win32' });
    app = child;
    console.log(restart ? 'electron app restarted' : 'starting electron app');
    child.on('exit', (code) => {
      if (app !== child) return;
      app = null;
      if (stopping) return;
      // The user closed the app: the dev server ends with it (the Workbench shows "App starten").
      console.log(`Electron app exited (${code ?? 0})`);
      shutdown(code ?? 0);
    });
  };
  const killApp = (): void => {
    const child = app;
    app = null;
    if (!child?.pid) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
  };
  const shutdown = (code: number): void => {
    stopping = true;
    killApp();
    server.close();
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  // Panel/format changed noticeably: restart the app at the new scale (debounced, never while building).
  if (scaleFile) {
    let scaleTimer: NodeJS.Timeout | null = null;
    const check = (): void => {
      scaleTimer = null;
      if (!app || running) return;
      const next = readScale();
      const cur = appScale;
      const differs = next === null || cur === null ? next !== cur : Math.abs(next - cur) / cur > 0.06;
      if (!differs) return;
      console.log(`wb-electron: Format/Größe geändert – App startet im neuen Maßstab (${next ?? 'normal'})`);
      stopping = true;
      killApp();
      stopping = false;
      startApp(true);
    };
    const poll = setInterval(() => {
      const next = readScale();
      if (next === appScale || scaleTimer) return;
      scaleTimer = setTimeout(check, 900);
    }, 400);
    poll.unref?.();
  }

  // ---- change loop
  const sources = outDir ? new Set([path.resolve(outDir).toLowerCase()]) : new Set<string>();
  let before = outDir ? snapshot(outDir) : new Map<string, string>();
  let pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let running = false;

  const cycle = async (): Promise<void> => {
    if (running) return;
    running = true;
    const files = [...pending];
    pending = new Set();
    const t0 = Date.now();
    console.log('rebuilding …');
    try {
      const ok = await runBuild();
      if (!ok) return;
      let changed: string[];
      if (outDir) {
        const after = snapshot(outDir);
        changed = diff(before, after);
        before = after;
      } else changed = files;
      const mods = (await ask({ op: 'modules' }, 1500))?.['modules'];
      const mainModules = Array.isArray(mods) ? new Set((mods as string[]).map((m) => m.toLowerCase())) : null;
      const action = app ? classifyChanges(changed, mainEntry, mainModules) : 'restart';
      if (action === 'restart') {
        stopping = true;
        killApp();
        stopping = false;
        startApp(true);
      } else if (action === 'css' || action === 'reload') {
        const r = await ask({ op: action, files: changed });
        if (!r) {
          // No hook (app without Node options support): restart instead.
          stopping = true;
          killApp();
          stopping = false;
          startApp(true);
        }
      }
      console.log(`built in ${Date.now() - t0} ms (${action === 'none' ? 'keine Änderung' : action === 'css' ? 'Styles live getauscht' : action === 'reload' ? 'Fenster neu geladen' : 'App neu gestartet'})`);
    } finally {
      running = false;
      if (pending.size) schedule();
    }
  };
  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void cycle();
    }, 150);
  };

  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(cwd, { recursive: true }, (_ev, name) => {
      if (!name) return;
      const rel = String(name);
      const top = rel.split(/[\\/]/)[0] ?? '';
      if (IGNORED_DIRS.has(top) || top.startsWith('.')) return;
      const abs = path.join(cwd, rel);
      if ([...sources].some((s) => abs.toLowerCase().startsWith(s))) return;
      if (/\.(log|tmp|swp)$|~$/.test(rel)) return;
      try {
        if (statSync(abs).isDirectory()) return;
      } catch {
        /* deleted file: still a change */
      }
      pending.add(abs);
      schedule();
    });
  } catch (err) {
    console.log(`wb-electron: Beobachten nicht möglich: ${(err as Error).message}`);
  }
  void watcher;

  void (async () => {
    const t0 = Date.now();
    if (build) console.log(`wb-electron: Build ohne Typprüfung – ${build}`);
    const ok = await runBuild();
    if (!ok && !(mainEntry && existsSync(mainEntry))) {
      console.log('ERROR in build: App kann ohne Build nicht starten');
      return;
    }
    if (outDir) before = snapshot(outDir);
    console.log(`built in ${Date.now() - t0} ms`);
    startApp(false);
  })();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
