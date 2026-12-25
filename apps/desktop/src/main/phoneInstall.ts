import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import path from 'node:path';
import type { PhoneInstallOptions, PhoneInstallStatus } from '@visual-workbench/core';
import { installRefusal } from './adbDeploy.js';

export type { PhoneInstallOptions, PhoneInstallStatus };

/**
 * "Auf mein Handy laden" in one click: build the Android app (on the server for a remote
 * project, else on this PC), fetch the newest APK, wait until the phone is connected and
 * install + start it through this PC's adb. The phone never needs a connection to the server.
 */

export interface ApkInfo {
  path: string;
  size: number;
  mtime: number;
}

/** What the scan finds in a project: how to build it and which APKs already exist. */
export type BuildKind = 'tauri' | 'flutter' | 'gradle' | 'npm' | 'script';

export interface BuildScan {
  /** tauri/flutter/gradle build on this PC; npm/script are the project's own build recipe (package.json script or build shell script). */
  kind: BuildKind | null;
  dir: string | null;
  /** npm: script name ("build:apk"); script: path of the shell script relative to dir. */
  script: string | null;
  appId: string | null;
  apks: ApkInfo[];
}

/** package.json script names that build an Android APK ("build:apk", "android:build", "apk", "assembleRelease"…). */
export const APK_NPM_SCRIPT = /^(apk|(build|assemble|bundle|make|package)[:_-]?(apk|android)([:_-]\w+)?|(apk|android)[:_-]?(build|assemble|bundle|make|package)([:_-]\w+)?|assemble(debug|release))$/i;
/** Build shell scripts: build-apk.sh, build_android.sh, apk-build.sh, android-build.sh, build.sh inside android/. */
export const APK_SH_SCRIPT = /^((build|make)[-_]?(apk|android)|(apk|android)[-_]?(build|make))\.sh$/i;

const SKIP = ['node_modules', '.git', '.dart_tool', '.gradle', '.idea', '.venv', 'venv', '__pycache__', 'intermediates', 'tmp', '.cxx'];

/** Python (server side, stdlib only): prints a BuildScan as JSON for argv[1]. */
export const SCAN_PY = `
import json, os, re, sys
root = sys.argv[1]
skip = set(${JSON.stringify(SKIP)})
kind = None; bdir = None; app_id = None; script = None; apks = []
cands = []
npm_re = re.compile(${JSON.stringify(APK_NPM_SCRIPT.source)}, re.I)
sh_re = re.compile(${JSON.stringify(APK_SH_SCRIPT.source)}, re.I)
def npm_script(d):
    try:
        sc = json.load(open(os.path.join(d, 'package.json'), encoding='utf-8')).get('scripts') or {}
    except Exception: return None
    names = [n for n, v in sc.items() if isinstance(v, str) and npm_re.match(n)]
    names.sort(key=lambda n: (0 if 'apk' in n.lower() else 1, len(n)))
    return names[0] if names else None
def app_id_of(d):
    for f in ('app/build.gradle.kts', 'app/build.gradle', 'android/app/build.gradle.kts', 'android/app/build.gradle', 'src-tauri/gen/android/app/build.gradle.kts'):
        p = os.path.join(d, f)
        try:
            m = re.search(r'applicationId\\s*=?\\s*["\\']([\\w.]+)["\\']', open(p, encoding='utf-8', errors='replace').read())
            if m: return m.group(1)
        except OSError: pass
    return None
def manifest_id(d):
    for f in ('android/AndroidManifest.xml', 'android/app/src/main/AndroidManifest.xml', 'app/src/main/AndroidManifest.xml', 'AndroidManifest.xml', 'src/main/AndroidManifest.xml'):
        try:
            m = re.search(r'<manifest[^>]*?package\\s*=\\s*["\\']([\\w.]+)["\\']', open(os.path.join(d, f), encoding='utf-8', errors='replace').read())
            if m: return m.group(1)
        except OSError: pass
    return None
for cur, dirs, files in os.walk(root):
    depth = cur[len(root):].count(os.sep)
    dirs[:] = [d for d in dirs if d not in skip and not (depth >= 10)]
    if depth <= 3 and os.path.basename(cur) != 'build':
        if os.path.isfile(os.path.join(cur, 'src-tauri', 'tauri.conf.json')) and os.path.isfile(os.path.join(cur, 'src-tauri', 'gen', 'android', 'app', 'build.gradle.kts')):
            cands.append((0, depth, cur, None))
        if 'pubspec.yaml' in files and os.path.isdir(os.path.join(cur, 'android')):
            cands.append((1, depth, cur, None))
        if ('gradlew' in files or 'gradlew.bat' in files) and (os.path.isfile(os.path.join(cur, 'app', 'build.gradle')) or os.path.isfile(os.path.join(cur, 'app', 'build.gradle.kts'))):
            cands.append((2, depth, cur, None))
        if 'package.json' in files:
            n = npm_script(cur)
            if n: cands.append((3, depth, cur, n))
        for f in files:
            if sh_re.match(f) or (f == 'build.sh' and os.path.basename(cur) == 'android'):
                top = cur if depth == 0 else os.path.dirname(cur) if depth == 1 else cur
                cands.append((4, depth, top, os.path.relpath(os.path.join(cur, f), top).replace(os.sep, '/')))
    for f in files:
        if f.lower().endswith('.apk'):
            p = os.path.join(cur, f)
            try:
                st = os.stat(p)
                apks.append({'path': p, 'size': st.st_size, 'mtime': int(st.st_mtime * 1000)})
            except OSError: pass
if cands:
    k, _, bdir, script = sorted(cands, key=lambda c: (c[0], c[1]))[0]
    kind = ['tauri', 'flutter', 'gradle', 'npm', 'script'][k]
    app_id = app_id_of(bdir) or manifest_id(bdir)
print(json.dumps({'kind': kind, 'dir': bdir, 'script': script, 'appId': app_id, 'apks': apks}))
`;

/** Test / instrumentation APKs are never what "load my app" means. */
const isTestApk = (p: string) => /androidTest|[-_]test[-_.]|test-/i.test(path.basename(p)) || /[\\/]androidTest[\\/]/i.test(p);
/** Intermediate build products of hand-rolled build scripts (aapt2 → zipalign → apksigner). */
const isIntermediateApk = (p: string) => /(^|[-_.])(unaligned|unsigned)([-_.]|$)|^aligned\.apk$/i.test(path.basename(p));

/** Newest installable APK of a scan (flutter-apk output first when it is as new as anything else). */
export function pickApk(apks: ApkInfo[], notBefore = 0): ApkInfo | null {
  const usable = apks.filter((a) => !isTestApk(a.path) && a.size > 0 && a.mtime >= notBefore);
  const final = usable.filter((a) => !isIntermediateApk(a.path));
  const pool = final.length ? final : usable;
  pool.sort((a, b) => b.mtime - a.mtime || Number(/flutter-apk/.test(b.path)) - Number(/flutter-apk/.test(a.path)));
  return pool[0] ?? null;
}

/** APKs a build wrote: new paths or changed size/mtime against the scan before the build (clock-independent). */
export function changedApks(before: ApkInfo[], after: ApkInfo[]): ApkInfo[] {
  const old = new Map(before.map((a) => [a.path, a]));
  return after.filter((a) => {
    const o = old.get(a.path);
    return !o || o.mtime !== a.mtime || o.size !== a.size;
  });
}

const KINDS: BuildKind[] = ['tauri', 'flutter', 'gradle', 'npm', 'script'];
export const kindLabel = (scan: Pick<BuildScan, 'kind' | 'script'>): string =>
  scan.kind === 'tauri' ? 'Tauri' : scan.kind === 'flutter' ? 'Flutter' : scan.kind === 'gradle' ? 'Gradle' : scan.kind === 'npm' ? `npm run ${scan.script}` : `bash ${scan.script}`;

/** Script names / relative paths that are safe to put into a shell command line. */
const SAFE_SCRIPT = /^(?!.*\.\.)[\w.:/-]+$/;

export function parseScan(out: string): BuildScan {
  const raw = JSON.parse(out.trim().split(/\r?\n/).pop() || '{}') as Partial<BuildScan>;
  return {
    kind: raw.kind && KINDS.includes(raw.kind) ? raw.kind : null,
    dir: typeof raw.dir === 'string' ? raw.dir : null,
    script: typeof raw.script === 'string' && SAFE_SCRIPT.test(raw.script) ? raw.script : null,
    appId: typeof raw.appId === 'string' && /^[\w.]+$/.test(raw.appId) ? raw.appId : null,
    apks: Array.isArray(raw.apks) ? raw.apks.filter((a): a is ApkInfo => !!a && typeof a.path === 'string' && Number.isFinite(a.size) && Number.isFinite(a.mtime)) : [],
  };
}

/**
 * Shell command that builds an installable APK. Debug builds: signed with the PC's debug key, so they
 * install without the release keystore (which stays on the server and is never mirrored).
 */
export function buildCommand(kind: BuildKind, platform: 'posix' | 'win32', script: string | null = null): string {
  // arm64 only: every phone of the last years, and Rust is compiled once instead of four times.
  if (kind === 'tauri') return 'node node_modules/@tauri-apps/cli/tauri.js android build --debug --apk --target aarch64';
  if (kind === 'flutter') return 'flutter build apk --debug';
  if (kind === 'npm') return `npm run ${script ?? 'build:apk'}`;
  if (kind === 'script') return `bash ${script ?? 'build-apk.sh'}`;
  return platform === 'win32' ? 'gradlew.bat assembleDebug' : 'chmod +x gradlew 2>/dev/null; ./gradlew assembleDebug';
}

/** Tauri/Flutter/Gradle build anywhere; the project's own scripts usually expect the machine they were written on. */
export const buildsOnPc = (kind: BuildKind | null): boolean => kind === 'tauri' || kind === 'flutter' || kind === 'gradle';

function npmApkScript(dir: string): string | null {
  try {
    const scripts = (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? {};
    const names = Object.keys(scripts).filter((n) => typeof scripts[n] === 'string' && APK_NPM_SCRIPT.test(n));
    names.sort((x, y) => Number(!/apk/i.test(x)) - Number(!/apk/i.test(y)) || x.length - y.length);
    return names[0] ?? null;
  } catch {
    return null;
  }
}

function readAppId(dir: string): string | null {
  for (const f of ['app/build.gradle.kts', 'app/build.gradle', 'android/app/build.gradle.kts', 'android/app/build.gradle', 'src-tauri/gen/android/app/build.gradle.kts']) {
    try {
      const m = readFileSync(path.join(dir, f), 'utf8').match(/applicationId\s*=?\s*["']([\w.]+)["']/);
      if (m) return m[1]!;
    } catch {
      /* next */
    }
  }
  for (const f of ['android/AndroidManifest.xml', 'android/app/src/main/AndroidManifest.xml', 'app/src/main/AndroidManifest.xml', 'AndroidManifest.xml', 'src/main/AndroidManifest.xml']) {
    try {
      const m = readFileSync(path.join(dir, f), 'utf8').match(/<manifest[^>]*?package\s*=\s*["']([\w.]+)["']/);
      if (m) return m[1]!;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Local scan (same result shape and priority as SCAN_PY). */
export function scanLocal(root: string, findApks: (root: string) => { path: string; size: number; mtimeMs: number }[]): BuildScan {
  const cands: { rank: number; depth: number; dir: string; script: string | null }[] = [];
  const visit = (d: string, depth: number) => {
    if (depth > 3) return;
    const has = (f: string) => existsSync(path.join(d, f));
    if (has('src-tauri/tauri.conf.json') && has('src-tauri/gen/android/app/build.gradle.kts')) cands.push({ rank: 0, depth, dir: d, script: null });
    if (has('pubspec.yaml') && has('android')) cands.push({ rank: 1, depth, dir: d, script: null });
    if ((has('gradlew') || has('gradlew.bat')) && (has('app/build.gradle') || has('app/build.gradle.kts'))) cands.push({ rank: 2, depth, dir: d, script: null });
    const npm = has('package.json') ? npmApkScript(d) : null;
    if (npm) cands.push({ rank: 3, depth, dir: d, script: npm });
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isFile() && (APK_SH_SCRIPT.test(e.name) || (e.name === 'build.sh' && path.basename(d) === 'android'))) {
        const top = depth === 1 ? path.dirname(d) : d;
        cands.push({ rank: 4, depth, dir: top, script: path.relative(top, path.join(d, e.name)).split(path.sep).join('/') });
      }
    }
    for (const e of entries) if (e.isDirectory() && !SKIP.includes(e.name) && !e.name.startsWith('.') && e.name !== 'build') visit(path.join(d, e.name), depth + 1);
  };
  visit(root, 0);
  cands.sort((x, y) => x.rank - y.rank || x.depth - y.depth);
  const best = cands.find((c) => c.script === null || SAFE_SCRIPT.test(c.script)) ?? null;
  return {
    kind: best ? KINDS[best.rank]! : null,
    dir: best?.dir ?? null,
    script: best?.script ?? null,
    appId: best ? readAppId(best.dir) : null,
    apks: findApks(root).map((a) => ({ path: a.path, size: a.size, mtime: Math.round(a.mtimeMs) })),
  };
}

export interface PhoneDevice {
  serial: string;
  label: string;
}

export interface PhoneInstallDeps {
  /** Remote project (files on the server) or null for a local project. */
  remote(): {
    scan(): Promise<BuildScan>;
    /** Runs the project's own build script on the server (low priority) – only for npm/script recipes. */
    build(dir: string, cmd: string, onLine: (l: string) => void, signal: AbortSignal): Promise<void>;
    fetch(apk: ApkInfo, onBytes: (n: number) => void): Promise<Buffer>;
    key: string;
  } | null;
  /** Local mirror folder of the server project (builds run there, on this PC). */
  localMirror(): string | null;
  localProject(): string | null;
  scanLocal(root: string): BuildScan;
  buildLocal(dir: string, cmd: string, onLine: (l: string) => void, signal: AbortSignal, scan: BuildScan): Promise<void>;
  /** Copy of a mirrored project, node packages … – resolves with the folder to build in. */
  prepareLocal?(scan: BuildScan, detail: (d: string) => void, onLine: (l: string) => void, signal: AbortSignal): Promise<string>;
  /** Java, Android SDK … on this PC. */
  tools?: {
    /** Names of what is missing to build this app. */
    missing(scan: BuildScan): string[];
    install(scan: BuildScan, detail: (d: string) => void, signal: AbortSignal): Promise<void>;
  };
  cacheDir: string;
  pickDevice(): Promise<PhoneDevice | null>;
  /** Kick a reconnect of a saved WLAN phone (best effort). */
  reconnect(): Promise<void>;
  /** What the user has to do on a phone that is there but not usable yet ("tap Allow"). */
  phoneHint?(): string | null;
  install(serial: string, apkPath: string): Promise<void>;
  packageName(apkPath: string): Promise<string | null>;
  launch(serial: string, pkg: string): Promise<void>;
  log(msg: string): void;
  onStatus(s: PhoneInstallStatus): void;
  platform: 'posix' | 'win32';
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The lines of a build log that say why it failed. Gradle hides the reason below "FAILURE: Build failed with an exception." */
export function buildFailureHint(tail: string[]): string {
  const lines = tail.map((l) => l.replace(/[│┌┐└┘─]/g, '').trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^\* What went wrong:/.test(l));
  // Tauri's Gradle step retries as npm.exe/.cmd/.bat and then reports only that the last name does not exist.
  const inner = lines.slice(0, at < 0 ? undefined : at).reverse().find((l) => /^failed to build Android app: /.test(l) || /^error(\[\w+\])?: (?!could not compile)/.test(l));
  if (inner && lines.some((l) => /starting process 'command 'npm/.test(l))) return inner.slice(0, 400);
  if (at >= 0) {
    const why = lines.slice(at + 1).findIndex((l) => /^\* /.test(l));
    const reason = lines.slice(at + 1, why < 0 ? undefined : at + 1 + why).slice(0, 4);
    if (reason.length) return reason.join(' | ').slice(0, 400);
  }
  return (lines.filter((l) => /error|FAILURE|not found|No .* found|exception|^\[!\]/i.test(l)).slice(-3).join(' | ') || lines.slice(-2).join(' | ')).slice(0, 400);
}

class Cancelled extends Error {}
class NeedsTools extends Error {
  constructor(readonly tools: string[]) {
    super(`Zum Bauen fehlt auf diesem PC noch: ${tools.join(', ')}. Ein Klick auf „Alles installieren & bauen“ richtet es ein.`);
  }
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

export class PhoneInstaller {
  private status: PhoneInstallStatus = { running: false, step: 'idle', detail: '' };
  private abort: AbortController | null = null;
  private job: Promise<PhoneInstallStatus> | null = null;

  constructor(private readonly deps: PhoneInstallDeps) {}

  getStatus(): PhoneInstallStatus {
    return { ...this.status };
  }

  /** Starts a run (or joins the one already running) and resolves with its final status. */
  start(opts: PhoneInstallOptions = {}): Promise<PhoneInstallStatus> {
    if (this.job) return this.job;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.set({ running: true, step: 'scan', detail: 'Suche App im Projekt…', startedAt: this.now() }, true);
    this.job = this.run(opts, signal)
      .then((s) => s)
      .catch((err: unknown) => {
        if (err instanceof Cancelled || signal.aborted) return this.set({ running: false, step: 'cancelled', ok: false, detail: 'Abgebrochen.', finishedAt: this.now() });
        const detail = (err as Error).message || String(err);
        this.deps.log(`Handy-Installation fehlgeschlagen: ${detail}`);
        return this.set({ running: false, step: 'error', ok: false, detail, finishedAt: this.now(), ...(err instanceof NeedsTools ? { needsTools: err.tools } : {}) });
      })
      .finally(() => {
        this.job = null;
        this.abort = null;
      });
    return this.job;
  }

  cancel(): boolean {
    if (!this.abort) return false;
    this.abort.abort();
    return true;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private set(patch: Partial<PhoneInstallStatus>, reset = false): PhoneInstallStatus {
    this.status = reset ? ({ running: true, step: 'scan', detail: '', ...patch } as PhoneInstallStatus) : { ...this.status, ...patch };
    this.deps.onStatus(this.getStatus());
    return this.getStatus();
  }

  private check(signal: AbortSignal): void {
    if (signal.aborted) throw new Cancelled();
  }

  private async run(opts: PhoneInstallOptions, signal: AbortSignal): Promise<PhoneInstallStatus> {
    const { deps } = this;
    const remote = deps.remote();
    // Builds always run on this PC (for a server project: in its local mirror) – the server only stores files.
    const pcRoot = remote ? deps.localMirror() : deps.localProject();
    if (!remote && !pcRoot) throw new Error('Kein Projekt geöffnet.');
    let apk: ApkInfo | null;
    let appId: string | null;
    let fromServer = false;
    if (opts.build !== false) {
      // Flutter/Gradle: build on this PC. The project's own build script (npm script / *.sh): run it where
      // the project lives – a server project's script expects the server's SDK and paths (low priority there).
      const pcScan = pcRoot ? deps.scanLocal(pcRoot) : null;
      let found: BuildScan | null = pcScan;
      let onServer = false;
      if (!buildsOnPc(pcScan?.kind ?? null) && remote) {
        const srv = await remote.scan();
        this.check(signal);
        if (srv.kind && !buildsOnPc(srv.kind)) {
          found = srv;
          onServer = true;
        } else if (buildsOnPc(srv.kind)) {
          throw new Error('Das Projekt ist noch nicht auf diesen PC gespiegelt – kurz warten, dann nochmal drücken.');
        } else if (!found?.kind) {
          found = srv;
          onServer = true;
        }
      }
      if (!found?.kind || !found.dir || (!buildsOnPc(found.kind) && !found.script)) {
        // No build recipe: an APK that is already there is still "the app".
        if (pcScan && pickApk(pcScan.apks)) return this.run({ ...opts, build: false }, signal);
        if (remote && onServer && found && pickApk(found.apks)) return this.run({ ...opts, build: false }, signal);
        throw new Error('Keine Android-App im Projekt gefunden (kein Flutter-/Gradle-Projekt, kein Build-Skript wie „npm run build:apk“ oder build-apk.sh und keine APK).');
      }
      appId = found.appId;
      if (!onServer && deps.tools && buildsOnPc(found.kind)) {
        const missing = deps.tools.missing(found);
        if (missing.length) {
          if (!opts.installTools) throw new NeedsTools(missing);
          this.set({ step: 'tools', detail: 'Installiere, was zum Bauen fehlt…' });
          await deps.tools.install(found, (detail) => this.set({ detail }), signal);
          this.check(signal);
        }
      }
      const label = kindLabel(found);
      const cmd = buildCommand(found.kind, onServer ? 'posix' : deps.platform, found.script);
      this.set({ step: 'build', detail: onServer ? `Baue die App auf dem Server (${label}, niedrige Priorität)…` : `Baue die App auf diesem PC (${label}) – dauert ${found.kind === 'tauri' ? 'beim ersten Mal 10–20 Minuten, danach viel kürzer' : '1–5 Minuten'}…` });
      deps.log(`Handy: ${cmd} in ${found.dir}${onServer ? ' (Server)' : ''}`);
      const before = found.apks;
      const tail: string[] = [];
      let crates = 0;
      const onLine = (l: string) => {
        const line = l.replace(/\x1b\[[\d;]*m/g, '').trimEnd();
        if (!line) return;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        if (/^\s*Compiling \S+ v/.test(line)) return void (++crates % 5 === 0 && this.set({ detail: `Baue: Rust, Paket ${crates} (einzelne dauern Minuten)…` }));
        const m = line.match(/Running Gradle task '([^']+)'|(Built .+\.apk.*)|> Task (:\S+)|^==> (.{1,80})|^>>> (.{1,80})/);
        if (m) this.set({ detail: `Baue: ${m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]}` });
      };
      try {
        if (onServer) await remote!.build(found.dir, cmd, onLine, signal);
        else {
          const dir = (await deps.prepareLocal?.(found, (detail) => this.set({ detail }), onLine, signal)) ?? found.dir;
          this.check(signal);
          await deps.buildLocal(dir, cmd, onLine, signal, found);
        }
      } catch (err) {
        this.check(signal);
        this.set({ log: tail.slice(-15) });
        const hint = buildFailureHint(tail);
        const missing = !onServer && buildsOnPc(found.kind) && /ENOENT|not recognized|nicht erkannt|command not found/i.test(`${hint} ${(err as Error).message}`);
        throw new Error(missing ? `${found.kind === 'flutter' ? 'Flutter' : 'Java/Android SDK'} ist auf diesem PC nicht installiert – zum Bauen einmal installieren, oder „Ohne Neubau“ nutzen.` : `Build fehlgeschlagen: ${hint || (err as Error).message}`);
      }
      this.check(signal);
      this.set({ step: 'scan', detail: 'Build fertig – suche APK…' });
      // Only an APK written by this build counts (a stale one would hide a broken build).
      const after = onServer ? (await remote!.scan()).apks : deps.scanLocal(pcRoot!).apks;
      this.check(signal);
      apk = pickApk(changedApks(before, after));
      if (!apk) throw new Error('Build lief durch, aber es wurde keine neue APK gefunden.');
      fromServer = onServer;
    } else {
      const pcScan = pcRoot ? deps.scanLocal(pcRoot) : null;
      const serverScan = remote ? await remote.scan() : null;
      this.check(signal);
      appId = pcScan?.appId ?? serverScan?.appId ?? null;
      const onPc = pcScan ? pickApk(pcScan.apks) : null;
      const onServer = serverScan ? pickApk(serverScan.apks) : null;
      fromServer = !!onServer && (!onPc || onServer.mtime > onPc.mtime);
      apk = fromServer ? onServer : onPc;
      if (!apk) throw new Error('Keine gebaute APK im Projekt gefunden – „App bauen & auf mein Handy laden“ nutzen.');
    }
    this.check(signal);
    const name = path.basename(apk.path);

    let localApk = apk.path;
    if (remote && fromServer) {
      mkdirSync(deps.cacheDir, { recursive: true });
      const id = createHash('sha1').update(`${remote.key}\n${apk.path}`).digest('hex').slice(0, 16);
      localApk = path.join(deps.cacheDir, `${id}.apk`);
      const metaFile = `${localApk}.json`;
      let cached = false;
      try {
        const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as { size?: number; mtime?: number };
        cached = meta.size === apk.size && meta.mtime === apk.mtime && statSync(localApk).size === apk.size;
      } catch {
        cached = false;
      }
      if (!cached) {
        const size = apk.size;
        this.set({ step: 'download', detail: `Lade ${name} vom Server (${mb(size)})…`, apk: name });
        const data = await remote.fetch(apk, (n) => this.set({ detail: `Lade ${name} vom Server: ${mb(n)} / ${mb(size)}` }));
        this.check(signal);
        if (data.length !== size) throw new Error(`Download unvollständig (${mb(data.length)} von ${mb(size)}).`);
        writeFileSync(localApk, data);
        writeFileSync(metaFile, JSON.stringify({ size, mtime: apk.mtime, path: apk.path }));
      }
    }

    // Wait for a phone; a saved WLAN phone gets reconnect attempts meanwhile.
    const waitMs = Math.max(0, opts.waitMs ?? 10 * 60_000);
    const waitUntil = this.now() + waitMs;
    let device = await deps.pickDevice();
    let lastReconnect = 0;
    while (!device) {
      this.check(signal);
      if (this.now() >= waitUntil) throw new Error(deps.phoneHint?.() ?? 'Kein Handy verbunden. USB-Kabel einstecken (USB-Debugging an) oder per WLAN koppeln – dann nochmal drücken.');
      const left = Math.ceil((waitUntil - this.now()) / 60_000);
      const hint = deps.phoneHint?.();
      this.set({ step: 'wait', detail: hint ? `${name} ist bereit – ${hint}` : `${name} ist bereit – warte auf dein Handy (USB oder WLAN-Debugging, noch ${left} Min.)…`, apk: name });
      if (this.now() - lastReconnect > 15_000) {
        lastReconnect = this.now();
        await deps.reconnect().catch(() => undefined);
      }
      await this.sleep(2_000, signal);
      device = await deps.pickDevice();
    }
    this.check(signal);

    this.set({ step: 'install', detail: `Installiere ${name} auf ${device.label}…`, device: device.label, apk: name });
    deps.log(`Handy: installiere ${localApk} auf ${device.serial}`);
    try {
      await deps.install(device.serial, localApk);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      // The phone said no: asking again would only show the same answer later.
      const refused = installRefusal(msg);
      if (refused) throw new Error(refused);
      this.check(signal);
      // WLAN connections drop; one reconnect + retry.
      this.set({ detail: `Verbindung gestört – versuche ${name} nochmal…` });
      await deps.reconnect().catch(() => undefined);
      const again = await deps.pickDevice();
      if (!again) throw new Error(`Installation abgebrochen: ${msg}`);
      device = again;
      await deps.install(device.serial, localApk).catch((e: Error) => {
        throw new Error(installRefusal(e.message) ?? `Installation abgebrochen: ${e.message}`);
      });
    }
    this.check(signal);
    const pkg = (await deps.packageName(localApk).catch(() => null)) ?? appId;
    let started = false;
    if (pkg) {
      try {
        await deps.launch(device.serial, pkg);
        started = true;
      } catch (err) {
        deps.log(`Handy: Start fehlgeschlagen: ${(err as Error).message}`);
      }
    }
    return this.set({
      running: false,
      step: 'done',
      ok: true,
      finishedAt: this.now(),
      device: device.label,
      detail: `${name} auf ${device.label} installiert${started ? ' und gestartet' : ''}.`,
    });
  }
}
