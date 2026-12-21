import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import path from 'node:path';
import type { PhoneInstallOptions, PhoneInstallStatus } from '@visual-workbench/core';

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
export interface BuildScan {
  kind: 'flutter' | 'gradle' | null;
  dir: string | null;
  appId: string | null;
  apks: ApkInfo[];
}

const SKIP = ['node_modules', '.git', '.dart_tool', '.gradle', '.idea', '.venv', 'venv', '__pycache__', 'intermediates', 'tmp', '.cxx'];

/** Python (server side, stdlib only): prints a BuildScan as JSON for argv[1]. */
export const SCAN_PY = `
import json, os, re, sys
root = sys.argv[1]
skip = set(${JSON.stringify(SKIP)})
kind = None; bdir = None; app_id = None; apks = []
def app_id_of(d):
    for f in ('app/build.gradle.kts', 'app/build.gradle', 'android/app/build.gradle.kts', 'android/app/build.gradle'):
        p = os.path.join(d, f)
        try:
            m = re.search(r'applicationId\\s*=?\\s*["\\']([\\w.]+)["\\']', open(p, encoding='utf-8', errors='replace').read())
            if m: return m.group(1)
        except OSError: pass
    return None
for cur, dirs, files in os.walk(root):
    depth = cur[len(root):].count(os.sep)
    dirs[:] = [d for d in dirs if d not in skip and not (depth >= 8)]
    if kind is None and depth <= 3:
        if 'pubspec.yaml' in files and os.path.isdir(os.path.join(cur, 'android')):
            kind, bdir = 'flutter', cur
        elif ('gradlew' in files or 'gradlew.bat' in files) and (os.path.isfile(os.path.join(cur, 'app', 'build.gradle')) or os.path.isfile(os.path.join(cur, 'app', 'build.gradle.kts'))):
            kind, bdir = 'gradle', cur
    for f in files:
        if f.lower().endswith('.apk'):
            p = os.path.join(cur, f)
            try:
                st = os.stat(p)
                apks.append({'path': p, 'size': st.st_size, 'mtime': int(st.st_mtime * 1000)})
            except OSError: pass
if bdir: app_id = app_id_of(bdir)
print(json.dumps({'kind': kind, 'dir': bdir, 'appId': app_id, 'apks': apks}))
`;

/** Test / instrumentation APKs are never what "load my app" means. */
const isTestApk = (p: string) => /androidTest|[-_]test[-_.]|test-/i.test(path.basename(p)) || /[\\/]androidTest[\\/]/i.test(p);

/** Newest installable APK of a scan (flutter-apk output first when it is as new as anything else). */
export function pickApk(apks: ApkInfo[], notBefore = 0): ApkInfo | null {
  const usable = apks.filter((a) => !isTestApk(a.path) && a.size > 0 && a.mtime >= notBefore);
  usable.sort((a, b) => b.mtime - a.mtime || Number(/flutter-apk/.test(b.path)) - Number(/flutter-apk/.test(a.path)));
  return usable[0] ?? null;
}

export function parseScan(out: string): BuildScan {
  const raw = JSON.parse(out.trim().split(/\r?\n/).pop() || '{}') as Partial<BuildScan>;
  return {
    kind: raw.kind === 'flutter' || raw.kind === 'gradle' ? raw.kind : null,
    dir: typeof raw.dir === 'string' ? raw.dir : null,
    appId: typeof raw.appId === 'string' && /^[\w.]+$/.test(raw.appId) ? raw.appId : null,
    apks: Array.isArray(raw.apks) ? raw.apks.filter((a): a is ApkInfo => !!a && typeof a.path === 'string' && Number.isFinite(a.size) && Number.isFinite(a.mtime)) : [],
  };
}

/**
 * Shell command that builds an installable APK. Debug builds: signed with the PC's debug key, so they
 * install without the release keystore (which stays on the server and is never mirrored).
 */
export function buildCommand(kind: 'flutter' | 'gradle', platform: 'posix' | 'win32'): string {
  if (kind === 'flutter') return 'flutter build apk --debug';
  return platform === 'win32' ? 'gradlew.bat assembleDebug' : 'chmod +x gradlew 2>/dev/null; ./gradlew assembleDebug';
}

/** Local scan (same result shape as SCAN_PY). */
export function scanLocal(root: string, findApks: (root: string) => { path: string; size: number; mtimeMs: number }[]): BuildScan {
  let kind: BuildScan['kind'] = null;
  let dir: string | null = null;
  const visit = (d: string, depth: number) => {
    if (kind || depth > 3) return;
    const has = (f: string) => existsSync(path.join(d, f));
    if (has('pubspec.yaml') && has('android')) {
      kind = 'flutter';
      dir = d;
      return;
    }
    if ((has('gradlew') || has('gradlew.bat')) && (has('app/build.gradle') || has('app/build.gradle.kts'))) {
      kind = 'gradle';
      dir = d;
      return;
    }
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory() && !SKIP.includes(e.name) && !e.name.startsWith('.') && e.name !== 'build') visit(path.join(d, e.name), depth + 1);
  };
  visit(root, 0);
  let appId: string | null = null;
  if (dir) {
    for (const f of ['app/build.gradle.kts', 'app/build.gradle', 'android/app/build.gradle.kts', 'android/app/build.gradle']) {
      try {
        const m = readFileSync(path.join(dir, f), 'utf8').match(/applicationId\s*=?\s*["']([\w.]+)["']/);
        if (m) {
          appId = m[1]!;
          break;
        }
      } catch {
        /* next */
      }
    }
  }
  return { kind, dir, appId, apks: findApks(root).map((a) => ({ path: a.path, size: a.size, mtime: Math.round(a.mtimeMs) })) };
}

export interface PhoneDevice {
  serial: string;
  label: string;
}

export interface PhoneInstallDeps {
  /** Remote project (files on the server) or null for a local project. */
  remote(): { scan(): Promise<BuildScan>; fetch(apk: ApkInfo, onBytes: (n: number) => void): Promise<Buffer>; key: string } | null;
  /** Local mirror folder of the server project (builds run there, on this PC). */
  localMirror(): string | null;
  localProject(): string | null;
  scanLocal(root: string): BuildScan;
  buildLocal(dir: string, cmd: string, onLine: (l: string) => void, signal: AbortSignal): Promise<void>;
  cacheDir: string;
  pickDevice(): Promise<PhoneDevice | null>;
  /** Kick a reconnect of a saved WLAN phone (best effort). */
  reconnect(): Promise<void>;
  install(serial: string, apkPath: string): Promise<void>;
  packageName(apkPath: string): Promise<string | null>;
  launch(serial: string, pkg: string): Promise<void>;
  log(msg: string): void;
  onStatus(s: PhoneInstallStatus): void;
  platform: 'posix' | 'win32';
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

class Cancelled extends Error {}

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
        return this.set({ running: false, step: 'error', ok: false, detail, finishedAt: this.now() });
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
    const startedAt = this.now();
    let apk: ApkInfo | null;
    let appId: string | null;
    let fromServer = false;
    if (opts.build !== false) {
      if (!pcRoot) throw new Error('Das Projekt ist noch nicht auf diesen PC gespiegelt – kurz warten, dann nochmal drücken.');
      const found = deps.scanLocal(pcRoot);
      appId = found.appId;
      if (!found.kind || !found.dir) throw new Error('Keine Android-App im Projekt gefunden (kein Flutter-Projekt mit android/ und kein Gradle-Projekt).');
      const cmd = buildCommand(found.kind, deps.platform);
      this.set({ step: 'build', detail: `Baue die App auf diesem PC (${found.kind === 'flutter' ? 'Flutter' : 'Gradle'}) – dauert 1–5 Minuten…` });
      deps.log(`Handy: ${cmd} in ${found.dir}`);
      const tail: string[] = [];
      const onLine = (l: string) => {
        const line = l.trimEnd();
        if (!line) return;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        const m = line.match(/Running Gradle task '([^']+)'|(Built .+\.apk.*)|> Task (:\S+)/);
        if (m) this.set({ detail: `Baue: ${m[1] ?? m[2] ?? m[3]}` });
      };
      try {
        await deps.buildLocal(found.dir, cmd, onLine, signal);
      } catch (err) {
        this.check(signal);
        this.set({ log: tail.slice(-15) });
        const meaningful = tail.map((l) => l.replace(/[│┌┐└┘─]/g, '').trim()).filter(Boolean);
        const hint = (meaningful.filter((l) => /error|FAILURE|not found|No .* found|exception|^\[!\]/i.test(l)).slice(-3).join(' | ') || meaningful.slice(-2).join(' | ')).slice(0, 400);
        const missing = /ENOENT|not recognized|nicht erkannt|command not found/i.test(`${hint} ${(err as Error).message}`);
        throw new Error(missing ? `${found.kind === 'flutter' ? 'Flutter' : 'Java/Android SDK'} ist auf diesem PC nicht installiert – zum Bauen einmal installieren, oder „Ohne Neubau“ nutzen.` : `Build fehlgeschlagen: ${hint || (err as Error).message}`);
      }
      this.check(signal);
      this.set({ step: 'scan', detail: 'Build fertig – suche APK…' });
      // Only an APK written by this build counts (a stale one would hide a broken build).
      apk = pickApk(deps.scanLocal(pcRoot).apks, startedAt - 5_000);
      if (!apk) throw new Error('Build lief durch, aber es wurde keine neue APK gefunden.');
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
      if (this.now() >= waitUntil) throw new Error('Kein Handy verbunden. USB-Kabel einstecken (USB-Debugging an) oder per WLAN koppeln – dann nochmal drücken.');
      const left = Math.ceil((waitUntil - this.now()) / 60_000);
      this.set({ step: 'wait', detail: `${name} ist bereit – warte auf dein Handy (USB oder WLAN-Debugging, noch ${left} Min.)…`, apk: name });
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
      if (/UPDATE_INCOMPATIBLE|signatures do not match/i.test(msg)) {
        throw new Error('Auf dem Handy ist eine anders signierte Version dieser App installiert – die einmal am Handy deinstallieren, dann nochmal drücken.');
      }
      // WLAN connections drop; one reconnect + retry.
      this.set({ detail: `Verbindung gestört – versuche ${name} nochmal…` });
      await deps.reconnect().catch(() => undefined);
      const again = await deps.pickDevice();
      if (!again) throw new Error(`Installation abgebrochen: ${msg}`);
      device = again;
      await deps.install(device.serial, localApk);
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
