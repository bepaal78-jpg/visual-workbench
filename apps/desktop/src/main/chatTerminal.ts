/**
 * Terminal chat tools: Claude Code, Codex, Antigravity, … run as CLI in a pseudo terminal and are
 * shown with xterm.js in the chat panel. Local projects run in the project folder, server projects
 * run on the server over `ssh -tt` (in the server's project folder).
 * Sessions stay alive in the background, one per tool and project.
 */
import { spawn as spawnChild } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  allChatToolCommands,
  chatToolAvailability,
  chatToolById,
  tr,
  type ChatTermEvent,
  type ChatTermInfo,
  type ChatToolDetection,
  type RemoteProjectInfo,
} from '@visual-workbench/core';
import { shQuote, sshBaseArgs, sshExecutable } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';

/** The parts of node-pty this module uses. */
export interface PtyLike {
  onData(cb: (data: string) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
export type PtySpawn = (file: string, args: string[] | string, opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }) => PtyLike;

export interface SpawnSpec {
  file: string;
  /** A string is passed to Windows as the raw command line (no argv re-quoting). */
  args: string[] | string;
  cwd: string;
}

export interface ChatProject {
  /** Local folder (for server projects: the mirror on this device). */
  localPath: string;
  remote: RemoteProjectInfo | null;
}

const MAX_BUFFER = 400_000;
const MAX_SESSIONS = 8;

/** Start command of the tool inside a POSIX login shell. */
function posixToolCommand(toolId: string, exe: string | null, custom: string): string | null {
  if (toolId === 'shell') return null;
  if (toolId === 'custom') return custom.trim() || null;
  return exe ? `exec ${exe}` : null;
}

/** Remote command line for `ssh -tt`: cd into the project, then the tool in a login shell. */
export function remoteCommandLine(cwd: string, toolCommand: string | null): string {
  const enter = `cd ${shQuote(cwd)} 2>/dev/null || cd ~`;
  const sh = '"${SHELL:-/bin/sh}"';
  return toolCommand ? `${enter}; exec ${sh} -lc ${shQuote(toolCommand)}` : `${enter}; exec ${sh} -l`;
}

/** Finds an executable on PATH (plus the usual user install folders). Windows: honours PATHEXT. */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const home = os.homedir();
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = (env['PATH'] ?? env['Path'] ?? '').split(sep).filter(Boolean);
  if (platform === 'win32') {
    const appData = env['APPDATA'];
    const local = env['LOCALAPPDATA'];
    if (appData) dirs.push(path.join(appData, 'npm'));
    if (local) dirs.push(path.join(local, 'Programs'), path.join(local, 'Microsoft', 'WinGet', 'Links'));
    dirs.push(path.join(home, '.local', 'bin'), path.join(home, 'AppData', 'Roaming', 'npm'));
  } else {
    dirs.push(path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.opencode', 'bin'), '/usr/local/bin', '/opt/homebrew/bin');
  }
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ...(env['PATHEXT'] ?? '').split(';').map((e) => e.toLowerCase()).filter(Boolean)] : [''];
  for (const dir of [...new Set(dirs)]) {
    for (const ext of [...new Set(exts)]) {
      const p = path.join(dir, name + ext);
      try {
        if (existsSync(p) && statSync(p).isFile()) return p;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/** How to start a tool for a local project. */
export function localSpawnSpec(
  toolId: string,
  cwd: string,
  custom: string,
  find: (name: string) => string | null = (n) => findExecutable(n),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SpawnSpec | null {
  const def = chatToolById(toolId);
  if (!def || def.kind !== 'terminal') return null;
  let exe: string | null = null;
  for (const c of def.commands) {
    exe = find(c);
    if (exe) break;
  }
  if (def.commands.length && !exe) return null;
  if (platform === 'win32') {
    const comspec = env['ComSpec'] || 'cmd.exe';
    if (toolId === 'shell') return { file: 'powershell.exe', args: ['-NoLogo'], cwd };
    // Raw command line: argv quoting would turn the user's "quotes" into \" which cmd.exe does not understand.
    if (toolId === 'custom') return custom.trim() ? { file: comspec, args: `/d /s /c "${custom.trim().replace(/[\r\n]+/g, ' ')}"`, cwd } : null;
    if (/\.exe$/i.test(exe!)) return { file: exe!, args: [], cwd };
    if (/\.ps1$/i.test(exe!)) return { file: 'powershell.exe', args: ['-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', exe!], cwd };
    // Raw command line (see above): /s strips the outer quotes, the inner ones keep paths with spaces intact.
    return { file: comspec, args: `/d /s /c ""${exe}""`, cwd };
  }
  const shell = env['SHELL'] || '/bin/sh';
  const cmd = posixToolCommand(toolId, exe ? shQuote(exe) : null, custom);
  if (toolId === 'custom' && !cmd) return null;
  return { file: shell, args: cmd ? ['-lc', cmd] : ['-l'], cwd };
}

/** How to start a tool for a server project (ssh -tt into the project folder). */
export function remoteSpawnSpec(toolId: string, env: Pick<SshEnvironment, 'host' | 'user' | 'port' | 'hostKeyAlias' | 'identityFile'>, remotePath: string, custom: string, exe: string | null, localCwd: string): SpawnSpec | null {
  const def = chatToolById(toolId);
  if (!def || def.kind !== 'terminal') return null;
  const cmd = posixToolCommand(toolId, exe, custom);
  if (toolId === 'custom' && !cmd) return null;
  if (def.commands.length && !exe) return null;
  return { file: sshExecutable(), args: ['-tt', ...sshBaseArgs(env), remoteCommandLine(remotePath, cmd)], cwd: localCwd };
}

/** Shell snippet printing every name from `names` that is installed (one per line). */
export function remoteDetectScript(names: string[]): string {
  const list = names.map(shQuote).join(' ');
  const inner = `for c in ${list}; do command -v "$c" >/dev/null 2>&1 && echo "$c"; done; exit 0`;
  return `exec "\${SHELL:-/bin/sh}" -lc ${shQuote(inner)}`;
}

/** Wraps text as one bracketed paste (agents then treat newlines as text, not as Enter). */
export function bracketedPaste(text: string): string {
  return `\x1b[200~${text.replace(/\x1b\[20[01]~/g, '').replace(/\r?\n/g, '\r')}\x1b[201~`;
}

interface Session {
  id: string;
  toolId: string;
  projectKey: string;
  where: string;
  /** 'custom' tool: the command it was started with. */
  custom: string;
  /** The program switched on bracketed paste (ESC[?2004h). */
  bracketed: boolean;
  /** Last bytes of the previous chunk (mode switches split across chunks). */
  tail: string;
  pty: PtyLike | null;
  alive: boolean;
  exitCode: number | null;
  buffer: string;
  pending: string;
  flushTimer: NodeJS.Timeout | null;
  usedAt: number;
}

export interface ChatTerminalDeps {
  emit(ev: ChatTermEvent): void;
  log(...args: unknown[]): void;
  findSshEnvironment(environmentId: string): Promise<SshEnvironment | null>;
  /** Injected for tests; default loads @lydell/node-pty. */
  ptySpawn?: PtySpawn;
  /** Injected for tests. */
  runRemote?(env: SshEnvironment, command: string, timeoutMs: number): Promise<string>;
}

function loadPty(): PtySpawn | null {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('@lydell/node-pty') as { spawn: PtySpawn };
    return mod.spawn;
  } catch {
    return null;
  }
}

function runSsh(env: SshEnvironment, command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnChild(sshExecutable(), [...sshBaseArgs(env), command], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(tr('Server antwortet nicht.')));
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim() || `ssh exit ${code}`));
    });
  });
}

/** Writes a file on the server (stdin → cat). */
export function uploadRemoteFile(env: SshEnvironment, remotePath: string, data: Buffer, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const dir = path.posix.dirname(remotePath);
    const child = spawnChild(sshExecutable(), [...sshBaseArgs(env), `mkdir -p ${shQuote(dir)} && cat > ${shQuote(remotePath)}`], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(tr('Server antwortet nicht.')));
    }, timeoutMs);
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `ssh exit ${code}`));
    });
    child.stdin.end(data);
  });
}

export function projectKeyOf(project: ChatProject): string {
  return project.remote ? `${project.remote.environmentId}:${project.remote.remotePath}` : project.localPath;
}

export class ChatTerminals {
  private sessions = new Map<string, Session>();
  private activeId: string | null = null;
  private detectCache = new Map<string, { at: number; value: ChatToolDetection }>();
  private ptySpawn: PtySpawn | null | undefined;
  private seq = 0;

  constructor(private readonly deps: ChatTerminalDeps) {
    this.ptySpawn = deps.ptySpawn;
  }

  private spawnFn(): PtySpawn | null {
    if (this.ptySpawn === undefined) this.ptySpawn = loadPty();
    return this.ptySpawn;
  }

  /** Which tools are installed where the project's agents run. */
  async detect(project: ChatProject, refresh = false): Promise<ChatToolDetection> {
    const key = project.remote ? `remote:${project.remote.environmentId}` : 'local';
    const hit = this.detectCache.get(key);
    if (!refresh && hit && Date.now() - hit.at < 60_000) return hit.value;
    let value: ChatToolDetection;
    if (project.remote) {
      const env = await this.deps.findSshEnvironment(project.remote.environmentId);
      let found: string[] = [];
      if (env) {
        try {
          const run = this.deps.runRemote ?? runSsh;
          const out = await run(env, remoteDetectScript(allChatToolCommands()), 20_000);
          found = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        } catch (err) {
          this.deps.log('chat tools: remote detection failed:', (err as Error).message);
        }
      }
      value = { available: chatToolAvailability(found), where: project.remote.label };
    } else {
      value = { available: chatToolAvailability(allChatToolCommands().filter((c) => findExecutable(c))), where: 'device' };
    }
    this.detectCache.set(key, { at: Date.now(), value });
    return value;
  }

  private info(s: Session, detail = ''): ChatTermInfo {
    // Output still waiting in `pending` arrives as an event right after; leave it out here so it is not shown twice.
    const buffer = s.pending ? s.buffer.slice(0, Math.max(0, s.buffer.length - s.pending.length)) : s.buffer;
    return { ok: true, id: s.id, toolId: s.toolId, where: s.where, alive: s.alive, exitCode: s.exitCode, buffer, detail };
  }

  private fail(toolId: string, detail: string): ChatTermInfo {
    return { ok: false, id: '', toolId, where: '', alive: false, exitCode: null, buffer: '', detail };
  }

  /** Opens (or re-attaches to) the tool's session for the project. */
  async open(input: { toolId: string; project: ChatProject; customCommand: string; cols: number; rows: number; restart?: boolean }): Promise<ChatTermInfo> {
    const def = chatToolById(input.toolId);
    if (!def || def.kind !== 'terminal') return this.fail(input.toolId, tr('Unbekanntes Chat-Werkzeug.'));
    if (!input.project.localPath && !input.project.remote) return this.fail(input.toolId, tr('Zuerst ein Projekt öffnen.'));
    const projectKey = projectKeyOf(input.project);
    const custom = input.customCommand ?? '';
    // Each custom command keeps its own session, so switching A → B → A re-attaches to A.
    const existing = [...this.sessions.values()].find(
      (s) => s.toolId === def.id && s.projectKey === projectKey && (def.id !== 'custom' || s.custom === custom.trim()),
    );
    // An exited session stays visible (with its exit code) until the user restarts it.
    if (existing && !input.restart) {
      existing.usedAt = Date.now();
      this.activeId = existing.id;
      this.resize(existing.id, input.cols, input.rows);
      return this.info(existing);
    }
    if (existing) this.dispose(existing.id);
    const spawn = this.spawnFn();
    if (!spawn) return this.fail(def.id, tr('Das eingebaute Terminal fehlt in dieser Version.'));

    let spec: SpawnSpec | null;
    let where: string;
    if (input.project.remote) {
      const remote = input.project.remote;
      const env = await this.deps.findSshEnvironment(remote.environmentId);
      if (!env) return this.fail(def.id, tr('Server {0} ist nicht eingerichtet.', remote.label));
      const det = def.commands.length ? await this.detect(input.project) : null;
      const exe = det ? det.available[def.id] ?? null : null;
      if (def.commands.length && !exe) return this.fail(def.id, tr('{0} ist auf {1} nicht installiert.', def.name, remote.label));
      const cwd = existsSync(remote.localPath) ? remote.localPath : os.homedir();
      spec = remoteSpawnSpec(def.id, env, remote.remotePath, custom, exe, cwd);
      where = `${remote.label} · ${remote.remotePath}`;
    } else {
      if (!existsSync(input.project.localPath)) return this.fail(def.id, tr('Ordner existiert nicht: {0}', input.project.localPath));
      const cwd = input.project.localPath;
      spec = localSpawnSpec(def.id, cwd, custom);
      where = cwd;
      if (!spec && def.commands.length) return this.fail(def.id, tr('{0} ist auf diesem Gerät nicht installiert.', def.name));
    }
    if (!spec) return this.fail(def.id, tr('Kein Befehl eingetragen.'));

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string' && !k.startsWith('ELECTRON_')) env[k] = v;
    env['TERM'] = 'xterm-256color';
    env['COLORTERM'] = 'truecolor';
    env['TERM_PROGRAM'] = 'VisualWorkbench';

    const id = `term-${Date.now().toString(36)}-${(++this.seq).toString(36)}`;
    const s: Session = { id, toolId: def.id, projectKey, where, custom: custom.trim(), bracketed: false, tail: '', pty: null, alive: true, exitCode: null, buffer: '', pending: '', flushTimer: null, usedAt: Date.now() };
    try {
      s.pty = spawn(spec.file, spec.args, { name: 'xterm-256color', cols: clampCols(input.cols), rows: clampRows(input.rows), cwd: spec.cwd, env });
    } catch (err) {
      this.deps.log('chat term spawn failed:', spec.file, (err as Error).message);
      return this.fail(def.id, tr('{0} konnte nicht gestartet werden: {1}', def.name, (err as Error).message));
    }
    this.deps.log(`chat term ${id}: ${def.id} in ${where}`);
    s.pty.onData((data) => this.onData(s, data));
    const pty = s.pty;
    pty.onExit(({ exitCode }) => {
      this.flush(s);
      s.alive = false;
      s.exitCode = exitCode;
      s.pty = null;
      // Windows: release the ConPTY handle, otherwise a headless conhost.exe stays behind per session.
      try {
        pty.kill();
      } catch {
        /* already gone */
      }
      this.deps.emit({ type: 'exit', id: s.id, exitCode });
    });
    this.sessions.set(id, s);
    this.activeId = id;
    this.evict();
    return this.info(s);
  }

  private onData(s: Session, data: string): void {
    const scan = s.tail + data;
    const on = scan.lastIndexOf('\x1b[?2004h');
    const off = scan.lastIndexOf('\x1b[?2004l');
    if (on !== off) s.bracketed = on > off;
    s.tail = scan.slice(-7);
    s.buffer += data;
    if (s.buffer.length > MAX_BUFFER) s.buffer = s.buffer.slice(s.buffer.length - MAX_BUFFER);
    s.pending += data;
    if (!s.flushTimer) s.flushTimer = setTimeout(() => this.flush(s), 8);
  }

  private flush(s: Session): void {
    if (s.flushTimer) clearTimeout(s.flushTimer);
    s.flushTimer = null;
    if (!s.pending) return;
    const data = s.pending;
    s.pending = '';
    this.deps.emit({ type: 'data', id: s.id, data });
  }

  /** Keeps at most MAX_SESSIONS: the least recently used (not the active one) is closed. */
  private evict(): void {
    while (this.sessions.size > MAX_SESSIONS) {
      const victim = [...this.sessions.values()].filter((s) => s.id !== this.activeId).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!victim) break;
      this.dispose(victim.id);
    }
  }

  write(id: string, data: string): void {
    const s = this.sessions.get(id);
    if (s?.pty && typeof data === 'string') s.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s?.pty) return;
    try {
      s.pty.resize(clampCols(cols), clampRows(rows));
    } catch {
      /* exited meanwhile */
    }
  }

  focus(id: string | null): void {
    if (id === null) {
      this.activeId = null;
      return;
    }
    const s = this.sessions.get(id);
    if (!s) return;
    s.usedAt = Date.now();
    this.activeId = id;
  }

  /** The session the user sees right now (for "send to chat"). */
  active(toolId: string, project: ChatProject): { id: string; alive: boolean } | null {
    const key = projectKeyOf(project);
    const cur = this.activeId ? this.sessions.get(this.activeId) : undefined;
    const s = cur && cur.toolId === toolId && cur.projectKey === key ? cur : [...this.sessions.values()].filter((x) => x.toolId === toolId && x.projectKey === key).sort((a, b) => b.usedAt - a.usedAt)[0];
    return s ? { id: s.id, alive: s.alive } : null;
  }

  /** Puts text into the tool's input (bracketed paste) and optionally presses Enter. */
  async paste(id: string, text: string, submit: boolean): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s?.pty || !s.alive) return false;
    // Without bracketed paste every newline would be Enter: send it as one line then.
    s.pty.write(s.bracketed ? bracketedPaste(text) : text.replace(/\x1b/g, '').replace(/\s*\r?\n\s*/g, ' ').trim());
    // A plain shell would run the prompt as a command (PowerShell: ParserError): paste only, the user decides.
    if (submit && s.toolId !== 'shell') {
      // Agents debounce pasted text; Enter right away would be swallowed into the paste.
      await new Promise((r) => setTimeout(r, 250));
      s.pty?.write('\r');
    }
    return true;
  }

  dispose(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.flushTimer) clearTimeout(s.flushTimer);
    try {
      s.pty?.kill();
    } catch {
      /* already gone */
    }
    if (this.activeId === id) this.activeId = null;
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) this.dispose(id);
  }
}

function clampCols(n: number): number {
  return Number.isFinite(n) ? Math.min(500, Math.max(20, Math.round(n))) : 100;
}
function clampRows(n: number): number {
  return Number.isFinite(n) ? Math.min(300, Math.max(5, Math.round(n))) : 30;
}
