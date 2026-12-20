/**
 * Project versions: other versions of the open project (sibling folders such as `Acme`, `Acme-2.0`,
 * `acme-website-new`), its other HTML pages (e.g. an older native build) – all viewable in the
 * previews without stopping the live dev server.
 *
 * Static versions (a folder with an index.html: `dist/`, `out/`, …) are served by a tiny local
 * static server in this process. Remote ones are fetched once as a compressed tar (one `tar` on the
 * server, nothing else) into a local cache and served from there – the server never serves previews.
 */
import { spawn } from 'node:child_process';
import { aliasTargetPort, aliasUrl, isAliasHost } from './previewOrigin.js';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, promises as fs, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { OpenVersionResult, ProjectVersion, ProjectVersionList } from '../preload/api.js';
import { runRemotePython, shQuote, sshBaseArgs } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';

// ------------------------------------------------------------------ naming

const VERSION_SUFFIX = /[-_ .]*(v?\d+([._]\d+)*|neu|new|alt|old|final|backup|kopie|copy|beta|alpha|test|\d{6,8})$/i;

/** "Acme-v2" → "acme", "acme-website-new" → "acme-website", "Shop_2.0" → "shop". */
export function stemOf(name: string): string {
  let s = name.trim().toLowerCase();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(VERSION_SUFFIX, '');
    if (next === s || !next) break;
    s = next;
  }
  // The first word is the product: "acme-website" belongs to "acme".
  const first = s.split(/[-_ .]+/)[0] ?? s;
  return first.length >= 3 ? first : s;
}

/** null = unrelated folder; version = same product, other version; related = other app of the same product. */
export function classifyName(name: string, stem: string): 'version' | 'related' | null {
  const n = name.toLowerCase();
  if (!stem || !n.startsWith(stem)) return null;
  const rest = n.slice(stem.length);
  if (rest && !/^[-_ .]/.test(rest) && !/^v?\d/.test(rest)) return null; // "acmely" ≠ "acme"
  const tail = rest.replace(/^[-_ .]+/, '');
  if (!tail) return 'version';
  let t = tail;
  for (let i = 0; i < 4 && t; i++) t = t.replace(VERSION_SUFFIX, '').replace(/^[-_ .]+/, '');
  return t ? 'related' : 'version';
}

// ------------------------------------------------------------------ facts

/** What we know about one candidate folder (same shape for local and remote scans). */
export interface FolderFacts {
  name: string;
  path: string;
  markers: string[];
  /** Folders with an index.html that can be served as-is. */
  servable: { rel: string; mtime: number; size: number }[];
  mtime: number;
}

const SERVABLE_DIRS = ['dist', 'out', 'build', 'website', 'site', 'public', 'web', 'www', '.'];
const PROJECT_MARKERS = ['package.json', '.workbench.json', 'pubspec.yaml', 'pyproject.toml', '.git', 'index.html'];
/** A folder only counts as a version when it is a real project on its own. */
const REAL_PROJECT_MARKERS = ['package.json', '.workbench.json', 'pubspec.yaml', 'pyproject.toml', '.git'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.dart_tool', '__pycache__', '.venv', 'venv', 'secrets', '.ssh', '.aws']);
const MAX_VERSION_BYTES = 300 * 1024 * 1024;

/** Turns raw folder facts into the version list (pure, unit-tested). */
export function buildVersions(facts: FolderFacts[], currentPath: string, stem: string, remote: boolean): ProjectVersion[] {
  const out: ProjectVersion[] = [];
  const seen = new Set<string>();
  for (const f of facts) {
    const key = f.path.replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key) || key === currentPath.replace(/[\\/]+$/, '').toLowerCase()) continue;
    seen.add(key);
    // Only real versions of this very project – no other apps of the product, no loose pages.
    const group = classifyName(f.name, stem);
    if (group !== 'version') continue;
    const realProject = f.markers.some((m) => REAL_PROJECT_MARKERS.includes(m)) || f.servable.some((s) => s.rel === '.');
    if (!realProject) continue;
    const hasPkg = f.markers.includes('package.json');
    const hasFlutter = f.markers.includes('pubspec.yaml');
    const usable = f.servable.filter((s) => {
      if (s.size > MAX_VERSION_BYTES) return false;
      // A root/public/web index.html of a bundler or Flutter project is a template, not the app.
      if ((s.rel === '.' || s.rel === 'public' || s.rel === 'web') && (hasPkg || hasFlutter)) return false;
      return true;
    });
    const best = usable[0];
    const runnable = f.markers.includes('.workbench.json') || hasPkg || hasFlutter;
    const sep = remote ? '/' : path.sep;
    const staleStatic = Boolean(best && runnable && f.mtime > best.mtime + 60_000);
    if (best && !staleStatic) {
      out.push({
        id: `${remote ? 'r' : 'l'}:${f.path}${sep}${best.rel === '.' ? '' : best.rel}`,
        name: f.name,
        location: best.rel === '.' ? f.path : `${f.path}${sep}${best.rel}`,
        group,
        kind: 'static',
        remote,
        modifiedAt: Math.max(best.mtime, 0),
        ...(runnable ? { projectPath: f.path } : {}),
        detail: best.rel === '.' ? 'index.html' : `${best.rel}/ (gebaut)`,
      });
    } else if (runnable) {
      out.push({
        id: `${remote ? 'r' : 'l'}:project:${f.path}`,
        name: f.name,
        location: f.path,
        group,
        kind: 'project',
        remote,
        modifiedAt: f.mtime,
        projectPath: f.path,
        detail: staleStatic ? 'neuer als Build – startet Live-Dev-Server' : 'startet eigenen Dev-Server',
      });
    }
  }
  // Same folder name in two places (/root/Acme and /home/dev/projects/Acme): say where each one lives.
  const counts = new Map<string, number>();
  for (const v of out) counts.set(v.name.toLowerCase(), (counts.get(v.name.toLowerCase()) ?? 0) + 1);
  for (const v of out) {
    if ((counts.get(v.name.toLowerCase()) ?? 0) < 2) continue;
    const dir = (v.projectPath ?? v.location).replace(/[\\/]+$/, '');
    const parent = dir.split(/[\\/]/).slice(-2, -1)[0];
    if (parent) v.detail = `${parent}/ · ${v.detail ?? ''}`.replace(/ · $/, '');
  }
  return out.sort((a, b) => (a.group === b.group ? b.modifiedAt - a.modifiedAt : a.group === 'version' ? -1 : 1));
}

async function dirSize(dir: string, budget = { files: 20000 }): Promise<number> {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (budget.files-- <= 0 || total > MAX_VERSION_BYTES) break;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) total += await dirSize(p, budget);
    } else if (e.isFile()) {
      total += (await fs.stat(p).catch(() => null))?.size ?? 0;
    }
  }
  return total;
}

async function sourceMtime(dir: string, rootNames: string[]): Promise<number> {
  let mtime = 0;
  for (const n of rootNames) {
    if (SKIP_DIRS.has(n) || SERVABLE_DIRS.includes(n)) continue;
    const st = await fs.stat(path.join(dir, n)).catch(() => null);
    if (st) mtime = Math.max(mtime, st.mtimeMs);
  }
  const srcRoots = ['app', 'src', 'components', 'public', 'pages', 'lib'];
  const budget = { files: 1000 };
  const walk = async (cur: string, depth: number): Promise<void> => {
    if (depth > 4 || budget.files <= 0) return;
    const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (budget.files-- <= 0) break;
      if (SKIP_DIRS.has(e.name)) continue;
      const p = path.join(cur, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.isFile()) {
        const st = await fs.stat(p).catch(() => null);
        if (st) mtime = Math.max(mtime, st.mtimeMs);
      }
    }
  };
  for (const s of srcRoots) {
    if (rootNames.includes(s)) await walk(path.join(dir, s), 0);
  }
  return mtime;
}

async function localFacts(dir: string): Promise<FolderFacts> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const markers = PROJECT_MARKERS.filter((m) => names.includes(m));
  const mtime = await sourceMtime(dir, names);
  const servable: FolderFacts['servable'] = [];
  for (const rel of SERVABLE_DIRS) {
    const index = path.join(dir, rel, 'index.html');
    const st = await fs.stat(index).catch(() => null);
    if (st?.isFile()) servable.push({ rel, mtime: st.mtimeMs, size: await dirSize(path.join(dir, rel)) });
  }
  return { name: path.basename(dir), path: dir, markers, servable, mtime };
}

/** Sibling folders of a local project. */
export async function scanLocalSiblings(projectPath: string, stem: string): Promise<FolderFacts[]> {
  const parent = path.dirname(projectPath);
  const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
  const out: FolderFacts[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !classifyName(e.name, stem)) continue;
    const full = path.join(parent, e.name);
    if (full.toLowerCase() === projectPath.toLowerCase()) continue;
    out.push(await localFacts(full));
  }
  return out;
}

/** Same facts, collected on the server in one short Python run (listdir/stat only). */
const REMOTE_SCAN_PY = `
import json, os, sqlite3, sys
root, stem = sys.argv[1].rstrip('/'), sys.argv[2]
SKIP = {'node_modules','.git','.next','.dart_tool','__pycache__','.venv','venv','secrets','.ssh','.aws'}
SERV = ${JSON.stringify(SERVABLE_DIRS)}
MARK = ${JSON.stringify(PROJECT_MARKERS)}
LIMIT = ${MAX_VERSION_BYTES}
def size(d):
  t, n = 0, 0
  for cur, dirs, files in os.walk(d):
    dirs[:] = [x for x in dirs if x not in SKIP]
    for f in files:
      n += 1
      try: t += os.path.getsize(os.path.join(cur, f))
      except OSError: pass
      if t > LIMIT or n > 20000: return t
  return t
def facts(d):
  try: names = os.listdir(d)
  except OSError: return None
  m = 0
  for n in names:
    if n in SKIP or n in SERV: continue
    try: m = max(m, os.stat(os.path.join(d, n)).st_mtime)
    except OSError: pass
  rem = 1000
  for sub in ('app', 'src', 'components', 'public', 'pages', 'lib'):
    sp = os.path.join(d, sub)
    if not os.path.isdir(sp) or rem <= 0: continue
    for cur, dirs, files in os.walk(sp):
      dirs[:] = [x for x in dirs if x not in SKIP]
      for fn in files:
        rem -= 1
        try: m = max(m, os.stat(os.path.join(cur, fn)).st_mtime)
        except OSError: pass
        if rem <= 0: break
      if rem <= 0: break
  serv = []
  for rel in SERV:
    ix = os.path.join(d, rel, 'index.html')
    if os.path.isfile(ix):
      serv.append({'rel': rel, 'mtime': os.stat(ix).st_mtime * 1000, 'size': size(os.path.join(d, rel))})
  return {'name': os.path.basename(d), 'path': d, 'markers': [x for x in MARK if x in names], 'servable': serv, 'mtime': m * 1000}
cands = []
def add(p):
  p = p.rstrip('/')
  if p and p != root and p not in cands and os.path.isdir(p) and os.path.basename(p).lower().startswith(stem): cands.append(p)
# Versions often sit next to each other – next to this project, next to another version
# known to T3 (/root/Acme → /root/Acme-2.0.29) or directly in the home folder.
parents = [os.path.dirname(root)]
try:
  home = os.environ.get('T3CODE_HOME') or os.path.expanduser('~/.t3')
  db = sqlite3.connect('file:' + os.path.join(home, 'userdata', 'statev2.sqlite') + '?mode=ro', uri=True)
  for (ws,) in db.execute('select distinct workspace_root from projection_projects'):
    if ws and os.path.basename(ws.rstrip('/')).lower().startswith(stem):
      add(ws)
      parents.append(os.path.dirname(ws.rstrip('/')))
except Exception: pass
parents.append(os.path.expanduser('~'))
for parent in dict.fromkeys(parents):
  try:
    for n in sorted(os.listdir(parent)):
      if n.lower().startswith(stem): add(os.path.join(parent, n))
  except OSError: pass
print(json.dumps([f for f in (facts(c) for c in cands[:40]) if f]))
`;

export async function scanRemoteSiblings(env: SshEnvironment, remoteRoot: string, stem: string): Promise<FolderFacts[]> {
  const out = await runRemotePython(env, REMOTE_SCAN_PY, [remoteRoot, stem], 30_000);
  const parsed = JSON.parse(out.trim().split(/\r?\n/).pop() || '[]') as FolderFacts[];
  return Array.isArray(parsed) ? parsed : [];
}

// ------------------------------------------------------------ static serving

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
};

function inside(root: string, file: string): boolean {
  const r = path.resolve(root);
  const f = path.resolve(file);
  return f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** Minimal read-only static server on 127.0.0.1 (random port); SPA fallback to /index.html. */
/**
 * Static exports built with a base path (Next.js `basePath`, Vite `base`, ...)
 * reference their assets as `/<base>/...` although the files sit at the root
 * of the output folder. Detects that prefix from index.html so the version can
 * be served under it; returns '' when the assets resolve from the root.
 */
export function detectBasePath(root: string): string {
  let html: string;
  try {
    html = readFileSync(path.join(root, 'index.html'), 'utf8');
  } catch {
    return '';
  }
  const votes = new Map<string, number>();
  for (const m of html.matchAll(/(?:src|href)\s*=\s*["'](\/[^"'?#\s]+)/gi)) {
    const ref = m[1]!;
    if (ref.startsWith('//')) continue;
    const seg = /^\/([\w.-]+)\/(.+)$/.exec(ref);
    if (!seg) continue;
    let rest: string;
    try {
      rest = decodeURIComponent(seg[2]!);
    } catch {
      continue;
    }
    if (existsSync(path.join(root, decodeURIComponent(ref)))) continue;
    if (!existsSync(path.join(root, rest))) continue;
    votes.set(seg[1]!, (votes.get(seg[1]!) ?? 0) + 1);
  }
  let best = '';
  let top = 0;
  for (const [k, n] of votes) if (n > top) [best, top] = [k, n];
  return best ? `/${best}` : '';
}

export function serveStatic(root: string): Promise<{ port: number; close: () => void; basePath: string }> {
  const basePath = detectBasePath(root);
  const server = http.createServer((req, res) => {
    let file: string;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      let pathname = decodeURIComponent(url.pathname);
      if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) pathname = pathname.slice(basePath.length) || '/';
      file = path.join(root, pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!inside(root, file)) {
      res.writeHead(403).end();
      return;
    }
    try {
      if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, 'index.html');
      if (!existsSync(file) && !path.extname(file) && existsSync(path.join(root, 'index.html'))) file = path.join(root, 'index.html');
      if (!existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
    } catch {
      /* 404 below */
    }
    if (!existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Nicht gefunden');
      return;
    }
    // A symlink/junction inside the version must not serve files from outside it.
    try {
      if (!inside(realpathSync(root), realpathSync(file))) {
        res.writeHead(403).end();
        return;
      }
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    createReadStream(file).on('error', () => res.end()).pipe(res);
  });
  // Fixed ports (8690–8699) instead of a random one: OAuth providers (Google) only accept registered origins,
  // so http://localhost:8690 can be registered once and keeps working for every version.
  const tryListen = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        resolve((server.address() as AddressInfo).port);
      });
    });
  return (async () => {
    for (const port of [...VERSION_PORTS, 0]) {
      try {
        const bound = await tryListen(port);
        return { port: bound, close: () => {
          // Fixed ports get reused: drop idle keep-alive sockets so a later server on this port starts clean.
          server.closeAllConnections();
          server.close();
        }, basePath };
      } catch (err) {
        if (port === 0) throw err;
      }
    }
    throw new Error('Kein freier Port für die Versionsansicht');
  })();
}

const VERSION_PORTS = [8690, 8691, 8692, 8693, 8694, 8695, 8696, 8697, 8698, 8699];

// ------------------------------------------------------------ remote fetch

function tarExecutable(): string {
  if (process.platform === 'win32') {
    const sys = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sys)) return sys;
  }
  return 'tar';
}

function sshExecutable(): string {
  if (process.platform === 'win32') {
    const sys = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (existsSync(sys)) return sys;
  }
  return 'ssh';
}

/**
 * Copies one remote folder (plain tar over ssh) into `localDir`, replacing older contents.
 * Server-light on purpose: no compression on the server and lowest CPU/IO priority there
 * (`nice`/`ionice`) – the expensive part (unpacking, serving) always runs on this PC.
 */
export function fetchRemoteDir(env: SshEnvironment, remoteDir: string, localDir: string, timeoutMs = 180_000): Promise<void> {
  // Unpack next to the target and swap only on success: a failed/aborted copy keeps the old cache.
  const partDir = `${localDir}.part`;
  rmSync(partDir, { recursive: true, force: true });
  mkdirSync(partDir, { recursive: true });
  const excludes = [...SKIP_DIRS, '.env', '.env.*'].map((d) => `--exclude=${shQuote(d)}`).join(' ');
  const tarCmd = `tar cf - ${excludes} -C ${shQuote(remoteDir)} .`;
  const remoteCmd = `if command -v ionice >/dev/null 2>&1; then exec ionice -c3 nice -n 19 ${tarCmd}; else exec nice -n 19 ${tarCmd}; fi`;
  return new Promise((resolve, reject) => {
    const ssh = spawn(sshExecutable(), [...sshBaseArgs(env), remoteCmd], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const tar = spawn(tarExecutable(), ['-xf', '-', '-C', partDir], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    let done = false;
    const finish = (e?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (e) {
        ssh.kill();
        tar.kill();
        rmSync(partDir, { recursive: true, force: true });
        reject(e);
        return;
      }
      try {
        rmSync(localDir, { recursive: true, force: true });
        renameSync(partDir, localDir);
        resolve();
      } catch (err) {
        reject(err as Error);
      }
    };
    const timer = setTimeout(() => finish(new Error('Zeitüberschreitung beim Laden der Version')), timeoutMs);
    ssh.stdout.pipe(tar.stdin);
    ssh.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    tar.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    ssh.once('error', (e) => finish(e));
    tar.once('error', (e) => finish(e));
    // Both must end cleanly: tar can finish before ssh reports a failure (truncated stream).
    let sshCode: number | null | undefined;
    let tarCode: number | null | undefined;
    const settle = (): void => {
      if (sshCode === undefined || tarCode === undefined) return;
      if (tarCode === 0 && sshCode === 0) finish();
      else finish(new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `Kopieren fehlgeschlagen (Code ${sshCode || tarCode})`));
    };
    ssh.once('exit', (code) => ((sshCode = code), settle()));
    tar.once('exit', (code) => ((tarCode = code), settle()));
  });
}

// ------------------------------------------------------------ manager

export interface VersionContext {
  projectPath: string | null;
  /** Set for a mirrored remote project. */
  remote: { env: SshEnvironment; remoteRoot: string } | null;
}

export interface VersionMeta {
  /** Own names, keyed by `r:/path` or `l:C:\\path`. */
  names: Record<string, string>;
  /** Projects that were live before – they stay in the list after a switch. */
  previous: { path: string; remote: boolean; env?: string; at: number }[];
}

const normDir = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase();
const metaKey = (remote: boolean, dir: string): string => `${remote ? 'r' : 'l'}:${normDir(dir)}`;
export const CURRENT_VERSION_ID = '__current__';

export class VersionManager {
  private cache: { key: string; list: ProjectVersionList; at: number } | null = null;
  private readonly servers = new Map<string, Promise<{ port: number; close: () => void; basePath: string }>>();
  /** Origin of each running version server → which version it shows (for "what does the user see"). */
  private readonly served = new Map<string, { id: string; name: string; source: string; localRoot: string }>();
  private prewarming = false;
  private readonly metaFile: string;

  constructor(
    private readonly cacheDir: string,
    private readonly log: (...args: unknown[]) => void = () => undefined,
  ) {
    this.metaFile = path.join(path.dirname(cacheDir), 'version-meta.json');
  }

  private readMeta(): VersionMeta {
    try {
      const m = JSON.parse(readFileSync(this.metaFile, 'utf8')) as Partial<VersionMeta>;
      return { names: m.names && typeof m.names === 'object' ? m.names : {}, previous: Array.isArray(m.previous) ? m.previous : [] };
    } catch {
      return { names: {}, previous: [] };
    }
  }

  private writeMeta(m: VersionMeta): void {
    try {
      writeFileSync(this.metaFile, JSON.stringify(m, null, 2));
    } catch (err) {
      this.log('version meta not saved:', (err as Error).message);
    }
    this.cache = null;
  }

  getMeta(): VersionMeta {
    return this.readMeta();
  }

  /** Merges remote-only version names and `previous` entries into local version-meta.json. */
  mergeRemoteMeta(remote: VersionMeta): boolean {
    const local = this.readMeta();
    const names = { ...local.names };
    for (const [k, v] of Object.entries(remote.names ?? {})) {
      if (k.startsWith('r:') && typeof v === 'string' && v.trim() && !names[k]) names[k] = v;
    }
    const byKey = new Map<string, VersionMeta['previous'][number]>();
    for (const entry of [...local.previous, ...(remote.previous ?? []).filter((p) => p && p.remote)]) {
      if (!entry?.path) continue;
      const key = `${entry.remote ? 'r' : 'l'}:${normDir(entry.path)}`;
      const prev = byKey.get(key);
      if (!prev || entry.at > prev.at) byKey.set(key, entry);
    }
    const previous = [...byKey.values()].sort((a, b) => b.at - a.at).slice(0, 20);
    const next: VersionMeta = { names, previous };
    if (JSON.stringify(next) === JSON.stringify(local)) return false;
    this.writeMeta(next);
    return true;
  }

  /** The project that is live right now becomes a normal version before another one takes over. */
  rememberLive(ctx: VersionContext): void {
    const dir = ctx.remote?.remoteRoot ?? ctx.projectPath;
    if (!dir) return;
    const m = this.readMeta();
    const remote = !!ctx.remote;
    m.previous = [
      { path: dir, remote, ...(ctx.remote ? { env: ctx.remote.env.environmentId } : {}), at: Date.now() },
      ...m.previous.filter((p) => !(p.remote === remote && normDir(p.path) === normDir(dir))),
    ].slice(0, 20);
    this.writeMeta(m);
  }

  /** Own name for a version (or the live project with CURRENT_VERSION_ID); empty = original name. */
  rename(ctx: VersionContext, id: string, name: string): boolean {
    let key: string | null = null;
    if (id === CURRENT_VERSION_ID) {
      const dir = ctx.remote?.remoteRoot ?? ctx.projectPath;
      if (dir) key = metaKey(!!ctx.remote, dir);
    } else {
      const v = this.find(id);
      if (v) key = metaKey(v.remote, v.projectPath ?? v.location);
    }
    if (!key) return false;
    const m = this.readMeta();
    const clean = name.trim().slice(0, 80);
    if (clean) m.names[key] = clean;
    else delete m.names[key];
    this.writeMeta(m);
    return true;
  }

  async list(ctx: VersionContext, refresh = false): Promise<ProjectVersionList> {
    if (!ctx.projectPath) return { current: null, versions: [] };
    const key = `${ctx.projectPath}|${ctx.remote?.remoteRoot ?? ''}`;
    if (!refresh && this.cache?.key === key && Date.now() - this.cache.at < 5 * 60_000) return this.cache.list;
    const name = ctx.remote ? path.posix.basename(ctx.remote.remoteRoot) : path.basename(ctx.projectPath);
    const stem = stemOf(name);
    const meta = this.readMeta();
    const curDir = ctx.remote?.remoteRoot ?? ctx.projectPath;
    const curLabel = meta.names[metaKey(!!ctx.remote, curDir)];
    const current = { name: curLabel ?? name, location: curDir, ...(curLabel ? { originalName: name } : {}) };
    let error: string | undefined;
    let siblings: ProjectVersion[] = [];
    try {
      siblings = ctx.remote
        ? buildVersions(await scanRemoteSiblings(ctx.remote.env, ctx.remote.remoteRoot, stem), ctx.remote.remoteRoot, stem, true)
        : buildVersions(await scanLocalSiblings(ctx.projectPath, stem), ctx.projectPath, stem, false);
    } catch (err) {
      error = `Versionen auf dem Server nicht lesbar: ${(err as Error).message}`;
      this.log('version scan failed:', (err as Error).message);
    }
    // Former live projects stay selectable (newest first), even outside the scanned folders.
    const sep = ctx.remote ? '/' : path.sep;
    const base = (d: string): string => d.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? d;
    const former = meta.previous.filter(
      (p) =>
        p.remote === !!ctx.remote &&
        (!ctx.remote || !p.env || p.env === ctx.remote.env.environmentId) &&
        normDir(p.path) !== normDir(curDir) &&
        stemOf(base(p.path)) === stem,
    );
    for (const p of former.slice().reverse()) {
      siblings = siblings.filter((v) => normDir(v.projectPath ?? v.location) !== normDir(p.path) && !normDir(v.location).startsWith(normDir(p.path) + sep));
      siblings.unshift({
        id: `${p.remote ? 'r' : 'l'}:project:${p.path}`,
        name: base(p.path),
        location: p.path,
        group: 'version',
        kind: 'project',
        remote: p.remote,
        modifiedAt: p.at,
        projectPath: p.path,
        detail: 'vorher Live',
      });
    }
    for (const v of siblings) {
      const label = meta.names[metaKey(v.remote, v.projectPath ?? v.location)];
      if (label && label !== v.name) {
        v.detail = [v.name, v.detail].filter(Boolean).join(' · ');
        v.name = label;
      }
    }
    const list: ProjectVersionList = { current, versions: siblings, ...(error ? { error } : {}) };
    this.cache = { key, list, at: Date.now() };
    return list;
  }

  find(id: string): ProjectVersion | null {
    return this.cache?.list.versions.find((v) => v.id === id) ?? null;
  }

  private serve(root: string): Promise<{ port: number; close: () => void; basePath: string }> {
    const k = path.resolve(root).toLowerCase();
    let s = this.servers.get(k);
    if (!s) {
      s = serveStatic(root);
      s.catch(() => this.servers.delete(k));
      this.servers.set(k, s);
    }
    return s;
  }

  /** Returns a local URL for a static version (fetching a remote one first). */
  /**
   * Serves a built version locally. `direct` = plain http://localhost URL (for ONE preview): the shared
   * https alias origin is left alone, so the other preview keeps what it shows.
   */
  async openStatic(v: ProjectVersion, ctx: VersionContext, opts: { direct?: boolean } = {}): Promise<OpenVersionResult> {
    let root = v.location;
    if (v.remote) {
      if (!ctx.remote) return { ok: false, error: 'Server-Verbindung fehlt' };
      const local = path.join(this.cacheDir, createHash('sha1').update(`${ctx.remote.env.environmentId}:${v.location}`).digest('hex').slice(0, 12));
      const stamp = path.join(`${local}.json`);
      let fresh = false;
      try {
        fresh = (JSON.parse(readFileSync(stamp, 'utf8')) as { modifiedAt?: number }).modifiedAt === v.modifiedAt && existsSync(path.join(local, 'index.html'));
      } catch {
        /* not cached yet */
      }
      if (!fresh) {
        this.log(`fetching version ${v.location}`);
        await fetchRemoteDir(ctx.remote.env, v.location, local);
        writeFileSync(stamp, JSON.stringify({ location: v.location, modifiedAt: v.modifiedAt }));
        const k = path.resolve(local).toLowerCase();
        const old = this.servers.get(k);
        this.servers.delete(k);
        if (old) {
          void old
            .then((s) => {
              this.served.delete(`http://localhost:${s.port}`);
              s.close();
            })
            .catch(() => undefined);
        }
      }
      root = local;
    }
    const { port, basePath } = await this.serve(root);
    this.served.set(`http://localhost:${port}`, { id: v.id, name: v.name, source: v.location, localRoot: root });
    return { ok: true, kind: 'static', url: opts.direct ? `http://localhost:${port}${basePath}/` : aliasUrl(port, basePath), name: v.name };
  }

  /** Local copy of a remote SOURCE folder (for diffs). Re-fetched when older than two minutes. */
  async fetchSource(remoteDir: string, ctx: VersionContext): Promise<string> {
    if (!ctx.remote) throw new Error('Server-Verbindung fehlt');
    const local = path.join(this.cacheDir, `src-${createHash('sha1').update(`${ctx.remote.env.environmentId}:${remoteDir}`).digest('hex').slice(0, 12)}`);
    const stamp = `${local}.json`;
    let at = 0;
    try {
      at = (JSON.parse(readFileSync(stamp, 'utf8')) as { at?: number }).at ?? 0;
    } catch {
      /* first fetch */
    }
    if (Date.now() - at > 120_000 || !existsSync(local)) {
      await fetchRemoteDir(ctx.remote.env, remoteDir, local);
      writeFileSync(stamp, JSON.stringify({ location: remoteDir, at: Date.now() }));
    }
    return local;
  }

  /** Which version a preview URL belongs to (null = not one of our version servers). */
  describeUrl(url: string): { id: string; name: string; source: string; localRoot: string } | null {
    try {
      const u = new URL(url);
      const origin = `${u.protocol}//${u.hostname === '127.0.0.1' ? 'localhost' : u.hostname}${u.port ? `:${u.port}` : ''}`;
      const alias = isAliasHost(u.hostname) ? aliasTargetPort() : null;
      return this.served.get(alias ? `http://localhost:${alias}` : origin) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Gets the newest static versions ready in the background (fetched once into the local cache,
   * static server listening), so switching to them later takes well under two seconds.
   * Sequential and idle-paced: one at a time, never more than `max`.
   */
  async prewarm(ctx: VersionContext, max = 4): Promise<void> {
    if (this.prewarming) return;
    this.prewarming = true;
    try {
      const list = await this.list(ctx);
      const candidates = list.versions
        .filter((v) => v.kind === 'static' && v.group === 'version')
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .slice(0, max);
      for (const v of candidates) {
        await new Promise((r) => setTimeout(r, 1500));
        const t0 = Date.now();
        const res = await this.openStatic(v, ctx).catch((err: Error) => ({ ok: false as const, error: err.message }));
        if (res.ok) this.log(`version prewarmed: ${v.name} (${Date.now() - t0} ms)`);
      }
    } finally {
      this.prewarming = false;
    }
  }

  dispose(): void {
    for (const s of this.servers.values()) void s.then((x) => x.close()).catch(() => undefined);
    this.servers.clear();
    this.served.clear();
  }
}
