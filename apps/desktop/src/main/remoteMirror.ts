/**
 * Remote (SSH) projects, worked on locally.
 *
 * T3 chats on an SSH environment edit files on the server. The Workbench must never run dev
 * servers or builds there – all compute stays on this machine. So the project is mirrored:
 *
 *  - one long-lived `ssh … python3 -u -` process runs a tiny watcher on the server. It first sends
 *    every file that differs from what the mirror already has (size + mtime), then sleeps in a
 *    blocking inotify read and only wakes up when a file changes – no polling, no load;
 *  - each change arrives as one JSON line (path + base64 content) and is written atomically into
 *    the local mirror, where the local dev server / live server picks it up instantly;
 *  - build output, dependencies, VCS data and secrets are never transferred;
 *  - the mirror is read-only from the Workbench's side: nothing is ever written to the server.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { SshEnvironment } from './t3Environments.js';
import { lineDiff } from './lineDiff.js';

export const MIRROR_STATE_FILE = '.wb-mirror-state.json';

/** Directory names that are never mirrored (build output, dependencies, VCS, secrets). */
export const MIRROR_EXCLUDED_DIRS = [
  '.git',
  'node_modules',
  '.dart_tool',
  'build',
  'dist',
  'target',
  '.gradle',
  '.idea',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'Pods',
  '.cxx',
  'ephemeral',
  '.workbench-cache',
  'secrets',
  '.aws',
  '.ssh',
];
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export function sshBaseArgs(env: Pick<SshEnvironment, 'host' | 'user' | 'port' | 'hostKeyAlias'> & { identityFile?: string }): string[] {
  return [
    ...(env.hostKeyAlias ? ['-o', `HostKeyAlias=${env.hostKeyAlias}`] : []),
    ...(env.identityFile ? ['-o', 'IdentitiesOnly=yes', '-i', env.identityFile] : []),
    '-o', 'BatchMode=yes',
    // First connection to a new server: trust its key once (a changed key is still refused).
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-p', String(env.port),
    `${env.user}@${env.host}`,
  ];
}

/** Quotes one argument for the remote POSIX shell. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function sshExecutable(): string {
  if (process.platform === 'win32') {
    const sys = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (existsSync(sys)) return sys;
  }
  return 'ssh';
}

/** Runs a Python script on the server (script via stdin) and returns stdout. */
export function runRemotePython(env: SshEnvironment, script: string, args: string[] = [], timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(sshExecutable(), [...sshBaseArgs(env), ['python3', '-', ...args.map(shQuote)].join(' ')], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `ssh beendet mit Code ${code}`));
    });
    child.stdin.end(script);
  });
}

const THREAD_LOOKUP_PY = `
import json, os, sqlite3, sys
home = os.environ.get('T3CODE_HOME') or os.path.expanduser('~/.t3')
db = sqlite3.connect('file:' + os.path.join(home, 'userdata', 'statev2.sqlite') + '?mode=ro', uri=True)
row = db.execute("""select t.title, p.title, p.workspace_root from orchestration_v2_projection_threads t
  join projection_projects p on p.project_id = t.project_id where t.thread_id = ?""", (sys.argv[1],)).fetchone()
print(json.dumps(None if row is None else {"threadTitle": row[0], "projectTitle": row[1], "root": row[2]}))
`;

export interface RemoteThreadInfo {
  threadTitle: string;
  projectTitle: string;
  root: string;
}

/** Which project (folder on the server) a remote T3 thread belongs to – one tiny read-only query. */
export async function lookupRemoteThread(env: SshEnvironment, threadId: string): Promise<RemoteThreadInfo | null> {
  if (!/^[0-9a-f-]{36}$/i.test(threadId)) return null;
  const out = await runRemotePython(env, THREAD_LOOKUP_PY, [threadId]);
  const parsed = JSON.parse(out.trim() || 'null') as RemoteThreadInfo | null;
  return parsed && typeof parsed.root === 'string' && parsed.root ? parsed : null;
}

const PROJECT_LIST_PY = `
import json, os, sqlite3
home = os.environ.get('T3CODE_HOME') or os.path.expanduser('~/.t3')
db = sqlite3.connect('file:' + os.path.join(home, 'userdata', 'statev2.sqlite') + '?mode=ro', uri=True)
rows = db.execute("""select p.project_id, p.title, p.workspace_root, p.pinned_at, p.updated_at,
  (select max(t.updated_at) from orchestration_v2_projection_threads t where t.project_id = p.project_id and t.deleted_at is null)
  from projection_projects p where p.deleted_at is null and p.archived_at is null""").fetchall()
out = []
for r in rows:
    if r[2] and os.path.isdir(r[2]) and os.path.basename(os.path.normpath(r[2])) != 'scratch':
        out.append({"id": r[0], "title": r[1] or os.path.basename(r[2]), "root": r[2], "pinnedAt": r[3], "activity": max(r[4] or '', r[5] or '')})
# Project groups (~/.t3-workbench/project-groups.json): several folders shown as ONE Workbench project.
# {"groups": [{"title": "Acme", "primary": "/home/dev/projects/Acme-2.0", "members": ["/home/dev/projects/Acme-v2"]}]}
norm = lambda x: os.path.normpath(x or '')
try:
    with open(os.path.expanduser('~/.t3-workbench/project-groups.json'), encoding='utf-8') as f:
        groups = json.load(f).get('groups') or []
except Exception:
    groups = []
for g in groups:
    primary = norm(g.get('primary'))
    members = [norm(m) for m in (g.get('members') or []) if norm(m) != primary]
    if not primary or not os.path.isdir(primary):
        continue
    rows_in = [o for o in out if norm(o['root']) in members]
    head = next((o for o in out if norm(o['root']) == primary), None)
    if head is None:
        continue
    head['title'] = g.get('title') or head['title']
    head['members'] = members
    head['pinnedAt'] = head['pinnedAt'] or next((o['pinnedAt'] for o in rows_in if o['pinnedAt']), None)
    head['activity'] = max([head['activity']] + [o['activity'] for o in rows_in])
    out = [o for o in out if norm(o['root']) not in members]
print(json.dumps(out))
`;

export interface RemoteProjectRow {
  id: string;
  title: string;
  root: string;
  pinnedAt: string | null;
  activity: string;
  /** Folders shown as part of this project (project group); their whiteboard is this one's. */
  members?: string[];
}

/** The T3 projects of a server (read-only query of its T3 database), T3 sidebar order. */
export async function listRemoteProjects(env: SshEnvironment): Promise<RemoteProjectRow[]> {
  const out = await runRemotePython(env, PROJECT_LIST_PY, [], 25_000);
  const rows = JSON.parse(out.trim() || '[]') as RemoteProjectRow[];
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && typeof r.root === 'string' && r.root.startsWith('/'))
    .sort((a, b) => {
      if (Boolean(a.pinnedAt) !== Boolean(b.pinnedAt)) return a.pinnedAt ? -1 : 1;
      return String(b.activity).localeCompare(String(a.activity));
    });
}

/** Local folder for a remote project: `<base>/<server label>/<project name>-<hash>`. */
export function mirrorPathFor(baseDir: string, env: Pick<SshEnvironment, 'label' | 'host'>, remoteRoot: string): string {
  const safe = (s: string): string => s.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
  const hash = createHash('sha1').update(`${env.host}:${remoteRoot}`).digest('hex').slice(0, 6);
  return path.join(baseDir, safe(env.label || env.host), `${safe(path.posix.basename(remoteRoot))}-${hash}`);
}

/**
 * The watcher that runs on the server. KNOWN (rel → [size, mtime_ns]) is embedded so only
 * differing files are sent. Output: JSON lines
 *   {"t":"w","p":rel,"s":size,"m":mtime,"d":base64}   file written
 *   {"t":"d","p":rel}                                 file or folder removed
 *   {"t":"ready","n":files,"sent":count,"mode":"inotify"|"poll"}
 */
/** Mirror limits: above them the folder is refused (a workspace or data dump, not a project). */
export const MIRROR_MAX_FILES = 40_000;
export const MIRROR_MAX_TOTAL_BYTES = 3 * 1024 * 1024 * 1024;

export function watcherScript(remoteRoot: string, known: Record<string, [number, number]>): string {
  return `
import base64, ctypes, json, os, select, stat, struct, sys, time
ROOT = ${JSON.stringify(remoteRoot)}
EXCLUDED = set(${JSON.stringify(MIRROR_EXCLUDED_DIRS)})
MAX = ${MAX_FILE_BYTES}
KNOWN = json.loads(${JSON.stringify(JSON.stringify(known))})
out = sys.stdout
def emit(o):
    try:
        out.write(json.dumps(o, separators=(',', ':')) + '\\n'); out.flush()
    except (BrokenPipeError, OSError):
        os._exit(0)  # the Workbench disconnected: never linger on the server
def alive():
    if os.getppid() == 1: os._exit(0)
    emit({"t": "hb"})
if not os.path.isdir(ROOT):
    emit({"t": "nodir"}); sys.exit(0)
def rel(p): return os.path.relpath(p, ROOT).replace(os.sep, '/')
# Keys never leave the server. A .pem is copied only if it holds nothing but public certificates (builds need those).
def skip_file(p):
    if p.endswith(('.keystore', '.jks', '.p12')): return True
    if not p.endswith('.pem'): return False
    try:
        if os.stat(p).st_size > MAX: return True
        with open(p, 'rb') as f: data = f.read()
    except OSError:
        return True
    return b'-----BEGIN CERTIFICATE-----' not in data or b'PRIVATE KEY' in data
def send(p):
    try:
        st = os.stat(p)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX: return False
        with open(p, 'rb') as f: data = f.read()
        emit({"t": "w", "p": rel(p), "s": st.st_size, "m": mt(st), "d": base64.b64encode(data).decode()})
        return True
    except OSError:
        return False
# Microseconds: nanosecond mtimes exceed JS number precision, so they never compared equal and
# every reconnect re-sent the whole folder. Older state files still hold nanoseconds.
def mt(st): return st.st_mtime_ns // 1000
def same(k, st):
    km = k[1] // 1000 if k[1] > 10 ** 17 else k[1]
    return k[0] == st.st_size and abs(km - mt(st)) <= 1
def walk(top):
    for d, dirs, files in os.walk(top):
        dirs[:] = [x for x in dirs if x not in EXCLUDED]
        yield d, files
state = {}; seen = set(); sent = 0; count = 0; total = 0; todo = []
for d, files in walk(ROOT):
    for name in files:
        p = os.path.join(d, name); r = rel(p)
        if skip_file(p): continue
        try: st = os.stat(p)
        except OSError: continue
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX: continue
        seen.add(r); count += 1; total += st.st_size; state[p] = (st.st_size, st.st_mtime_ns)
        k = KNOWN.get(r)
        if not k or not same(k, st): todo.append((st.st_size, p))
# A whole workspace (many repositories) or a giant folder is no project: refuse before sending anything.
repos = 0
try:
    for e in os.scandir(ROOT):
        if e.is_dir(follow_symlinks=False) and os.path.isdir(os.path.join(e.path, '.git')): repos += 1
except OSError:
    pass
if count > ${MIRROR_MAX_FILES} or total > ${MIRROR_MAX_TOTAL_BYTES} or (repos >= 3 and count > 3000):
    emit({"t": "toolarge", "n": count, "bytes": total, "repos": repos})
    sys.exit(0)
IN_MODIFY=0x2; IN_CLOSE_WRITE=0x8; IN_MOVED_FROM=0x40; IN_MOVED_TO=0x80; IN_CREATE=0x100; IN_DELETE=0x200
IN_DELETE_SELF=0x400; IN_ISDIR=0x40000000; IN_Q_OVERFLOW=0x4000
MASK = IN_CLOSE_WRITE|IN_MOVED_FROM|IN_MOVED_TO|IN_CREATE|IN_DELETE|IN_DELETE_SELF
try:
    libc = ctypes.CDLL('libc.so.6', use_errno=True)
    fd = libc.inotify_init1(0)
    if fd < 0: raise OSError('inotify')
except Exception:
    fd = -1
wds = {}
# False = the server's watch limit is used up: part of the project would never report a change.
def add(d):
    for sub, _files in walk(d):
        wd = libc.inotify_add_watch(fd, os.fsencode(sub), MASK)
        if wd >= 0: wds[wd] = sub
        elif ctypes.get_errno() == 28: return False
    return True
def excluded(p): return any(part in EXCLUDED for part in rel(p).split('/'))
# Watch BEFORE the first transfer: what the AI saves while a big project is still being copied counts too.
if fd >= 0 and not add(ROOT):
    os.close(fd); fd = -1; wds = {}
# Small files first: package.json, configs and sources arrive within seconds, big assets last.
for _size, p in sorted(todo):
    if send(p): sent += 1
for r in KNOWN:
    if r not in seen: emit({"t": "d", "p": r})
if fd < 0:
    emit({"t": "ready", "n": count, "sent": sent, "mode": "poll"})
    took = 0
    while True:
        time.sleep(max(1, took * 4))
        alive()
        began = time.time()
        now = {}
        for d, files in walk(ROOT):
            for name in files:
                p = os.path.join(d, name)
                if skip_file(p): continue
                try: st = os.stat(p)
                except OSError: continue
                now[p] = (st.st_size, st.st_mtime_ns)
                if state.get(p) != now[p]: send(p)
        for p in state:
            if p not in now: emit({"t": "d", "p": rel(p)})
        state = now
        took = time.time() - began
emit({"t": "ready", "n": count, "sent": sent, "mode": "inotify"})
buf = b''
while True:
    ready, _, _ = select.select([fd], [], [], 15)
    if not ready:
        alive(); continue
    buf += os.read(fd, 65536)
    while len(buf) >= 16:
        wd, mask, _cookie, ln = struct.unpack_from('iIII', buf, 0)
        if len(buf) < 16 + ln: break
        name = buf[16:16 + ln].split(b'\\0', 1)[0].decode('utf-8', 'surrogateescape')
        buf = buf[16 + ln:]
        if mask & IN_Q_OVERFLOW:
            emit({"t": "resync"}); continue
        base = wds.get(wd)
        if base is None: continue
        if mask & IN_DELETE_SELF:
            wds.pop(wd, None); continue
        p = os.path.join(base, name) if name else base
        if excluded(p): continue
        if mask & IN_ISDIR:
            if mask & (IN_CREATE | IN_MOVED_TO):
                if not add(p): emit({"t": "resync"}); continue
                for d, files in walk(p):
                    for f in files:
                        if not skip_file(os.path.join(d, f)): send(os.path.join(d, f))
            elif mask & (IN_DELETE | IN_MOVED_FROM):
                emit({"t": "d", "p": rel(p)})
            continue
        if mask & (IN_CLOSE_WRITE | IN_MOVED_TO):
            if not skip_file(p): send(p)
        elif mask & (IN_DELETE | IN_MOVED_FROM) and not p.endswith(('.keystore', '.jks', '.p12')): emit({"t": "d", "p": rel(p)})
`;
}

export interface MirrorStatus {
  status: 'syncing' | 'live' | 'reconnecting' | 'error' | 'stopped';
  detail: string;
  filesSynced: number;
  lastChangeAt: string | null;
}

export interface RemoteMirrorOptions {
  env: SshEnvironment;
  remoteRoot: string;
  localRoot: string;
  onStatus(status: MirrorStatus): void;
  /** A file in the mirror changed (relative path, forward slashes); `diff` for text files. */
  onChange?(rel: string, diff?: string): void;
  log(...args: unknown[]): void;
}

type MirrorLine =
  | { t: 'w'; p: string; s: number; m: number; d: string }
  | { t: 'd'; p: string }
  | { t: 'ready'; n: number; sent: number; mode: string }
  | { t: 'resync' }
  | { t: 'toolarge'; n: number; bytes: number; repos: number }
  | { t: 'nodir' }
  | { t: 'hb' };

/** The server folder is too big to mirror (a workspace root or a data dump). Never retried. */
export class MirrorTooLargeError extends Error {
  override name = 'MirrorTooLargeError';
}

/** The folder no longer exists on the server (deleted, renamed, or a stale synced entry). */
export class MirrorGoneError extends Error {
  override name = 'MirrorGoneError';
}

export function tooLargeText(n: number, bytes: number, repos: number): string {
  const gb = (bytes / 1024 ** 3).toLocaleString('de-DE', { maximumFractionDigits: 1 });
  const what = repos >= 3 ? `Arbeitsordner mit ${repos} Repositories` : 'Ordner zu groß';
  return `${what} (${n.toLocaleString('de-DE')} Dateien, ${gb} GB) – wird nicht gespiegelt. Öffne den Projekt-Unterordner.`;
}

/** Resolves a remote-relative path inside the mirror; null if it would escape the mirror. */
export function safeLocalPath(localRoot: string, rel: string): string | null {
  if (!rel || rel.includes('\0')) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '' || /^[a-zA-Z]:$/.test(p))) return null;
  const full = path.resolve(localRoot, ...parts);
  const root = path.resolve(localRoot);
  return full.startsWith(root + path.sep) ? full : null;
}

export class RemoteMirror {
  private child: ChildProcess | null = null;
  private stopped = false;
  private known: Record<string, [number, number]> = {};
  private knownCount = 0;
  private status: MirrorStatus = { status: 'syncing', detail: 'Verbinde …', filesSynced: 0, lastChangeAt: null };
  private retryMs = 2000;
  private retryTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private saving = false;
  private statusTimer: NodeJS.Timeout | null = null;
  private refused: string | null = null;
  private gone = false;
  private readonly madeDirs = new Set<string>();
  private readonly stateFile: string;
  private readyOnce: { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void };

  constructor(private readonly opts: RemoteMirrorOptions) {
    mkdirSync(opts.localRoot, { recursive: true });
    // Outside the mirror folder so dev-server watchers never see it.
    this.stateFile = path.join(path.dirname(opts.localRoot), `${path.basename(opts.localRoot)}${MIRROR_STATE_FILE}`);
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => undefined);
    this.readyOnce = { promise, resolve, reject };
  }

  get localRoot(): string {
    return this.opts.localRoot;
  }

  get remoteRoot(): string {
    return this.opts.remoteRoot;
  }

  getStatus(): MirrorStatus {
    return { ...this.status };
  }

  /** Starts mirroring; resolves once the first full sync is done (or rejects on the first failure). */
  start(): Promise<void> {
    void this.loadState().then(() => this.connect());
    return this.readyOnce.promise;
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.flushState(true);
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) c.kill();
    this.setStatus({ status: 'stopped', detail: 'Spiegel beendet' });
  }

  /** Reads the last known file list off the main thread's critical path (async, in batches). */
  private async loadState(): Promise<void> {
    const { localRoot, remoteRoot } = this.opts;
    try {
      const raw = JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as { remoteRoot?: string; files?: Record<string, [number, number]> };
      if (raw.remoteRoot !== remoteRoot || !raw.files || typeof raw.files !== 'object') return;
      const entries = Object.entries(raw.files);
      // Files removed locally in the meantime are fetched again.
      for (let i = 0; i < entries.length && !this.stopped; i += 256) {
        await Promise.all(
          entries.slice(i, i + 256).map(async ([rel, meta]) => {
            const local = safeLocalPath(localRoot, rel);
            if (!local) return;
            try {
              await fs.access(local);
              this.setKnown(rel, meta);
            } catch {
              /* gone locally */
            }
          }),
        );
      }
    } catch {
      /* first sync */
    }
  }

  private setKnown(rel: string, meta: [number, number]): void {
    if (!(rel in this.known)) this.knownCount++;
    this.known[rel] = meta;
  }

  private dropKnown(rel: string): void {
    if (rel in this.known) {
      delete this.known[rel];
      this.knownCount--;
    }
  }

  private setStatus(patch: Partial<MirrorStatus>): void {
    this.status = { ...this.status, ...patch };
    this.opts.onStatus(this.getStatus());
  }

  private connect(): void {
    if (this.stopped) return;
    const { env, remoteRoot } = this.opts;
    this.setStatus({ status: this.status.status === 'live' ? 'reconnecting' : this.status.status, detail: `Verbinde mit ${env.label} …` });
    const child = spawn(sshExecutable(), ['-C', ...sshBaseArgs(env), 'python3 -u -'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    const stdout = child.stdout!;
    let buf = '';
    let errText = '';
    let ready = false;
    let synced = 0;
    let lastStatusAt = 0;
    // Lines are applied one after another with async file I/O, so the main thread never blocks;
    // a long queue pauses ssh's stdout (backpressure) instead of piling up in memory.
    const queue: string[] = [];
    let head = 0;
    let paused = false;
    let drained: Promise<void> = Promise.resolve();
    let draining = false;

    const handle = async (line: string): Promise<void> => {
      let msg: MirrorLine;
      try {
        msg = JSON.parse(line) as MirrorLine;
      } catch {
        return;
      }
      if (msg.t === 'w') {
        const res = await this.applyWrite(msg.p, msg.d, msg.s, msg.m, ready);
        if (res) {
          synced++;
          if (ready) {
            // Saved again with the same content: nothing to show.
            if (res.changed) this.changed(msg.p, res.diff);
          }
          else if (Date.now() - lastStatusAt > 500) {
            lastStatusAt = Date.now();
            this.setStatus({ detail: `Erstabgleich … ${synced} Dateien` });
          }
        }
      } else if (msg.t === 'd') {
        await this.applyDelete(msg.p);
        if (ready) this.changed(msg.p);
      } else if (msg.t === 'ready') {
        ready = true;
        this.retryMs = 2000;
        this.flushState();
        this.setStatus({
          status: 'live',
          filesSynced: this.knownCount,
          detail: `Live-Spiegel aktiv (${msg.n === 1 ? '1 Datei' : `${msg.n} Dateien`}, ${msg.sent} übertragen${msg.mode === 'poll' ? ', Polling' : ''})`,
        });
        this.opts.log(`remote mirror live: ${env.label}:${remoteRoot} → ${this.opts.localRoot} (${msg.n} files, ${msg.sent} sent, ${msg.mode})`);
        this.readyOnce.resolve();
      } else if (msg.t === 'nodir') {
        this.gone = true;
        this.refused = `Ordner auf dem Server existiert nicht: ${remoteRoot}`;
      } else if (msg.t === 'toolarge') {
        this.refused = tooLargeText(msg.n, msg.bytes, msg.repos);
        this.opts.log(`remote mirror refused ${env.label}:${remoteRoot}: ${msg.n} files, ${msg.bytes} bytes, ${msg.repos} repos`);
      } else if (msg.t === 'resync') {
        // inotify queue overflow: reconnect = fresh diff against the server.
        child.kill();
      }
    };

    const drain = (): void => {
      if (draining) return;
      draining = true;
      drained = (async () => {
        try {
          while (head < queue.length && !this.stopped) {
            const line = queue[head++]!;
            if (head > 4096) {
              queue.splice(0, head);
              head = 0;
            }
            if (paused && queue.length - head < 256) {
              paused = false;
              stdout.resume();
            }
            await handle(line);
          }
        } finally {
          draining = false;
        }
      })();
    };

    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      buf += chunk;
      if (!chunk.includes('\n')) return;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) queue.push(line);
      if (!paused && queue.length - head > 2048) {
        paused = true;
        stdout.pause();
      }
      drain();
    });
    child.stderr!.on('data', (d: Buffer) => {
      errText = (errText + d.toString('utf8')).slice(-2000);
    });
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(watcherScript(remoteRoot, this.known));
    let gone = false;
    const onGone = (reason: string): void => {
      if (gone) return;
      gone = true;
      if (paused) stdout.resume();
      // Finish what already arrived (incl. a "toolarge" verdict) before deciding what's next.
      void drained.then(() => {
        if (this.child === child) this.child = null;
        this.flushState(true);
        if (this.stopped) return;
        if (this.refused) {
          this.setStatus({ status: 'error', detail: this.refused });
          this.readyOnce.reject(this.gone ? new MirrorGoneError(this.refused) : new MirrorTooLargeError(this.refused));
          return;
        }
        const detail = errText.trim().split(/\r?\n/).slice(-1)[0] || reason;
        if (!ready && this.status.status !== 'live' && this.status.status !== 'reconnecting') {
          this.setStatus({ status: 'error', detail: `Spiegel fehlgeschlagen: ${detail}` });
          this.readyOnce.reject(new Error(detail));
        } else {
          this.setStatus({ status: 'reconnecting', detail: `Verbindung unterbrochen – neuer Versuch in ${Math.round(this.retryMs / 1000)} s` });
        }
        this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 30_000);
      });
    };
    child.once('error', (e) => onGone(e.message));
    // 'close' = process gone AND stdout fully read (the last lines are in the queue).
    child.once('close', (code) => onGone(`ssh beendet (Code ${code})`));
  }

  private changed(rel: string, diff?: string): void {
    // Bursts (an install, a generator) must not flood the window with status updates: ≤ 4 per second.
    this.status = { ...this.status, lastChangeAt: new Date().toISOString(), filesSynced: this.knownCount };
    if (!this.statusTimer) {
      this.statusTimer = setTimeout(() => {
        this.statusTimer = null;
        if (!this.stopped) this.opts.onStatus(this.getStatus());
      }, 250);
    }
    this.opts.onChange?.(rel, diff);
  }

  /** Null = not written. With `compare` the old content is read first to tell what changed. */
  private async applyWrite(rel: string, b64: string, size: number, mtime: number, compare: boolean): Promise<{ changed: boolean; diff?: string } | null> {
    const file = safeLocalPath(this.opts.localRoot, rel);
    if (!file) return null;
    try {
      const dir = path.dirname(file);
      if (!this.madeDirs.has(dir)) {
        await fs.mkdir(dir, { recursive: true });
        if (this.madeDirs.size > 20_000) this.madeDirs.clear();
        this.madeDirs.add(dir);
      }
      const data = Buffer.from(b64, 'base64');
      let result: { changed: boolean; diff?: string } = { changed: true };
      if (compare && data.length <= 400_000) {
        const old = await fs.readFile(file).catch(() => null);
        if (old?.equals(data)) result = { changed: false };
        else if (!data.includes(0) && (!old || old.length <= 400_000)) result.diff = lineDiff(old?.toString('utf8') ?? '', data.toString('utf8'));
      }
      const tmp = `${file}.wb-tmp`;
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, file);
      this.setKnown(rel, [size, mtime]);
      this.scheduleSave();
      return result;
    } catch (err) {
      this.madeDirs.clear();
      this.opts.log(`mirror write failed for ${rel}:`, (err as Error).message);
      return null;
    }
  }

  private async applyDelete(rel: string): Promise<void> {
    const file = safeLocalPath(this.opts.localRoot, rel);
    if (!file) return;
    try {
      await fs.rm(file, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    this.madeDirs.clear();
    if (rel in this.known) this.dropKnown(rel);
    else {
      // A folder: drop everything below it.
      const prefix = `${rel}/`;
      for (const k of Object.keys(this.known)) if (k.startsWith(prefix)) this.dropKnown(k);
    }
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushState();
    }, 5000);
    this.saveTimer.unref?.();
  }

  /** Persists the known-file list; async unless the mirror is going away. */
  private flushState(sync = false): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const data = JSON.stringify({ remoteRoot: this.opts.remoteRoot, files: this.known });
    if (sync) {
      try {
        writeFileSync(this.stateFile, data);
      } catch {
        /* ignore */
      }
      return;
    }
    if (this.saving) {
      this.scheduleSave();
      return;
    }
    this.saving = true;
    const tmp = `${this.stateFile}.tmp`;
    void fs
      .writeFile(tmp, data)
      .then(() => fs.rename(tmp, this.stateFile))
      .catch(() => undefined)
      .finally(() => {
        this.saving = false;
      });
  }
}

/** Sends a message into a thread of a remote T3 environment (`t3 thread send` on the server, prompt via stdin). */
export function sendRemoteThreadMessage(env: SshEnvironment, threadId: string, prompt: string, timeoutMs = 60_000): Promise<void> {
  if (!/^[0-9a-zA-Z_-]{8,80}$/.test(threadId)) return Promise.reject(new Error('Ungültige Thread-ID'));
  return new Promise((resolve, reject) => {
    const cmd = `PATH="$HOME/.t3/bin:/usr/local/bin:$PATH" t3 thread send ${shQuote(threadId)} - --json`;
    const child = spawn(sshExecutable(), [...sshBaseArgs(env), cmd], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `t3 thread send auf ${env.label} fehlgeschlagen (${code})`));
    });
    child.stdin.end(prompt);
  });
}
