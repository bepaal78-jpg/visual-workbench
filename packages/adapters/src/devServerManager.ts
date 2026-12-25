import { execFile, spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { DevServerLogEntry, DevServerState, FrameworkKind, WaitForReloadResult } from '@visual-workbench/core';
import { detectProject } from './detect.js';
import {
  classifyLogLine,
  extractLocalUrl,
  getFrameworkDefinition,
  isIgnoredPath,
  isNativeChangeFile,
  stripAnsi,
} from './frameworks.js';
import type { DevServerManagerEvents, ProjectDetection, ReloadEvent, ReloadSource, StartDevOptions } from './types.js';

type SpawnFn = (command: string, options: SpawnOptions) => ChildProcess;

export interface DevServerManagerOptions {
  /** Injectable for tests. */
  spawnImpl?: SpawnFn;
  platform?: NodeJS.Platform;
  /** Ring buffer size for logs. */
  maxLogEntries?: number;
  /** Local file watcher fallback (default true). */
  enableFileWatcher?: boolean;
  /** Mark as running when no ready signal arrived after this time (default 20 s). */
  readyFallbackMs?: number;
  /** Time to wait for a graceful exit before giving up (default 5 s). */
  killTimeoutMs?: number;
  /** A reload that finished within this window still satisfies waitForReload() (default 1500 ms). */
  recentReloadWindowMs?: number;
  /** Debounce for file watcher events (default 120 ms). */
  watchDebounceMs?: number;
  /** Override the per-framework watcher fallback window. */
  watcherFallbackMs?: number;
  /** Injectable fetch (Metro reload endpoint). */
  fetchImpl?: typeof fetch;
  /**
   * Rewrites a dev command before it is spawned, e.g. the built-in `wb-serve …` live server.
   * The log keeps showing the original command.
   */
  resolveCommand?: (
    command: string,
    ctx: { cwd: string; projectPath: string; url: string | null; fresh?: boolean },
  ) => { command: string; env?: Record<string, string | undefined>; note?: string; /** Runs on this device (not over SSH). */ local?: boolean } | null;
}

interface ReloadWaiter {
  resolve: (r: WaitForReloadResult) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

const MAX_LINE_LENGTH = 4000;

function initialState(): DevServerState {
  return {
    status: 'idle',
    framework: 'unknown',
    projectPath: '',
    command: '',
    desktopUrl: null,
    mobileUrl: null,
    detectedUrls: [],
    lastReloadAt: null,
    lastReloadDurationMs: null,
    errorMessage: null,
  };
}

/** Environment for child dev servers: no browser auto-open, never inherit ELECTRON_RUN_AS_NODE. */
let freshPathCache: { at: number; value: string | null } | null = null;
let freshPathInflight: Promise<string | null> | null = null;

function execText(cmd: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, encoding: 'utf8', timeout }, (_err, stdout) => {
      resolve(String(stdout ?? ''));
    });
  });
}

/** Windows: PATH as currently stored (Machine + User), refreshed asynchronously without freezing the UI. */
async function freshWindowsPathAsync(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  if (freshPathCache && Date.now() - freshPathCache.at < 30_000) return freshPathCache.value;
  if (freshPathInflight) return freshPathInflight;
  freshPathInflight = (async () => {
    const read = async (key: string): Promise<string> => {
      const out = await execText('reg', ['query', key, '/v', 'Path'], 4000);
      const m = /\sPath\s+REG_(?:EXPAND_)?SZ\s+(.*)/i.exec(out);
      return (m?.[1] ?? '').trim().replace(/%([^%]+)%/g, (all, name: string) => process.env[name] ?? all);
    };
    const [machine, user] = await Promise.all([
      read('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
      read('HKCU\\Environment'),
    ]);
    const value = [machine, user].filter(Boolean).join(';') || null;
    freshPathCache = { at: Date.now(), value };
    freshPathInflight = null;
    return value;
  })();
  return freshPathInflight;
}

/** Inherited PATH + cached stored PATH + well-known SDK folders, without duplicates (never blocks). */
function mergedPath(current: string | undefined, fresh: string | null = freshPathCache?.value ?? null): string | undefined {
  if (process.platform !== 'win32') return current;
  const home = process.env['USERPROFILE'] ?? '';
  const local = process.env['LOCALAPPDATA'] ?? '';
  const known = [
    'C:\\src\\flutter\\bin',
    home && path.join(home, 'flutter', 'bin'),
    home && path.join(home, 'dev', 'flutter', 'bin'),
    local && path.join(local, 'Pub', 'Cache', 'bin'),
  ].filter((p): p is string => Boolean(p) && existsSync(p as string));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of [...(current ?? '').split(';'), ...(fresh ?? '').split(';'), ...known]) {
    const t = part.trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.join(';');
}

export function buildChildEnv(extra?: Record<string, string | undefined>, freshWinPath?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extra ?? {}) };
  if (process.platform === 'win32') {
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
    env[key] = mergedPath(env[key], freshWinPath ?? freshPathCache?.value ?? null);
  }
  // Only an explicit request (the built-in wb-serve runs on Electron's Node) keeps it.
  if (extra?.['ELECTRON_RUN_AS_NODE'] !== '1') delete env['ELECTRON_RUN_AS_NODE'];
  delete env['ELECTRON_NO_ATTACH_CONSOLE'];
  env['BROWSER'] = 'none';
  // Keep dev servers in interactive mode (CI=1 disables Expo/Flutter key commands).
  if (env['CI'] === undefined) delete env['CI'];
  return env;
}

/**
 * Kills a process and its whole child tree.
 * Windows: `taskkill /pid <pid> /T /F` (shell:true spawns cmd.exe, so the real server is a grandchild).
 * POSIX: the child was spawned detached → kill the process group.
 */
export function killProcessTree(pid: number, platform: NodeJS.Platform = process.platform): Promise<void> {
  return new Promise((resolve) => {
    if (platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 1500).unref();
  });
}

/** Synchronous variant for `process.on('exit')` emergency cleanup. */
export function killProcessTreeSync(pid: number, platform: NodeJS.Platform = process.platform): void {
  try {
    if (platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    /* already gone */
  }
}

export class DevServerManager extends EventEmitter<DevServerManagerEvents> {
  private readonly opts: Required<Omit<DevServerManagerOptions, 'spawnImpl' | 'watcherFallbackMs' | 'fetchImpl' | 'resolveCommand'>> &
    Pick<DevServerManagerOptions, 'watcherFallbackMs'>;
  private readonly spawnImpl: SpawnFn;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly resolveCommand: DevServerManagerOptions['resolveCommand'];
  private state: DevServerState = initialState();
  private logs: DevServerLogEntry[] = [];
  private runLogStart = 0;
  private logCounter = 0;
  private child: ChildProcess | null = null;
  private stopping = false;
  /** Server run over SSH: a dropped connection (exit 255) is retried a few times. */
  private remoteRun = false;
  private sshRetries = 0;
  /** Crashes reported by the server's supervisor (our own child, the log connection, stays alive). */
  private crashes = 0;
  private lastCrashAt = 0;
  private slowReported = false;
  /** Next restart only re-attaches (dropped connection) – the server side keeps running. */
  private reconnecting = false;
  /** Next start was requested as a real restart (user) – replace a still running server-side process. */
  private freshStart = false;
  private sshRetryTimer: NodeJS.Timeout | null = null;
  private exitPromise: Promise<void> | null = null;
  private detection: ProjectDetection | null = null;
  private urlLocked = { desktop: false, mobile: false };
  private urlFromLog = false;
  private probeAttempts = 0;
  private lineBuffers = { stdout: '', stderr: '' };

  private watcher: FSWatcher | null = null;
  private watchDebounce: NodeJS.Timeout | null = null;
  private watcherFallbackTimer: NodeJS.Timeout | null = null;
  private readyFallbackTimer: NodeJS.Timeout | null = null;
  private readyProbeTimer: NodeJS.Timeout | null = null;
  private startedAtMs = 0;
  private changedFiles = new Set<string>();

  /** Start time of the in-flight reload (file change, log "start" or manual trigger). */
  private pendingSince: number | null = null;
  private pendingSource: ReloadSource = 'log';
  private lastReloadAtMs: number | null = null;
  private lastFileChangeAt: number | null = null;
  private waiters = new Set<ReloadWaiter>();
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private startEpoch = 0;

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(fn, fn);
    this.lifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  constructor(options: DevServerManagerOptions = {}) {
    super();
    this.spawnImpl = options.spawnImpl ?? ((command, spawnOptions) => spawn(command, spawnOptions));
    this.fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    this.resolveCommand = options.resolveCommand;
    this.opts = {
      platform: options.platform ?? process.platform,
      maxLogEntries: options.maxLogEntries ?? 2000,
      enableFileWatcher: options.enableFileWatcher ?? true,
      readyFallbackMs: options.readyFallbackMs ?? 20000,
      killTimeoutMs: options.killTimeoutMs ?? 5000,
      recentReloadWindowMs: options.recentReloadWindowMs ?? 1500,
      watchDebounceMs: options.watchDebounceMs ?? 120,
      watcherFallbackMs: options.watcherFallbackMs,
    };
  }

  // ---------------------------------------------------------------- getters

  getState(): DevServerState {
    return { ...this.state };
  }

  getLogs(): DevServerLogEntry[] {
    return [...this.logs];
  }

  getDetection(): ProjectDetection | null {
    return this.detection;
  }

  getPid(): number | null {
    return this.child?.pid ?? null;
  }

  isRunning(): boolean {
    return this.child !== null && ['starting', 'running', 'reloading'].includes(this.state.status);
  }

  clearLogs(): void {
    this.logs = [];
    this.runLogStart = 0;
  }

  // -------------------------------------------------------------- lifecycle

  start(options: StartDevOptions): Promise<DevServerState> {
    const epoch = ++this.startEpoch;
    return this.runSerialized(() => this.startInternal(options, epoch));
  }

  private async startInternal(options: StartDevOptions, epoch: number): Promise<DevServerState> {
    if (epoch !== this.startEpoch) return this.getState();
    if (this.child) await this.stopInternal();
    if (epoch !== this.startEpoch) return this.getState();

    const projectPath = path.resolve(options.projectPath);
    const spawnCwd = options.cwd ? path.resolve(options.cwd) : projectPath;
    let detection: ProjectDetection;
    try {
      detection = await detectProject(spawnCwd);
    } catch (err) {
      detection = {
        framework: 'unknown',
        reason: `Detection failed: ${(err as Error).message}`,
        packageManager: 'npm',
        devCommand: null,
        desktopUrl: null,
        mobileUrl: null,
      };
    }
    this.detection = detection;
    if (epoch !== this.startEpoch) return this.getState();
    const framework: FrameworkKind = options.framework && options.framework !== 'unknown' ? options.framework : detection.framework;
    let command = options.command?.trim() || detection.devCommand;
    // Fresh checkouts / server mirrors come without node_modules: install first, then start.
    if (command && needsNodeInstall(spawnCwd, command)) {
      const pm = detection.packageManager || 'npm';
      command = `${pm} install && ${command}`;
    }

    this.urlLocked = { desktop: Boolean(options.desktopUrl), mobile: Boolean(options.mobileUrl) };
    this.urlFromLog = false;
    this.probeAttempts = 0;
    this.crashes = 0;
    this.slowReported = false;
    this.runLogStart = this.logs.length;
    this.pendingSince = null;
    this.lastFileChangeAt = null;
    this.lineBuffers = { stdout: '', stderr: '' };
    this.setState({
      status: 'starting',
      framework,
      projectPath,
      command: command ?? '',
      desktopUrl: options.desktopUrl ?? null,
      mobileUrl: options.mobileUrl ?? options.desktopUrl ?? null,
      detectedUrls: [],
      errorMessage: null,
      phase: command && INSTALL_PREFIX.test(command) ? 'installing' : null,
    });

    if (!command) {
      const msg = `Kein Dev-Befehl für dieses Projekt gefunden (${detection.reason}). Bitte devCommand in den Einstellungen setzen.`;
      this.pushLog('system', msg, true);
      this.setState({ status: 'error', errorMessage: msg });
      return this.getState();
    }

    // A port still held (leftover Flutter/Dart/Node of an earlier run) would make the start fail.
    if (isWinPlatform(this.opts.platform)) {
      const freed = await ensurePortFree(command, this.state.desktopUrl, spawnCwd, projectPath, (m) => this.pushLog('system', m));
      if (epoch !== this.startEpoch) return this.getState();
      if (freed.command !== command && freed.port) {
        command = freed.command;
        let basePath = '/';
        try {
          const prev = this.state.desktopUrl ?? this.detection?.desktopUrl;
          if (prev) basePath = new URL(prev).pathname || '/';
        } catch {
          /* keep '/' */
        }
        const url = `http://localhost:${freed.port}${basePath}`;
        // Port shifted: always update URLs so the preview doesn't hang on the busy port.
        this.urlLocked = { desktop: false, mobile: false };
        this.setState({ desktopUrl: url, mobileUrl: url, command });
      }
    }
    this.pushLog('system', `▶ ${command}  (cwd: ${spawnCwd}, framework: ${framework})`);
    const isWin = this.opts.platform === 'win32';
    const freshWinPath = isWin ? await freshWindowsPathAsync() : null;
    if (epoch !== this.startEpoch) return this.getState();
    if (isWin && spawnCwd.length >= 248) {
      const msg = `Projektpfad ist zu lang für Windows (${spawnCwd.length} Zeichen, max. 247). Bitte den Ordner näher ans Laufwerk verschieben.`;
      this.pushLog('system', msg, true);
      this.setState({ status: 'error', errorMessage: msg });
      return this.getState();
    }
    let child: ChildProcess;
    try {
      const fresh = this.freshStart;
      this.freshStart = false;
      const resolved = this.resolveCommand?.(command, { cwd: spawnCwd, projectPath, url: this.state.desktopUrl ?? this.detection?.desktopUrl ?? null, fresh }) ?? null;
      if (resolved?.note) this.pushLog('system', resolved.note);
      this.remoteRun = !!resolved && !resolved.local && resolved.command !== command;
      child = this.spawnImpl(resolved?.command ?? command, {
        cwd: spawnCwd,
        shell: true,
        env: buildChildEnv({ ...(options.env ?? {}), ...(resolved?.env ?? {}) }, freshWinPath),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX: own process group so we can kill the whole tree.
        detached: !isWin,
      });
    } catch (err) {
      const msg = `Dev-Server konnte nicht gestartet werden: ${(err as Error).message}`;
      this.pushLog('system', msg, true);
      this.setState({ status: 'error', errorMessage: msg });
      return this.getState();
    }

    this.child = child;
    this.stopping = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onChunk('stdout', chunk));
    child.stderr?.on('data', (chunk: string) => this.onChunk('stderr', chunk));
    // Pipe errors (EPIPE/ENOTCONN, e.g. when Windows refuses an over-long cwd) must never crash the app:
    // the child's own 'error'/'exit' events report the failure.
    for (const s of [child.stdin, child.stdout, child.stderr]) s?.on('error', () => {});

    this.exitPromise = new Promise<void>((resolve) => {
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
        if (done) return;
        done = true;
        this.onExit(child, code, signal, error);
        resolve();
      };
      child.once('exit', (code, signal) => finish(code, signal));
      child.once('error', (err) => finish(null, null, err));
    });

    // Ready = the page really answers. Probe fast at first so warm servers appear immediately.
    this.startedAtMs = Date.now();
    this.probeAttempts = 0;
    this.scheduleReadyProbe(child, 150);
    this.readyFallbackTimer = setTimeout(() => {
      if (this.child !== child || this.state.status !== 'starting') return;
      if (this.probeUrl()) {
        this.pushLog('system', `Server kompiliert noch – Vorschau erscheint automatisch, sobald ${this.probeUrl()} antwortet.`);
        return;
      }
      this.pushLog('system', 'Kein Ready-Signal erkannt – Prozess läuft, Status wird auf "running" gesetzt.');
      this.markReady();
    }, this.opts.readyFallbackMs);
    this.readyFallbackTimer.unref?.();

    this.startWatcher(projectPath);
    return this.getState();
  }

  stop(): Promise<DevServerState> {
    this.startEpoch++;
    if (this.sshRetryTimer) clearTimeout(this.sshRetryTimer);
    this.sshRetryTimer = null;
    return this.runSerialized(() => this.stopInternal());
  }

  private async stopInternal(): Promise<DevServerState> {
    const child = this.child;
    this.stopWatcher();
    this.clearTimers();
    if (!child) {
      if (this.state.status !== 'idle') this.setState({ status: 'stopped' });
      return this.getState();
    }
    this.stopping = true;
    this.pushLog('system', '■ Dev-Server wird beendet…');
    const exited = this.exitPromise ?? Promise.resolve();
    // Windows: capture process tree asynchronously so stopping never freezes the main thread.
    const tree = this.opts.platform === 'win32' && child.pid != null ? descendantsOf(await windowsProcesses(), child.pid) : [];
    // Flutter: quit via its own key command first, so the web server and Dart processes end cleanly.
    if (this.state.framework === 'flutter' && child.stdin && !child.stdin.destroyed && child.exitCode === null) {
      try {
        child.stdin.write('q\n');
      } catch {
        /* closed */
      }
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2500).unref?.())]);
    }
    if (child.pid != null && child.exitCode === null && child.signalCode === null) {
      await killProcessTree(child.pid, this.opts.platform);
    }
    await Promise.race([exited, new Promise<void>((r) => setTimeout(r, this.opts.killTimeoutMs).unref?.())]);
    await killSurvivors(tree);
    if (this.child === child) {
      // Process did not report exit in time – force state anyway.
      this.child = null;
      this.setState({ status: 'stopped' });
    }
    return this.getState();
  }

  restart(options?: Partial<StartDevOptions>): Promise<DevServerState> {
    const epoch = ++this.startEpoch;
    const fresh = !this.reconnecting;
    this.reconnecting = false;
    return this.runSerialized(async () => {
      const s = this.state;
      this.freshStart = fresh;
      const projectPath = options?.projectPath ?? s.projectPath;
      if (!projectPath) throw new Error('restart(): kein Projekt gestartet');
      await this.stopInternal();
      return this.startInternal(
        {
          projectPath,
          framework: options?.framework ?? s.framework,
          command: options?.command ?? (s.command || undefined),
          desktopUrl: options?.desktopUrl ?? (this.urlLocked.desktop ? (s.desktopUrl ?? undefined) : undefined),
          mobileUrl: options?.mobileUrl ?? (this.urlLocked.mobile ? (s.mobileUrl ?? undefined) : undefined),
          env: options?.env,
        },
        epoch,
      );
    });
  }

  /** Emergency synchronous cleanup (process 'exit' handler). */
  stopSync(): void {
    this.startEpoch++;
    const child = this.child;
    this.stopWatcher();
    this.clearTimers();
    if (child?.pid != null && child.exitCode === null) {
      this.stopping = true;
      killProcessTreeSync(child.pid, this.opts.platform);
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
    this.resolveWaiters({ reloaded: false, errorMessage: 'Dev-Server-Manager wurde beendet' });
    this.removeAllListeners();
  }

  // ------------------------------------------------------------ reload API

  /**
   * Forces a reload. Flutter/Metro: writes `r` to stdin (+ Metro /reload endpoint);
   * plain scripts: restarts the process; web HMR: emits a "manual" reload notification
   * so the host can reload the preview webviews.
   */
  async triggerManualReload(): Promise<void> {
    if (!this.child || !this.isRunning()) throw new Error('Dev-Server läuft nicht');
    const def = getFrameworkDefinition(this.state.framework);
    this.beginReload('manual');
    switch (def.manualReload) {
      case 'stdin-r': {
        this.pushLog('system', '↻ Manueller Reload (r)');
        this.child.stdin?.write('r\n');
        if (this.state.framework === 'expo-react-native') await this.pingMetroReload();
        break;
      }
      case 'restart': {
        this.pushLog('system', '↻ Manueller Reload (Prozess-Neustart)');
        await this.restart();
        // Already up again (fast start): done now; otherwise markReady() completes it.
        if (this.state.status === 'running') this.completeReload('restart');
        else this.beginReload('restart');
        break;
      }
      case 'notify': {
        this.pushLog('system', '↻ Manueller Reload (Preview-Neuladen)');
        this.completeReload('manual');
        break;
      }
    }
  }

  /**
   * Resolves on the next completed reload (or immediately when a reload finished within
   * `recentReloadWindowMs` and no newer change is pending). Never sleeps blindly.
   */
  async waitForReload(timeoutMs = 5000): Promise<WaitForReloadResult> {
    // Edit → immediate wait: give the watcher time to see the edit, else the previous reload answers for it.
    if (this.isRunning() && this.pendingSince === null && this.lastReloadAtMs !== null && Date.now() - this.lastReloadAtMs <= this.opts.recentReloadWindowMs) {
      await new Promise((r) => setTimeout(r, Math.min(timeoutMs, this.opts.watchDebounceMs + 80)));
    }
    return this.waitForReloadSignal(timeoutMs);
  }

  private waitForReloadSignal(timeoutMs: number): Promise<WaitForReloadResult> {
    const startedAt = Date.now();
    if (!this.isRunning()) {
      return Promise.resolve({
        reloaded: false,
        durationMs: 0,
        lastReloadAt: this.state.lastReloadAt,
        errorMessage: this.state.errorMessage ?? 'Dev-Server läuft nicht',
      });
    }
    if (
      this.pendingSince === null &&
      this.lastReloadAtMs !== null &&
      startedAt - this.lastReloadAtMs <= this.opts.recentReloadWindowMs &&
      this.lastReloadAtMs >= (this.lastFileChangeAt ?? 0)
    ) {
      return Promise.resolve({
        reloaded: !this.state.errorMessage,
        durationMs: this.state.lastReloadDurationMs ?? 0,
        lastReloadAt: this.state.lastReloadAt,
        errorMessage: this.state.errorMessage,
      });
    }
    const timeout = Math.max(50, Math.min(timeoutMs, 120000));
    return new Promise((resolve) => {
      const waiter: ReloadWaiter = {
        resolve,
        startedAt,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve({
            reloaded: false,
            durationMs: Date.now() - startedAt,
            lastReloadAt: this.state.lastReloadAt,
            errorMessage: `Kein Reload-Signal innerhalb von ${timeout} ms`,
          });
        }, timeout),
      };
      this.waiters.add(waiter);
    });
  }

  /** Lets the host feed external reload signals (e.g. webview did-finish-load). */
  notifyExternalReload(source: ReloadSource = 'log', signal?: string): void {
    this.completeReload(source, signal);
  }

  // ------------------------------------------------------------ internals

  private setState(patch: Partial<DevServerState>): void {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.getState());
  }

  private pushLog(stream: DevServerLogEntry['stream'], text: string, isError = false): DevServerLogEntry {
    const entry: DevServerLogEntry = {
      id: `log-${Date.now().toString(36)}-${(++this.logCounter).toString(36)}`,
      timestamp: new Date().toISOString(),
      stream,
      text: text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)}…` : text,
      ...(isError ? { isError: true } : {}),
    };
    this.logs.push(entry);
    if (this.logs.length > this.opts.maxLogEntries) {
      const removed = this.logs.length - this.opts.maxLogEntries;
      this.logs.splice(0, removed);
      this.runLogStart = Math.max(0, this.runLogStart - removed);
    }
    this.emit('log', entry);
    return entry;
  }

  private onChunk(stream: 'stdout' | 'stderr', chunk: string): void {
    const buffered = this.lineBuffers[stream] + chunk;
    const parts = buffered.split(/\r\n|\n|\r/);
    this.lineBuffers[stream] = parts.pop() ?? '';
    // Flush very long partial lines (progress output without newline).
    if (this.lineBuffers[stream].length > MAX_LINE_LENGTH) {
      parts.push(this.lineBuffers[stream]);
      this.lineBuffers[stream] = '';
    }
    for (const raw of parts) this.onLine(stream, raw);
  }

  private onLine(stream: 'stdout' | 'stderr', raw: string): void {
    const line = stripAnsi(raw).replace(/\s+$/, '');
    if (!line.trim()) return;
    // SSH tunnel (dev server on the server): readiness probes before the server listens – noise.
    if (/^channel \d+: open failed: connect failed/.test(line)) return;
    if (this.onSupervisorLine(line)) return;
    if (this.state.phase === 'installing' && /^> \S+.* \S+$/.test(line)) this.setState({ phase: null }); // npm run header: install is done
    const signal = classifyLogLine(this.state.framework, line);
    // Compilers (tsc, esbuild, webpack) print their errors on stdout: those count too.
    const looksError =
      signal === 'reload-error' ||
      (stream === 'stderr' && /\b(error|failed|exception)\b/i.test(line)) ||
      /\berror TS\d+:|^\S.*\(\d+,\d+\): error\b|^✘ \[ERROR\]|^ERROR in\b|^(?:Uncaught )?(?:Syntax|Type|Reference)Error\b|nicht erkannt|konnte nicht gefunden werden/.test(line);
    this.pushLog(stream, line, looksError);

    const url = extractLocalUrl(line);
    if (url) this.onUrlDetected(url);

    switch (signal) {
      case 'ready':
        if (this.crashes < 2) this.markReady();
        break;
      case 'reload-start':
        if (this.state.status !== 'starting') this.beginReload('log');
        break;
      case 'reload-complete':
        if (this.state.status === 'starting') this.markReady();
        else this.completeReload('log', line);
        break;
      case 'reload-error':
        if (this.state.status !== 'starting') this.failReload(line);
        else this.setState({ errorMessage: line });
        break;
      default:
        break;
    }
  }

  /** Lines of the supervisor on the server (remoteDevScript): install progress and crashes. */
  private onSupervisorLine(line: string): boolean {
    if (!line.startsWith('[workbench] ')) return false;
    const crash = /^\[workbench\] Dev-Server abgestürzt \(Code (-?\d+)\)/.exec(line);
    this.pushLog(crash ? 'stderr' : 'system', line, !!crash || line.includes('konnten nicht installiert'));
    if (/Pakete fehlen/.test(line)) this.setState({ phase: 'installing' });
    else if (/Pakete installiert|Pakete konnten nicht/.test(line)) this.setState({ phase: null });
    if (!crash) return true;
    const now = Date.now();
    this.crashes = now - this.lastCrashAt > 120_000 ? 1 : this.crashes + 1;
    this.lastCrashAt = now;
    // It was up and died: back to "starting" until the page answers again.
    if (this.child && (this.state.status === 'running' || this.state.status === 'reloading')) {
      this.setState({ status: 'starting' });
      this.probeAttempts = 0;
      this.startedAtMs = now;
      if (!this.readyProbeTimer) this.scheduleReadyProbe(this.child, 1500);
    }
    return true;
  }

  /** Waiting for the page: starting, or reported as failed while the server still retries by itself. */
  private isWaiting(): boolean {
    return this.state.status === 'starting' || (this.state.status === 'error' && (this.crashes > 0 || this.slowReported));
  }

  /** The page did not answer: after repeated crashes (or 10 silent minutes) say so instead of "starting" forever. */
  private reportStuck(url: string): void {
    if (this.state.status !== 'starting') return;
    let msg = '';
    if (this.crashes >= 3) {
      msg = `Dev-Server stürzt beim Start immer wieder ab – ${this.crashHint() ?? 'Grund steht im Log'}`;
    } else if (!this.slowReported && Date.now() - this.startedAtMs > 10 * 60_000) {
      this.slowReported = true;
      msg = `Dev-Server läuft, aber ${url} antwortet seit 10 Minuten nicht (falscher Port?).`;
    }
    if (!msg) return;
    this.pushLog('system', msg, true);
    this.setState({ status: 'error', errorMessage: msg, phase: null });
    this.resolveWaiters({ reloaded: false, errorMessage: msg });
  }

  private onUrlDetected(url: string): void {
    let normalized = url.replace(/\/?$/, '/');
    // Servers print their bare origin even with a base path (Next.js basePath): keep the detected path.
    try {
      const d = new URL(this.detection?.desktopUrl ?? '');
      const u = new URL(normalized);
      if (u.port === d.port && u.pathname === '/' && d.pathname !== '/') normalized = u.origin + d.pathname;
    } catch {
      /* no detection URL */
    }
    const patch: Partial<DevServerState> = {};
    if (!this.state.detectedUrls.includes(normalized)) {
      patch.detectedUrls = [...this.state.detectedUrls, normalized];
    }
    // The first real URL printed by the dev server beats a stale/default hint (e.g. port shifted 3000 -> 3001).
    const allowOverride = !this.urlFromLog && this.state.status === 'starting';
    if ((!this.urlLocked.desktop || allowOverride) && this.state.desktopUrl !== normalized) {
      patch.desktopUrl = normalized;
      this.urlLocked.desktop = true;
    }
    if ((!this.urlLocked.mobile || allowOverride) && this.state.mobileUrl !== normalized) {
      patch.mobileUrl = normalized;
      this.urlLocked.mobile = true;
    }
    this.urlFromLog = true;
    if (Object.keys(patch).length) this.setState(patch);
    // Repeated crashes: only a real answer counts, not the URL it prints before dying.
    if (this.state.status === 'starting' && this.crashes < 2) this.markReady();
  }

  private probeUrl(): string | null {
    const url = this.state.desktopUrl || this.detection?.desktopUrl || null;
    return url && /^https?:\/\//i.test(url) ? url : null;
  }

  private nextProbeDelayMs(): number {
    this.probeAttempts++;
    if (this.probeAttempts <= 2) return 250;
    if (this.probeAttempts <= 5) return 400;
    if (this.probeAttempts <= 10) return 600;
    return 900;
  }

  /** Polls the dev URL until it answers (any HTTP status), then marks the server ready. */
  private scheduleReadyProbe(child: ChildProcess, delayMs: number): void {
    if (!this.fetchImpl) return;
    this.readyProbeTimer = setTimeout(() => {
      this.readyProbeTimer = null;
      if (this.child !== child || !this.isWaiting()) return;
      const url = this.probeUrl();
      if (!url) {
        this.scheduleReadyProbe(child, this.nextProbeDelayMs());
        return;
      }
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      this.fetchImpl!(url, { method: 'GET', signal: ctrl.signal, redirect: 'manual' })
        .then((res) => {
          clearTimeout(t);
          void res.body?.cancel().catch(() => undefined);
          if (this.child === child && this.isWaiting()) {
            this.pushLog('system', `Seite antwortet (${res.status}) – Vorschau wird geladen.`);
            this.markReady();
            this.crashes = 0; // after markReady: isWaiting() needs it to leave the error state
          }
        })
        .catch(() => {
          clearTimeout(t);
          if (this.child !== child || !this.isWaiting()) return;
          this.reportStuck(url);
          this.scheduleReadyProbe(child, this.nextProbeDelayMs());
        });
    }, delayMs);
    this.readyProbeTimer.unref?.();
  }

  private markReady(): void {
    if (!this.isWaiting()) return;
    this.sshRetries = 0;
    this.slowReported = false;
    if (this.readyFallbackTimer) clearTimeout(this.readyFallbackTimer);
    this.readyFallbackTimer = null;
    const patch: Partial<DevServerState> = { status: 'running', errorMessage: null, phase: null };
    // Fall back to the framework default URL when the server never printed one.
    if (!this.state.desktopUrl && this.detection?.desktopUrl) patch.desktopUrl = this.detection.desktopUrl;
    if (!this.state.mobileUrl && (patch.desktopUrl ?? this.state.desktopUrl)) patch.mobileUrl = patch.desktopUrl ?? this.state.desktopUrl;
    this.setState(patch);
    this.pushLog('system', `✓ Dev-Server bereit${this.state.desktopUrl ? ` – ${this.state.desktopUrl}` : ''}`);
    if (this.pendingSince !== null && this.pendingSource === 'restart') this.completeReload('restart');
  }

  private beginReload(source: ReloadSource): void {
    if (this.pendingSince === null) {
      this.pendingSince = Date.now();
      this.pendingSource = source;
    } else if (source === 'restart' || source === 'manual') {
      this.pendingSource = source;
    }
    if (this.state.status === 'running') this.setState({ status: 'reloading' });
  }

  private completeReload(source: ReloadSource, signal?: string): void {
    const now = Date.now();
    const durationMs = this.pendingSince !== null ? now - this.pendingSince : 0;
    this.pendingSince = null;
    if (this.watcherFallbackTimer) clearTimeout(this.watcherFallbackTimer);
    this.watcherFallbackTimer = null;
    this.lastReloadAtMs = now;
    const completedAt = new Date(now).toISOString();
    this.setState({
      status: this.child ? 'running' : this.state.status,
      lastReloadAt: completedAt,
      lastReloadDurationMs: durationMs,
      errorMessage: null,
    });
    const event: ReloadEvent = { framework: this.state.framework, source, durationMs, completedAt, ...(signal ? { signal } : {}) };
    this.emit('reload', event);
    this.resolveWaiters({ reloaded: true, durationMs, errorMessage: null });
  }

  private failReload(line: string): void {
    const now = Date.now();
    const durationMs = this.pendingSince !== null ? now - this.pendingSince : 0;
    this.pendingSince = null;
    if (this.watcherFallbackTimer) clearTimeout(this.watcherFallbackTimer);
    this.watcherFallbackTimer = null;
    this.lastReloadAtMs = now;
    this.setState({ status: this.child ? 'running' : this.state.status, errorMessage: line, lastReloadAt: new Date(now).toISOString(), lastReloadDurationMs: durationMs });
    this.emit('reload', {
      framework: this.state.framework,
      source: 'log',
      durationMs,
      completedAt: new Date(now).toISOString(),
      signal: line,
      errorMessage: line,
    });
    this.resolveWaiters({ reloaded: false, durationMs, errorMessage: line });
  }

  private resolveWaiters(result: { reloaded: boolean; durationMs?: number; errorMessage: string | null }): void {
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve({
        reloaded: result.reloaded,
        durationMs: result.durationMs ?? Date.now() - w.startedAt,
        lastReloadAt: this.state.lastReloadAt,
        errorMessage: result.errorMessage,
      });
    }
    this.waiters.clear();
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.child !== child) return;
    // Flush partial lines.
    for (const s of ['stdout', 'stderr'] as const) {
      if (this.lineBuffers[s]) this.onLine(s, this.lineBuffers[s]);
      this.lineBuffers[s] = '';
    }
    this.child = null;
    this.exitPromise = null;
    this.clearTimers();
    this.stopWatcher();
    this.pendingSince = null;
    if (this.stopping) {
      this.pushLog('system', '■ Dev-Server beendet.');
      this.setState({ status: 'stopped' });
      this.resolveWaiters({ reloaded: false, errorMessage: 'Dev-Server wurde beendet' });
      return;
    }
    const hint = error ? null : this.crashHint();
    const msg = error
      ? `Dev-Server-Prozess Fehler: ${error.message}`
      : `Dev-Server unerwartet beendet (Code ${code ?? '–'}${signal ? `, Signal ${signal}` : ''})${hint ? ` – ${hint}` : ''}`;
    const clean = !error && code === 0;
    this.pushLog('system', msg, !clean);
    // Dev server on the server: it keeps running there (supervisor) – only the connection is gone.
    // 255 = SSH dropped (Wi-Fi switch, sleep, VPN): reconnect without limit; other exits a few times.
    if (!error && this.remoteRun && (code === 255 || this.sshRetries < 3)) {
      this.sshRetries++;
      const wait = Math.min(15000, 1000 * 2 ** Math.min(this.sshRetries - 1, 4));
      this.pushLog('system', `↻ Verbindung zum Server weg – verbinde neu in ${wait / 1000} s (Server läuft weiter) …`);
      this.setState({ status: 'starting', errorMessage: null });
      if (this.sshRetryTimer) clearTimeout(this.sshRetryTimer);
      this.sshRetryTimer = setTimeout(() => {
        this.sshRetryTimer = null;
        if (this.child || this.stopping) return;
        this.reconnecting = true;
        void this.restart().catch(() => undefined);
      }, wait);
      return;
    }
    this.setState(clean ? { status: 'stopped' } : { status: 'error', errorMessage: msg });
    this.resolveWaiters({ reloaded: false, errorMessage: msg });
  }

  /** A short, actionable reason from the current run's last log lines of a crashed dev server. */
  private crashHint(): string | null {
    const currentLogs = this.logs.slice(this.runLogStart);
    const recent = currentLogs.slice(-40).map((l) => l.text).join('\n');
    if (/enable Developer Mode|symlink support/i.test(recent)) return 'Windows-Entwicklermodus fehlt (Einstellungen → Für Entwickler → Entwicklermodus).';
    if (/EADDRINUSE|address already in use|Port \d+ is (already )?in use/i.test(recent)) return 'Port ist schon belegt – anderer Dev-Server läuft noch.';
    if (/is not recognized as an internal or external command|nicht als interner oder externer Befehl|ist entweder falsch geschrieben|command not found|: not found$|ENOENT/im.test(recent)) {
      const cmd = /(?:^|: )([\w@./-]+): (?:command )?not found$/m.exec(recent)?.[1];
      return cmd ? `Befehl "${cmd}" nicht gefunden – Pakete unvollständig oder Werkzeug fehlt.` : 'Befehl nicht gefunden – Werkzeug (z. B. Node/Flutter) fehlt oder ist nicht im PATH.';
    }
    if (/Cannot find module|MODULE_NOT_FOUND/i.test(recent)) return 'Abhängigkeiten fehlen – npm install ausführen.';
    const err = currentLogs.slice(-20).reverse().find((l) => l.isError && l.stream !== 'system' && !l.text.startsWith('[workbench]') && l.text.trim());
    return err ? (err.text ?? '').trim().slice(0, 180) : null;
  }

  private clearTimers(): void {
    for (const t of [this.readyFallbackTimer, this.readyProbeTimer, this.watcherFallbackTimer, this.watchDebounce]) if (t) clearTimeout(t);
    this.readyFallbackTimer = null;
    this.readyProbeTimer = null;
    this.watcherFallbackTimer = null;
    this.watchDebounce = null;
  }

  private async pingMetroReload(): Promise<void> {
    const base = this.state.desktopUrl ?? this.detection?.desktopUrl;
    if (!base || !this.fetchImpl) return;
    try {
      const url = new URL('/reload', base).toString();
      await this.fetchImpl(url, { method: 'POST', signal: AbortSignal.timeout(1500) });
    } catch {
      /* Metro not reachable – stdin `r` is the primary path */
    }
  }

  // --------------------------------------------------------- file watcher

  private startWatcher(projectPath: string): void {
    this.stopWatcher();
    if (!this.opts.enableFileWatcher) return;
    const onEvent = (_event: string, filename: string | Buffer | null): void => {
      if (!filename) return;
      const rel = filename.toString();
      if (isIgnoredPath(rel)) return;
      this.onFileChanged(rel);
    };
    try {
      this.watcher = watch(projectPath, { recursive: true, persistent: false }, onEvent);
    } catch {
      try {
        this.watcher = watch(projectPath, { persistent: false }, onEvent);
      } catch (err) {
        this.pushLog('system', `Datei-Watcher nicht verfügbar: ${(err as Error).message}`);
        return;
      }
    }
    this.watcher.on('error', (err) => {
      this.pushLog('system', `Datei-Watcher Fehler: ${err.message}`);
      this.stopWatcher();
    });
  }

  private stopWatcher(): void {
    try {
      this.watcher?.close();
    } catch {
      /* ignore */
    }
    this.watcher = null;
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    this.watchDebounce = null;
    this.changedFiles.clear();
  }

  private onFileChanged(rel: string): void {
    if (!this.isRunning()) return;
    const def = getFrameworkDefinition(this.state.framework);
    const ext = path.extname(rel).toLowerCase();
    const native = isNativeChangeFile(rel);
    if (!native && def.sourceExtensions.length > 0 && !def.sourceExtensions.includes(ext)) return;
    this.changedFiles.add(rel);
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    this.watchDebounce = setTimeout(() => this.flushFileChanges(), this.opts.watchDebounceMs);
  }

  private flushFileChanges(): void {
    this.watchDebounce = null;
    if (!this.child || !this.isRunning()) return;
    const files = [...this.changedFiles];
    this.changedFiles.clear();
    if (files.length === 0) return;
    const def = getFrameworkDefinition(this.state.framework);
    this.lastFileChangeAt = Date.now();

    const nativeFiles = files.filter(isNativeChangeFile);
    for (const file of nativeFiles) {
      this.pushLog('system', `Native Änderung erkannt (${file}) – einmaliger Teil-Rebuild läuft…`);
      this.emit('native-change', { file });
    }

    this.beginReload('file-watcher');
    if (def.reloadOnFileChange && def.manualReload === 'stdin-r' && nativeFiles.length === 0) {
      // Flutter CLI does not hot reload on save by itself → send `r` for the user/AI.
      this.child.stdin?.write('r\n');
    }
    if (this.watcherFallbackTimer) clearTimeout(this.watcherFallbackTimer);
    const fallbackMs = this.opts.watcherFallbackMs ?? def.watcherFallbackMs;
    this.watcherFallbackTimer = setTimeout(() => {
      this.watcherFallbackTimer = null;
      if (this.pendingSince !== null && this.child) {
        this.completeReload('file-watcher', `Datei-Änderung: ${files.slice(0, 3).join(', ')}`);
      }
    }, fallbackMs);
  }
}

/** package.json without node_modules, and the dev command runs through a JS package manager / npx. */
const INSTALL_PREFIX = /^\s*(?:npm|pnpm|yarn|bun)\s+(?:install|ci)\b/;

function needsNodeInstall(cwd: string, command: string): boolean {
  const trimmed = command.trim();
  if (!/^(npm|pnpm|yarn|bun|npx)\b/.test(trimmed)) return false;
  if (/^(npm|pnpm|yarn|bun)\s+(install|ci)\b/.test(trimmed)) return false;
  if (!existsSync(path.join(cwd, 'package.json')) || existsSync(path.join(cwd, 'node_modules'))) return false;
  // No dependencies → nothing to install (saves a few seconds and log noise on every start).
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8').replace(/^\ufeff/, '')) as Record<string, unknown>;
    const has = (k: string): boolean => !!pkg[k] && typeof pkg[k] === 'object' && Object.keys(pkg[k] as object).length > 0;
    return has('dependencies') || has('devDependencies');
  } catch {
    return true;
  }
}

function isWinPlatform(p: NodeJS.Platform): boolean {
  return p === 'win32' && process.platform === 'win32';
}

/** Port the dev command will listen on: `--web-port N` / `--port N` / `-p N`, else the URL's port. */
export function commandPort(command: string, url: string | null): number | null {
  const m = /(?:--web-port|--port|\s-p)[=\s]+(\d{2,5})\b/.exec(command);
  if (m) return Number(m[1]);
  try {
    if (url) {
      const u = new URL(url);
      if (u.port && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) return Number(u.port);
    }
  } catch {
    /* no URL */
  }
  return null;
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** Creation time (any increasing number). */
  created: number;
}

/**
 * Descendants of `root`, deepest first. Windows keeps the parent number of a process after that parent is
 * gone and gives the number to new processes: without comparing the start times, a dev server that got an old
 * number would "own" strangers – csrss.exe and with it all of Windows in the worst case.
 */
export function descendantsOf(rows: ProcessRow[], root: number): ProcessRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const out: ProcessRow[] = [];
  const seen = new Set<number>([root]);
  const walk = (parent: ProcessRow, depth: number): void => {
    if (depth > 12) return;
    for (const c of rows) {
      if (c.ppid !== parent.pid || seen.has(c.pid) || c.created < parent.created) continue;
      seen.add(c.pid);
      walk(c, depth + 1);
      out.push(c);
    }
  };
  const top = byPid.get(root);
  if (top) walk(top, 0);
  return out;
}

async function windowsProcesses(): Promise<ProcessRow[]> {
  const outText = await execText(
    'powershell.exe',
    // Milliseconds: ticks do not fit into a JS number exactly. Processes without a start time are Windows' own.
    ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ? { $_.CreationDate } | % { "$($_.ProcessId) $($_.ParentProcessId) $([math]::Floor($_.CreationDate.Ticks / 10000))" }'],
    8000,
  );
  const rows: ProcessRow[] = [];
  for (const line of outText.split(/\r?\n/)) {
    const [pid, ppid, created] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid !== undefined && created && pid !== ppid) rows.push({ pid, ppid, created });
  }
  return rows;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Ends what is left of a process tree – only processes that are still the same ones (number and start time). */
async function killSurvivors(tree: ProcessRow[]): Promise<void> {
  if (!tree.some((t) => isAlive(t.pid))) return;
  const now = new Map((await windowsProcesses()).map((r) => [r.pid, r.created]));
  for (const t of tree) {
    if (now.get(t.pid) !== t.created) continue;
    try {
      process.kill(t.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Parses Windows `netstat -ano` output into a port → listening PIDs map (locale-independent). */
export function parseNetstatOutput(output: string): Map<number, number[]> {
  const map = new Map<number, Set<number>>();
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP/i.test(cols[0]!)) continue;
    // Listening sockets have a wildcard remote address; the state column is localised (ABHÖREN, LISTENING, …).
    if (!/^(?:0\.0\.0\.0|\[::\]|\*):(?:0|\*)$/.test(cols[2]!)) continue;
    const portMatch = /:(\d{1,5})$/.exec(cols[1]!);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    const pid = Number(cols[4]);
    if (!port || !(pid > 0)) continue;
    let set = map.get(port);
    if (!set) {
      set = new Set<number>();
      map.set(port, set);
    }
    set.add(pid);
  }
  const result = new Map<number, number[]>();
  for (const [p, s] of map) result.set(p, [...s]);
  return result;
}

async function getAllListeningPortsAsync(): Promise<Map<number, number[]>> {
  const [v4, v6] = await Promise.all([
    execText('netstat', ['-ano', '-p', 'tcp'], 5000),
    execText('netstat', ['-ano', '-p', 'tcpv6'], 5000),
  ]);
  return parseNetstatOutput(`${v4}\n${v6}`);
}

async function processInfoAsync(pid: number): Promise<{ name: string; commandLine: string }> {
  const out = await execText(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){$p.Name; $p.CommandLine}`],
    6000,
  );
  const [name = '', ...rest] = out.split(/\r?\n/);
  return { name: name.trim(), commandLine: rest.join(' ').trim() };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Makes sure the dev command's port is usable: leftovers of our own dev servers (dart/flutter, or a
 * process started in this project) are ended; a port held by something else → next free port.
 * Uses a single batched netstat snapshot + async queries so the Electron UI never freezes.
 */
async function ensurePortFree(
  command: string,
  url: string | null,
  cwd: string,
  projectPath: string,
  log: (m: string) => void,
): Promise<{ command: string; port: number | null }> {
  const port = commandPort(command, url);
  if (!port) return { command, port: null };
  let ports = await getAllListeningPortsAsync();
  let pids = ports.get(port) ?? [];
  if (!pids.length) return { command, port };
  const lc = (x: string): string => x.toLowerCase();
  const infos = await Promise.all(pids.map(async (pid) => ({ pid, info: await processInfoAsync(pid) })));
  for (const { pid, info } of infos) {
    const ours =
      /^(dart|dartvm|dartaotruntime|flutter)/i.test(info.name) ||
      /flutter_tools|flutter[\\/]bin[\\/]cache/i.test(info.commandLine) ||
      lc(info.commandLine).includes(lc(cwd)) ||
      lc(info.commandLine).includes(lc(projectPath));
    if (ours) {
      log(`Port ${port} war noch von einem alten Dev-Server belegt (${info.name || pid}) – wird beendet.`);
      await killProcessTree(pid, 'win32');
    }
  }
  for (let i = 0; i < 16; i++) {
    ports = await getAllListeningPortsAsync();
    pids = ports.get(port) ?? [];
    if (!pids.length) return { command, port };
    await sleep(200);
  }
  // Still taken by something else: only commands with an explicit port flag can be moved.
  if (!/(?:--web-port|--port|\s-p)[=\s]+\d/.test(command)) return { command, port };
  for (let next = port + 1; next < port + 50; next++) {
    if (!(ports.get(next)?.length)) {
      log(`Port ${port} ist von einem anderen Programm belegt – nehme Port ${next}.`);
      return { command: command.replace(/((?:--web-port|--port|\s-p)[=\s]+)\d{2,5}\b/, `$1${next}`), port: next };
    }
  }
  return { command, port };
}
