import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, KnownProjectEntry } from '@visual-workbench/core';
import { buildChildEnv } from '@visual-workbench/adapters';
import type { T3SyncState, T3ThreadSummary } from '../preload/api.js';

/*
 * Mirrors T3 Code (the installed desktop app) 1:1:
 *  - projects, threads AND run status are READ from T3's own database (`~/.t3/userdata/statev2.sqlite`,
 *    opened read-only) – event-driven: a file watcher on the database's WAL wakes the sync only when
 *    T3 actually wrote something (throttled), plus a slow safety tick. Idle = no work at all;
 *  - everything that CHANGES T3 (new project, new thread, message) goes through the
 *    official `t3` CLI of the installed app (`t3 project add`, `t3 thread start|send`),
 *    so the T3 server applies it and its own window updates immediately;
 *  - messages come from `t3 thread show --json`, but ONLY while the native fallback chat is shown
 *    (the embedded T3 UI renders its own history – no CLI process per AI step).
 */

const requireCjs = createRequire(import.meta.url);
/** Safety tick when no file event arrives (e.g. watcher unsupported). */
const FALLBACK_MS = 60_000;
/** At most one database read per this interval while T3 writes (AI runs write constantly). */
const THROTTLE_MS = 800;
const SHOW_MESSAGES = 60;
const RUNNING = new Set(['preparing', 'queued', 'starting', 'running']);

interface Launcher {
  command: string;
  prefixArgs: string[];
  env: Record<string, string>;
}

interface SqliteDb {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

interface DbProject {
  id: string;
  title: string;
  root: string;
  pinnedAt: string | null;
  tracked: { path: string; name: string }[];
  scratch: boolean;
  activity: string;
}

interface DbThread {
  threadId: string;
  title: string;
  providerInstanceId: string;
  model: string;
  createdAt: string;
  updatedAt: string;
}

interface CliThread {
  threadId: string;
  status?: string;
  title?: string;
  model?: string;
  providerInstanceId?: string;
}

interface CliShow {
  thread: CliThread & { updatedAt?: string };
  messages: { role: string; runId?: string | null; text: string }[];
  error?: unknown;
}

export interface T3SyncDeps {
  getProjectPath(): string;
  /** Skip registering mirror folders of remote projects in local T3 Code. */
  shouldEnsureProject?(folder: string): boolean;
  /** Is the native chat (which needs message history) shown? False while the real T3 UI is embedded. */
  wantsHistory?(): boolean;
  /** Called after every database change wake-up (for other readers of the same DB, e.g. AI activity). */
  onDbChange?(): void;
  onState(state: T3SyncState): void;
  onHistory(threadId: string | null, messages: ChatMessage[]): void;
  onProjects(entries: KnownProjectEntry[]): void;
  log(...args: unknown[]): void;
}

export interface T3SendInput {
  prompt: string;
  /** What the user typed – used for the thread title and the optimistic bubble. */
  displayText: string;
  model?: string;
  reasoning?: string;
  annotationIds?: string[];
  /** Send into exactly this (local) thread – the one shown in the embedded T3 UI. */
  threadId?: string;
}

function t3Home(): string {
  return process.env['T3CODE_HOME']?.trim() || path.join(os.homedir(), '.t3');
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Case-insensitive, separator-normalised path key (Windows paths). */
function norm(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

function isInside(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** Reads the exe + CLI script from the `t3.cmd` launcher the T3 desktop app writes. */
function locateLauncher(): Launcher | null {
  const home = t3Home();
  if (process.platform === 'win32') {
    const cmd = path.join(home, 'bin', 't3.cmd');
    if (existsSync(cmd)) {
      let text = '';
      try {
        text = readFileSync(cmd, 'utf8');
      } catch {
        text = '';
      }
      const m = text.match(/^\s*"([^"\r\n]+\.exe)"\s+"([^"\r\n]+\.m?js)"\s+%\*/m);
      if (m && existsSync(m[1]!)) {
        return {
          command: m[1]!,
          prefixArgs: [m[2]!],
          env: { ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1', T3CODE_CLI_PATH: cmd, T3CODE_HOME: home },
        };
      }
      const mExe = text.match(/^\s*"([^"\r\n]+\.exe)"\s+%\*/m);
      if (mExe && existsSync(mExe[1]!)) {
        return {
          command: mExe[1]!,
          prefixArgs: [],
          env: { T3CODE_CLI_PATH: cmd, T3CODE_HOME: home },
        };
      }
    }
    const standalone = path.join(home, 'bin', 't3.exe');
    return existsSync(standalone) ? { command: standalone, prefixArgs: [], env: { T3CODE_HOME: home } } : null;
  }
  const bin = path.join(home, 'bin', 't3');
  return existsSync(bin) ? { command: bin, prefixArgs: [], env: { T3CODE_HOME: home } } : null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function parseJson<T>(out: string): T {
  const trimmed = out.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const lines = trimmed.split(/\r?\n/);
    const start = lines.findIndex((l) => /^\s*[[{]/.test(l));
    if (start >= 0) return JSON.parse(lines.slice(start).join('\n')) as T;
    throw new Error('T3 CLI lieferte kein JSON');
  }
}

/** Workbench prompts start with "<prefix> Projekt …" context lines, then "---" and the user text. */
function displayUserText(text: string): string {
  if (!/^\[[^\]\r\n]+\] Projekt /.test(text)) return text;
  const idx = text.lastIndexOf('\n---\n');
  return idx >= 0 ? text.slice(idx + 5).trim() : text;
}

function modelSelectionArgs(model?: string, reasoning?: string): { base: string[]; options: string[] } {
  if (!model) return { base: [], options: [] };
  const provider = /^claude/i.test(model)
    ? 'claudeAgent'
    : /^gemini/i.test(model)
      ? 'antigravity'
      : /^(gpt|codex|o\d)/i.test(model)
        ? 'codex'
        : null;
  if (!provider) return { base: [], options: [] };
  const base = ['--provider', provider, '--model', model];
  const r = reasoning?.toLowerCase();
  const options: string[] = [];
  if (r && /^(low|medium|high|xhigh|max|ultrathink)$/.test(r)) {
    if (provider === 'claudeAgent') options.push('--option', `effort=${r === 'ultrathink' ? 'max' : r}`);
    if (provider === 'codex') options.push('--option', `reasoningEffort=${r === 'ultrathink' ? 'xhigh' : r}`);
  }
  return { base, options };
}

/**
 * Builds the PowerShell script that starts T3 Code Desktop silently and hides ONLY its initial
 * boot window once (no screen flash, no taskbar icon), then exits immediately so clicking the
 * T3 Code shortcut later restores the window with zero interference and zero lock conflicts.
 * Paths are passed via `$env:WB_T3_EXE` / `$env:WB_T3_NAME` to avoid any quoting issues.
 */
export function buildHiddenT3LaunchScript(): string {
  return [
    'Add-Type -Name W -Namespace WB -MemberDefinition @\'',
    '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);',
    '[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);',
    '\'@',
    '$exe = $env:WB_T3_EXE',
    '$name = $env:WB_T3_NAME',
    '$exitWait = (Get-Date).AddSeconds(4)',
    'while ((Get-Date) -lt $exitWait -and (Get-Process -Name $name -ErrorAction SilentlyContinue)) {',
    '  Start-Sleep -Milliseconds 150',
    '}',
    'Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -WindowStyle Minimized | Out-Null',
    '$deadline = (Get-Date).AddSeconds(35)',
    '$hiddenOnce = $false',
    'while ((Get-Date) -lt $deadline) {',
    '  $procs = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }',
    '  foreach ($p in $procs) {',
    '    $h = $p.MainWindowHandle',
    '    if ([WB.W]::IsWindowVisible($h)) {',
    '      [void][WB.W]::ShowWindow($h, 0)',
    '      $hiddenOnce = $true',
    '    }',
    '  }',
    '  if ($hiddenOnce) {',
    '    Start-Sleep -Milliseconds 350',
    '    $again = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }',
    '    foreach ($p in $again) { if ([WB.W]::IsWindowVisible($p.MainWindowHandle)) { [void][WB.W]::ShowWindow($p.MainWindowHandle, 0) } }',
    '    break',
    '  }',
    '  Start-Sleep -Milliseconds 100',
    '}',
  ].join('\n');
}

export class T3Sync {
  private readonly launcher = locateLauncher();
  private readonly dbFile = path.join(t3Home(), 'userdata', 'statev2.sqlite');
  private readonly runtimeFile = path.join(t3Home(), 'userdata', 'server-runtime.json');
  private sqlite: { DatabaseSync: new (file: string, opts: { readOnly: boolean }) => SqliteDb } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private throttleTimer: NodeJS.Timeout | null = null;
  private lastTickAt = 0;
  private disposed = false;

  private projects: DbProject[] = [];
  private projectsSig = '';
  private projectId: string | null = null;
  private dbThreads: DbThread[] = [];
  private threadsSig = '';
  private statuses = new Map<string, string>();
  /** Selected thread per T3 project; null = new-thread draft. */
  private selected = new Map<string, string | null>();
  private history: ChatMessage[] = [];
  private historyThreadId: string | null = null;
  private lastShownUpdatedAt = '';
  private showInFlight = false;
  private pending: ChatMessage[] = [];
  private lastError = '';
  /** Last time we launched T3 Code desktop app (avoid double-launching while it boots ~20 s). */
  private launchedDesktopAt = 0;

  constructor(private readonly deps: T3SyncDeps) {
    try {
      this.sqlite = requireCjs('node:sqlite');
    } catch {
      this.sqlite = null;
    }
  }

  isAvailable(): boolean {
    return Boolean(this.launcher && this.sqlite && existsSync(this.dbFile));
  }

  /** Clears launch cooldown when we know T3 Code just exited (e.g. user closed its window). */
  resetDesktopLaunchCooldown(): void {
    this.launchedDesktopAt = 0;
  }

  private tasklistCache: { at: number; running: boolean } | null = null;

  /**
   * True when T3 Code desktop app (the GUI exe behind `t3.cmd`) is running or booting.
   * Checks the runtime PID file first (instant syscall, zero freeze) and caches any `tasklist`
   * fallback so synchronous process enumeration can never stall the Electron main thread.
   */
  isDesktopAppRunning(opts?: { ignoreRuntimePid?: boolean }): boolean {
    if (this.launchedDesktopAt && Date.now() - this.launchedDesktopAt < 35_000) return true;
    if (!opts?.ignoreRuntimePid) {
      try {
        const rt = JSON.parse(readFileSync(this.runtimeFile, 'utf8')) as {
          pid?: unknown;
          startedAt?: unknown;
        };
        if (typeof rt.pid === 'number' && isPidAlive(rt.pid)) {
          const startedMs = typeof rt.startedAt === 'string' ? Date.parse(rt.startedAt) : NaN;
          if (!Number.isFinite(startedMs) || Date.now() - startedMs < 40_000) return true;
        }
      } catch {
        /* missing or invalid runtime file */
      }
    }
    const exe = this.desktopExecutable();
    if (process.platform === 'win32' && exe) {
      const now = Date.now();
      if (this.tasklistCache && now - this.tasklistCache.at < 15_000) {
        return this.tasklistCache.running;
      }
      try {
        const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${path.basename(exe)}`, '/FO', 'CSV', '/NH'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 2500,
        });
        const running = out.toLowerCase().includes(path.basename(exe).toLowerCase());
        this.tasklistCache = { at: now, running };
        return running;
      } catch {
        this.tasklistCache = { at: now, running: false };
      }
    }
    return false;
  }

  /** Resolves the real T3 Code desktop GUI executable (never the headless `t3.exe` CLI). */
  private desktopExecutable(): string | null {
    const exe = this.launcher?.command;
    if (!exe || !existsSync(exe)) return null;
    if (/^t3\.exe$/i.test(path.basename(exe))) return null;
    return exe;
  }

  /**
   * Starts the real T3 Code desktop app completely hidden in the background:
   *  - owns `~/.t3` normally (no "This T3 home is unavailable" conflict when the user opens T3 Code);
   *  - maintains SSH tunnels to remote environments (e.g. Dev VPS) so chats connect automatically;
   *  - hides only the initial boot window once (no visible window or taskbar button), then stops
   *    touching it so clicking the T3 Code shortcut anytime brings it straight to the front.
   */
  launchDesktopApp(opts?: { force?: boolean }): boolean {
    const exe = this.desktopExecutable();
    if (process.platform !== 'win32' || !exe) return false;
    if (!opts?.force && this.isDesktopAppRunning()) return true;
    try {
      this.launchedDesktopAt = Date.now();
      const name = path.basename(exe, path.extname(exe));
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', buildHiddenT3LaunchScript()],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: buildChildEnv({ WB_T3_EXE: exe, WB_T3_NAME: name }),
        },
      );
      child.on('error', () => undefined);
      child.unref();
      this.deps.log(`t3 desktop started hidden in background: ${exe}`);
      return true;
    } catch (err) {
      this.launchedDesktopAt = 0;
      this.deps.log('t3 desktop launch failed:', (err as Error).message);
      return false;
    }
  }

  start(): void {
    if (!this.isAvailable() || this.timer) return;
    // No close-to-hide guard any more: the Workbench chat runs over its own tunnel (t3Direct), so
    // closing T3 Code with its [X] really closes it and never affects the Workbench.
    this.tick(true);
    this.timer = setInterval(() => this.wake(), FALLBACK_MS);
    try {
      const base = path.basename(this.dbFile);
      this.watcher = watch(path.dirname(this.dbFile), { persistent: false }, (_ev, file) => {
        if (!file || String(file).startsWith(base)) this.wake();
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      this.watcher = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.throttleTimer) clearTimeout(this.throttleTimer);
    this.watcher?.close();
    this.timer = null;
    this.throttleTimer = null;
    this.watcher = null;
  }

  /** Database changed (or safety tick): read it – at most once per THROTTLE_MS, trailing edge included. */
  private wake(): void {
    if (this.disposed || this.throttleTimer) return;
    const wait = Math.max(0, THROTTLE_MS - (Date.now() - this.lastTickAt));
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      this.lastTickAt = Date.now();
      this.tick(false);
      try {
        this.deps.onDbChange?.();
      } catch (err) {
        this.deps.log('t3 db listener failed:', (err as Error).message);
      }
    }, wait);
  }

  private historyWanted(): boolean {
    return this.deps.wantsHistory ? this.deps.wantsHistory() : true;
  }

  /** The native chat was shown (again): load the active thread's messages now. */
  historyRequested(): void {
    if (this.isAvailable()) void this.loadActiveThread(true);
  }

  // ------------------------------------------------------------ public API

  getState(): T3SyncState {
    const project = this.projects.find((p) => p.id === this.projectId) ?? null;
    const threads = this.threadSummaries();
    const activeThreadId = this.activeThreadId();
    const activeThread = threads.find((t) => t.threadId === activeThreadId) ?? null;
    return {
      available: this.isAvailable(),
      detail: !this.isAvailable()
        ? 'T3 Code nicht gefunden (t3-CLI oder Datenbank fehlt) – Chat läuft lokal.'
        : this.lastError
          ? `T3 Code: ${this.lastError}`
          : 'Projekte und Chats sind synchron.',
      projectId: this.projectId,
      projectTitle: project ? (project.scratch ? 'Kein Projekt' : project.title) : null,
      threads,
      activeThreadId,
      activeThread,
      busy: activeThread ? RUNNING.has(activeThread.status) : false,
    };
  }

  getHistory(): ChatMessage[] {
    return [...this.history, ...this.pending].map((m) => ({ ...m }));
  }

  /** T3 projects (+ tracked folders + "No project") as Workbench catalog entries. */
  getProjectEntries(): KnownProjectEntry[] {
    const out: KnownProjectEntry[] = [];
    const roots = new Set(this.projects.map((p) => norm(p.root)));
    const ordered = [...this.projects.filter((p) => p.scratch), ...this.projects.filter((p) => !p.scratch)];
    for (const p of ordered) {
      if (!isDirectory(p.root)) continue;
      out.push({
        id: `t3:${p.id}`,
        title: p.scratch ? 'Kein Projekt' : p.title,
        path: path.resolve(p.root),
        source: 't3-code',
        t3ProjectId: p.id,
        t3Pinned: Boolean(p.pinnedAt),
        t3Kind: p.scratch ? 'scratch' : 'project',
      });
      // Repos the T3 project tracks, right below it (skipped when they are a T3 project of their own).
      for (const f of p.tracked) {
        if (roots.has(norm(f.path)) || !isDirectory(f.path)) continue;
        out.push({
          id: `t3:${p.id}:${norm(f.path)}`,
          title: f.name || path.basename(f.path),
          path: path.resolve(f.path),
          source: 't3-code',
          t3ProjectId: p.id,
          t3Pinned: false,
          t3Kind: 'tracked',
          t3ParentTitle: p.title,
        });
      }
    }
    return out;
  }

  refreshProjects(): KnownProjectEntry[] {
    this.readProjects();
    return this.getProjectEntries();
  }

  // ------------------------------------------------- embedded T3 window API

  /** T3 project that owns the folder currently open in the Workbench. */
  currentProjectId(): string | null {
    return this.projectId;
  }

  /** Most recently updated top-level thread of the current T3 project. */
  latestThreadId(): string | null {
    return this.dbThreads[0]?.threadId ?? null;
  }

  /** Where a T3 thread lives: its project + the folder the Workbench should show for it. */
  threadLocation(threadId: string): { projectId: string; folder: string } | null {
    if (!this.isAvailable() || !threadId) return null;
    const row = this.withDb((db) =>
      db
        .prepare(
          `SELECT t.project_id AS projectId, t.payload_json AS payload, p.workspace_root AS root
             FROM orchestration_v2_projection_threads t
             JOIN projection_projects p ON p.project_id = t.project_id
            WHERE t.thread_id = ? AND t.deleted_at IS NULL
            LIMIT 1`,
        )
        .all(threadId),
    )[0];
    if (!row) return null;
    let worktree = '';
    try {
      const p = JSON.parse(String(row['payload'] ?? '{}')) as { worktreePath?: string | null };
      worktree = typeof p.worktreePath === 'string' ? p.worktreePath : '';
    } catch {
      /* ignore */
    }
    const root = String(row['root'] ?? '');
    return { projectId: String(row['projectId']), folder: worktree && isDirectory(worktree) ? worktree : root };
  }

  /**
   * The embedded T3 window shows this thread: make it the Workbench's active thread
   * (annotations / "send selection" then land in exactly that thread).
   */
  focusThread(threadId: string | null): void {
    if (!this.projectId) return;
    if (threadId !== null && !this.dbThreads.some((t) => t.threadId === threadId)) {
      this.readThreads(true);
      if (!this.dbThreads.some((t) => t.threadId === threadId)) return; // e.g. a subagent child thread
    }
    if (this.selected.get(this.projectId) === threadId && this.selected.has(this.projectId)) return;
    void this.selectThread(threadId).catch(() => undefined);
  }

  /** Mints a short-lived pairing token for the running T3 server (`t3 pair`). */
  async mintPairingToken(label: string): Promise<string> {
    const out = await this.cli(['pair', '--ttl', '2m', '--label', label], undefined, 30_000);
    const m = out.match(/Token:\s*([A-Za-z0-9_-]{6,})/) ?? out.match(/#token=([A-Za-z0-9_-]{6,})/);
    if (!m) throw new Error('t3 pair lieferte keinen Token');
    return m[1]!;
  }

  /** Called after the Workbench opened another folder. */
  projectChanged(): void {
    if (!this.isAvailable()) return;
    this.readProjects();
    this.resolveProject();
    this.readThreads(true);
    this.readStatuses();
    this.pending = [];
    if (this.historyWanted()) void this.loadActiveThread(true);
    this.emitState();
  }

  /** Makes sure T3 Code has a project for this folder (exact root or tracked folder); adds it otherwise. */
  async ensureProject(folder: string, title?: string): Promise<void> {
    if (!this.isAvailable()) return;
    if (this.deps.shouldEnsureProject && !this.deps.shouldEnsureProject(folder)) return;
    this.readProjects();
    const key = norm(folder);
    const known = this.projects.some((p) => norm(p.root) === key || p.tracked.some((f) => norm(f.path) === key));
    if (known) return;
    const args = ['project', 'add', path.resolve(folder)];
    if (title?.trim()) args.push('--title', title.trim());
    await this.cli(args);
    this.deps.log(`t3 project added: ${folder}`);
    this.readProjects(true);
    this.resolveProject();
    this.readThreads(true);
    this.emitState();
  }

  async selectThread(threadId: string | null): Promise<ChatMessage[]> {
    if (!this.projectId) return [];
    if (threadId !== null && !this.dbThreads.some((t) => t.threadId === threadId)) throw new Error('Thread gehört nicht zu diesem T3-Projekt');
    this.selected.set(this.projectId, threadId);
    this.pending = [];
    if (threadId === null) {
      this.history = [];
      this.historyThreadId = null;
      this.lastShownUpdatedAt = '';
      this.deps.onHistory(null, []);
    } else if (this.historyWanted()) {
      await this.loadActiveThread(true);
    }
    this.emitState();
    return this.getHistory();
  }

  async send(input: T3SendInput): Promise<ChatMessage> {
    if (!this.isAvailable()) throw new Error('T3 Code ist nicht verfügbar');
    const folder = this.deps.getProjectPath();
    const forcedThread = input.threadId && this.threadLocation(input.threadId) ? input.threadId : null;
    if (!this.projectId && !forcedThread) {
      await this.ensureProject(folder);
      this.resolveProject();
    }
    const projectId = this.projectId;
    if (!projectId && !forcedThread) throw new Error('Kein Chat-Projekt für diesen Ordner gefunden');

    const now = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: `pending:${Date.now().toString(36)}`,
      role: 'user',
      content: input.displayText,
      createdAt: now,
      ...(input.annotationIds?.length ? { attachedAnnotationIds: input.annotationIds } : {}),
    };
    this.pending = [userMsg, { id: 'pending:working', role: 'assistant', content: '', createdAt: now }];
    this.deps.onHistory(this.activeThreadId(), this.getHistory());

    try {
      const threadId = forcedThread ?? this.activeThreadId();
      if (threadId) {
        await this.cli(['thread', 'send', threadId, '-', '--json'], input.prompt);
      } else {
        const title = (input.displayText.split(/\r?\n/).find((l) => l.trim()) ?? 'Workbench').trim().slice(0, 80);
        const { base, options } = modelSelectionArgs(input.model, input.reasoning);
        const startArgs = (extra: string[]) => ['thread', 'start', projectId!, '-', '--json', '--title', title, ...extra];
        let launched: { threadId?: string } | null = null;
        // Fall back step by step if this T3 version rejects a model option or the model.
        for (const extra of [[...base, ...options], base, []]) {
          try {
            launched = parseJson<{ threadId?: string }>(await this.cli(startArgs(extra), input.prompt));
            break;
          } catch (err) {
            if (extra.length === 0) throw err;
            this.deps.log('t3 thread start retry:', (err as Error).message);
          }
        }
        if (launched?.threadId) {
          this.selected.set(projectId!, launched.threadId);
          this.historyThreadId = launched.threadId;
        }
      }
      this.lastError = '';
    } catch (err) {
      this.pending = [];
      this.lastError = (err as Error).message;
      this.deps.onHistory(this.activeThreadId(), this.getHistory());
      this.emitState();
      throw err;
    }
    this.readThreads(true);
    this.readStatuses();
    if (this.historyWanted()) void this.loadActiveThread(true);
    this.emitState();
    return userMsg;
  }

  // ------------------------------------------------------------ internals

  private tick(initial: boolean): void {
    if (this.disposed) return;
    try {
      const projectsChanged = this.readProjects();
      if (initial || projectsChanged) this.resolveProject();
      const threadsChanged = this.readThreads(initial || projectsChanged);
      const statusChanged = this.readStatuses();
      const active = this.dbThreads.find((t) => t.threadId === this.activeThreadId());
      const running = active ? RUNNING.has(this.statuses.get(active.threadId) ?? '') : false;
      if (
        active &&
        this.historyWanted() &&
        (running || active.updatedAt !== this.lastShownUpdatedAt || this.historyThreadId !== active.threadId)
      ) {
        void this.loadActiveThread(false);
      }
      if (initial || projectsChanged || threadsChanged || statusChanged) this.emitState();
    } catch (err) {
      this.lastError = (err as Error).message;
    }
  }

  /** Agent runs in progress in the local T3 Code (stale "running" rows older than 6 h are ignored). */
  runningRuns(): number {
    if (!this.isAvailable()) return 0;
    try {
      return this.withDb((db) => {
        const rows = db
          .prepare(`SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs WHERE status = 'running' AND requested_at > ?`)
          .all(new Date(Date.now() - 6 * 3600_000).toISOString());
        return Number(rows[0]?.['n'] ?? 0);
      });
    } catch {
      return 0;
    }
  }

  private withDb<T>(fn: (db: SqliteDb) => T): T {
    if (!this.sqlite) throw new Error('node:sqlite nicht verfügbar');
    const db = new this.sqlite.DatabaseSync(this.dbFile, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** Returns true when the project list changed. */
  private readProjects(forceEmit = false): boolean {
    const rows = this.withDb((db) =>
      db
        .prepare(
          `SELECT p.project_id AS id, p.title, p.workspace_root AS root, p.pinned_at AS pinnedAt,
                  p.tracked_folders_json AS tracked, p.project_icon_json AS icon, p.updated_at AS updatedAt,
                  (SELECT MAX(t.updated_at) FROM orchestration_v2_projection_threads t
                    WHERE t.project_id = p.project_id AND t.deleted_at IS NULL) AS lastThread
             FROM projection_projects p
            WHERE p.deleted_at IS NULL AND p.archived_at IS NULL`,
        )
        .all(),
    );
    const scratchRoot = norm(path.join(t3Home(), 'scratch'));
    const projects: DbProject[] = rows.map((r) => {
      let tracked: { path: string; name: string }[] = [];
      try {
        const raw = JSON.parse(String(r['tracked'] ?? '[]')) as unknown;
        if (Array.isArray(raw)) {
          tracked = raw
            .filter((f): f is { path: string; name?: string } => Boolean(f && typeof f.path === 'string'))
            .map((f) => ({ path: f.path, name: typeof f.name === 'string' ? f.name : path.basename(f.path) }));
        }
      } catch {
        /* keep [] */
      }
      const root = String(r['root'] ?? '');
      const icon = String(r['icon'] ?? '');
      const updated = String(r['updatedAt'] ?? '');
      const lastThread = r['lastThread'] ? String(r['lastThread']) : '';
      return {
        id: String(r['id']),
        title: String(r['title'] ?? ''),
        root,
        pinnedAt: r['pinnedAt'] ? String(r['pinnedAt']) : null,
        tracked,
        scratch: norm(root) === scratchRoot || icon.includes('message-square-dashed'),
        activity: lastThread > updated ? lastThread : updated,
      };
    });
    // T3 sidebar default: pinned first, then most recently active ("updated_at").
    projects.sort((a, b) => {
      if (Boolean(a.pinnedAt) !== Boolean(b.pinnedAt)) return a.pinnedAt ? -1 : 1;
      if (a.pinnedAt && b.pinnedAt) return a.pinnedAt.localeCompare(b.pinnedAt);
      return b.activity.localeCompare(a.activity);
    });
    const sig = projects.map((p) => `${p.id}|${p.title}|${p.root}|${p.pinnedAt}|${p.tracked.map((f) => f.path).join(',')}`).join('\n');
    const changed = sig !== this.projectsSig;
    this.projects = projects;
    if (changed || forceEmit) {
      this.projectsSig = sig;
      this.deps.onProjects(this.getProjectEntries());
    }
    return changed;
  }

  /** Same rule as `t3 --project <path>`: exact root, then tracked folder, then the closest enclosing root. */
  private resolveProject(): void {
    const folder = this.deps.getProjectPath();
    let next: DbProject | null = null;
    if (folder) {
      const key = norm(folder);
      next =
        this.projects.find((p) => norm(p.root) === key) ??
        this.projects.find((p) => p.tracked.some((f) => norm(f.path) === key)) ??
        this.projects
          .filter((p) => !p.scratch && isInside(folder, p.root))
          .sort((a, b) => norm(b.root).length - norm(a.root).length)[0] ??
        null;
    }
    const nextId = next?.id ?? null;
    if (nextId !== this.projectId) {
      this.projectId = nextId;
      this.threadsSig = '';
      this.history = [];
      this.historyThreadId = null;
      this.lastShownUpdatedAt = '';
      this.pending = [];
    }
  }

  /** Returns true when the thread list of the active project changed. */
  private readThreads(force: boolean): boolean {
    if (!this.projectId) {
      const changed = this.dbThreads.length > 0;
      this.dbThreads = [];
      this.threadsSig = '';
      return changed;
    }
    const rows = this.withDb((db) =>
      db
        .prepare(
          `SELECT thread_id AS threadId, title, provider_instance_id AS provider, payload_json AS payload,
                  created_at AS createdAt, updated_at AS updatedAt
             FROM orchestration_v2_projection_threads
            WHERE project_id = ? AND deleted_at IS NULL AND archived_at IS NULL
            ORDER BY updated_at DESC
            LIMIT 80`,
        )
        .all(this.projectId),
    );
    const threads: DbThread[] = [];
    for (const r of rows) {
      let model = '';
      let parent: unknown = null;
      try {
        const p = JSON.parse(String(r['payload'] ?? '{}')) as {
          modelSelection?: { model?: string };
          lineage?: { parentThreadId?: string | null };
        };
        model = p.modelSelection?.model ?? '';
        parent = p.lineage?.parentThreadId ?? null;
      } catch {
        /* ignore */
      }
      if (parent) continue; // subagent/delegate children: T3 nests them, the chat list shows top-level threads
      threads.push({
        threadId: String(r['threadId']),
        title: String(r['title'] ?? ''),
        providerInstanceId: String(r['provider'] ?? ''),
        model,
        createdAt: String(r['createdAt'] ?? ''),
        updatedAt: String(r['updatedAt'] ?? ''),
      });
    }
    const sig = threads.map((t) => `${t.threadId}|${t.title}|${t.updatedAt}`).join('\n');
    const changed = force || sig !== this.threadsSig;
    this.dbThreads = threads;
    this.threadsSig = sig;
    return changed;
  }

  private activeThreadId(): string | null {
    if (!this.projectId) return null;
    if (this.selected.has(this.projectId)) {
      const id = this.selected.get(this.projectId) ?? null;
      if (id === null || this.dbThreads.some((t) => t.threadId === id)) return id;
      if (this.historyThreadId === id) return id; // just launched, DB row not visible yet
    }
    return this.dbThreads[0]?.threadId ?? null;
  }

  private threadSummaries(): T3ThreadSummary[] {
    return this.dbThreads.map((t) => ({
      threadId: t.threadId,
      title: t.title || 'Neuer Thread',
      status: this.statuses.get(t.threadId) ?? 'unknown',
      providerInstanceId: t.providerInstanceId,
      model: t.model,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    }));
  }

  /** Status of each listed thread = status of its latest run (indexed lookup, no CLI). Returns true on change. */
  private readStatuses(): boolean {
    if (!this.dbThreads.length) return false;
    const ids = this.dbThreads.map((t) => t.threadId);
    const rows = this.withDb((db) =>
      db
        .prepare(
          `SELECT r.thread_id AS threadId, r.status AS status
             FROM orchestration_v2_projection_runs r
            WHERE r.thread_id IN (${ids.map(() => '?').join(',')})
              AND r.ordinal = (SELECT MAX(r2.ordinal) FROM orchestration_v2_projection_runs r2 WHERE r2.thread_id = r.thread_id)`,
        )
        .all(...ids),
    );
    const next = new Map<string, string>();
    for (const r of rows) next.set(String(r['threadId']), String(r['status'] ?? 'unknown'));
    let changed = false;
    for (const id of ids) {
      const st = next.get(id) ?? 'idle';
      if (this.statuses.get(id) !== st) changed = true;
      this.statuses.set(id, st);
    }
    return changed;
  }

  private async loadActiveThread(force: boolean): Promise<void> {
    const threadId = this.activeThreadId();
    if (!threadId) {
      if (this.history.length || this.historyThreadId) {
        this.history = [];
        this.historyThreadId = null;
        this.deps.onHistory(null, this.getHistory());
      }
      return;
    }
    if (this.showInFlight && !force) return;
    this.showInFlight = true;
    const dbRow = this.dbThreads.find((t) => t.threadId === threadId);
    try {
      const show = parseJson<CliShow>(await this.cli(['thread', 'show', threadId, '--messages', String(SHOW_MESSAGES), '--json']));
      if (threadId !== this.activeThreadId()) return;
      const status = show.thread?.status ?? 'unknown';
      const statusChanged = this.statuses.get(threadId) !== status;
      this.statuses.set(threadId, status);
      const stamp = show.thread?.updatedAt ?? dbRow?.updatedAt ?? new Date().toISOString();
      const counts = new Map<string, number>();
      const messages: ChatMessage[] = (show.messages ?? []).map((m) => {
        const role: ChatMessage['role'] = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
        const key = `${m.runId ?? 'run'}:${role}`;
        const n = counts.get(key) ?? 0;
        counts.set(key, n + 1);
        return {
          id: `t3:${threadId}:${key}:${n}`,
          role,
          content: role === 'user' ? displayUserText(m.text ?? '') : (m.text ?? ''),
          ...(role === 'assistant' && show.thread?.model ? { model: show.thread.model } : {}),
          createdAt: stamp,
        };
      });
      const err = show.error;
      const errText = typeof err === 'string' ? err : err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : '';
      if (errText && !RUNNING.has(status)) {
        messages.push({ id: `t3:${threadId}:error`, role: 'system', content: `⚠️ ${errText}`, createdAt: stamp });
      }
      if (RUNNING.has(status)) {
        messages.push({ id: `t3:${threadId}:working`, role: 'assistant', content: '', createdAt: stamp });
      }
      this.history = messages;
      this.historyThreadId = threadId;
      this.lastShownUpdatedAt = dbRow?.updatedAt ?? '';
      // The launched/sent prompt is now part of T3's history.
      if (this.pending.length && messages.some((m) => m.role === 'user')) this.pending = [];
      this.deps.onHistory(threadId, this.getHistory());
      if (statusChanged) this.emitState();
      this.lastError = '';
    } catch (err) {
      this.lastError = (err as Error).message;
    } finally {
      this.showInFlight = false;
    }
  }

  private emitState(): void {
    this.deps.onState(this.getState());
  }

  /** Runs the installed app's `t3` CLI without a shell (arguments are never shell-parsed). */
  private cli(args: string[], stdin?: string, timeoutMs = 45_000): Promise<string> {
    const launcher = this.launcher;
    if (!launcher) return Promise.reject(new Error('t3 CLI nicht gefunden'));
    return new Promise((resolve, reject) => {
      const child = spawn(launcher.command, [...launcher.prefixArgs, ...args], {
        env: { ...buildChildEnv(), ...launcher.env },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let errOut = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`t3 ${args.slice(0, 2).join(' ')}: keine Antwort`));
      }, timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        out += d;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => {
        errOut = (errOut + d).slice(-4000);
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else {
          const msg = (errOut || out)
            .split(/\r?\n/)
            .filter((l) => l.trim() && !/ExperimentalWarning|--trace-warnings/.test(l))
            .slice(-3)
            .join(' ')
            .trim();
          reject(new Error(msg || `t3 ${args.slice(0, 2).join(' ')} beendet mit Code ${code}`));
        }
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin ?? '');
    });
  }
}
