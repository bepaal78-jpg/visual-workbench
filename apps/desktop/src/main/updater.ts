import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { runRemotePython, sshBaseArgs, sshExecutable } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';

/*
 * Self-update over the user's own server (no GitHub, no token):
 *
 *  - `npm run release` (on any of the user's PCs) builds the app and uploads the app code
 *    (`resources/app` as .tar.gz, ~1 MB) plus `latest.json` to `~/.t3-workbench/releases/` on every
 *    SSH server of T3 desktop.
 *  - Every installed Workbench reads that small `latest.json` now and then, downloads a newer
 *    release, checks its SHA-256, unpacks it into `<userData>/updates/<version>`
 *    and marks it active. The boot loader (boot.mjs) starts the newest valid version on the next
 *    start; if it fails to start twice it falls back to the previous one.
 *  - The server only stores files and serves them on request: nothing is built or run there.
 */

export const RELEASE_DIR = '~/.t3-workbench/releases';
/** Public releases: every GitHub release carries `latest.json` + `workbench-<version>.tar.gz`. */
export const GITHUB_REPO = process.env['WB_UPDATE_REPO'] || 'bepaal78-jpg/visual-workbench';
const githubAsset = (tag: string, file: string): string =>
  tag === 'latest' ? `https://github.com/${GITHUB_REPO}/releases/latest/download/${file}` : `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${file}`;
const MAX_BYTES = 64 * 1024 * 1024;

export interface ReleaseManifest {
  version: string;
  file: string;
  sha256: string;
  size: number;
  publishedAt?: string;
  notes?: string;
}

export type UpdateStatus = 'off' | 'idle' | 'checking' | 'downloading' | 'installing' | 'ready' | 'restarting' | 'uptodate' | 'error';

export interface UpdateState {
  status: UpdateStatus;
  current: string;
  latest?: string;
  message: string;
  checkedAt?: string;
  /** Download progress 0…1 while downloading. */
  progress?: number;
  /** Set once after the first start of a new version: the version it came from. */
  updatedFrom?: string;
}

/** "1.2.3" vs "1.2.0" → 1 / 0 / -1. Invalid versions count as 0.0.0. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v).trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x[i]! > y[i]!) return 1;
    if (x[i]! < y[i]!) return -1;
  }
  return 0;
}

/** Validates a manifest from the server; anything unexpected is rejected. */
export function parseManifest(raw: unknown): ReleaseManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const version = typeof m['version'] === 'string' ? m['version'] : '';
  const file = typeof m['file'] === 'string' ? m['file'] : '';
  const sha256 = typeof m['sha256'] === 'string' ? m['sha256'].toLowerCase() : '';
  const size = Number(m['size']);
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) return null;
  if (file !== `workbench-${version}.tar.gz`) return null;
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!Number.isInteger(size) || size <= 0 || size > MAX_BYTES) return null;
  return {
    version,
    file,
    sha256,
    size,
    publishedAt: typeof m['publishedAt'] === 'string' ? m['publishedAt'] : undefined,
    notes: typeof m['notes'] === 'string' ? m['notes'].slice(0, 500) : undefined,
  };
}

const READ_MANIFEST_PY = String.raw`
import json, os
p = os.path.expanduser('~/.t3-workbench/releases/latest.json')
try:
    with open(p) as f:
        print(json.dumps(json.load(f)))
except Exception:
    print('null')
`;

/** Reads a file from the server through ssh (`cat`), capped at maxBytes. remotePath is put into the shell as is (quote it unless it needs ~). */
export function fetchRemoteFile(env: SshEnvironment, remotePath: string, maxBytes: number, timeoutMs: number, onProgress?: (bytes: number) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(sshExecutable(), [...sshBaseArgs(env), `cat ${remotePath}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let total = 0;
    let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      total += d.length;
      if (total > maxBytes) child.kill();
      else {
        chunks.push(d);
        onProgress?.(total);
      }
    });
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (total > maxBytes) reject(new Error('Datei größer als angekündigt'));
      else if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(err.trim().split(/\r?\n/).pop() || `ssh beendet mit Code ${code}`));
    });
  });
}

/** Downloads over https (redirects followed), capped at maxBytes. */
async function fetchHttps(url: string, maxBytes: number, timeoutMs: number, onProgress?: (bytes: number) => void): Promise<Buffer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'user-agent': 'visual-workbench-updater', 'cache-control': 'no-cache' } });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        ctrl.abort();
        throw new Error('Datei größer als angekündigt');
      }
      chunks.push(Buffer.from(value));
      onProgress?.(total);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}

type UpdateSource = { kind: 'ssh'; env: SshEnvironment; label: string } | { kind: 'github'; label: string };

function extractTarGz(archive: string, dest: string): Promise<void> {
  const tar = process.platform === 'win32' ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  return new Promise((resolve, reject) => {
    const child = spawn(tar, ['-xzf', archive, '-C', dest], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `tar beendet mit Code ${code}`))));
  });
}

export interface UpdaterOptions {
  /** Version that is running right now. */
  currentVersion: string;
  /** Updates only for the packaged app on Windows. */
  enabled: boolean;
  /** `<userData>/updates` – must match boot.mjs. */
  updatesDir: string;
  /** Folder of the running version (kept when cleaning up). */
  runningRoot: string;
  listEnvironments: () => Promise<SshEnvironment[]>;
  /** Also look for releases on GitHub (default true). */
  github?: boolean;
  onChange: (state: UpdateState) => void;
  log: (...a: unknown[]) => void;
}

export class Updater {
  private status: UpdateStatus;
  private latest: string | undefined;
  private message = '';
  private checkedAt: string | undefined;
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  private firstTimer: NodeJS.Timeout | null = null;

  private progress: number | undefined;
  private updatedFrom: string | undefined;
  private githubCheckedAt = 0;
  /** Newest manifest GitHub reported (kept between throttled checks). */
  private githubManifest: ReleaseManifest | null = null;

  constructor(private readonly opts: UpdaterOptions) {
    this.status = opts.enabled ? 'idle' : 'off';
    // First start of a new version → the window greets it once ("Auf Version x aktualisiert").
    if (opts.enabled) {
      const marker = path.join(opts.updatesDir, 'last-run.json');
      try {
        const prev = (JSON.parse(readFileSync(marker, 'utf8')) as { version?: string }).version;
        if (prev && compareVersions(opts.currentVersion, prev) > 0) this.updatedFrom = prev;
      } catch {
        /* first run */
      }
      void fsp
        .mkdir(opts.updatesDir, { recursive: true })
        .then(() => fsp.writeFile(marker, JSON.stringify({ version: opts.currentVersion })))
        .catch(() => undefined);
    }
    if (!opts.enabled) this.message = 'Automatische Updates gibt es nur in der gepackten App.';
    const staged = this.stagedVersion();
    if (opts.enabled && staged && compareVersions(staged, opts.currentVersion) > 0) {
      this.status = 'ready';
      this.latest = staged;
      this.message = `Version ${staged} ist bereit – startet beim nächsten Neustart.`;
    }
  }

  state(): UpdateState {
    return {
      status: this.status,
      current: this.opts.currentVersion,
      latest: this.latest,
      message: this.message,
      checkedAt: this.checkedAt,
      ...(this.status === 'downloading' && this.progress !== undefined ? { progress: this.progress } : {}),
      ...(this.updatedFrom ? { updatedFrom: this.updatedFrom } : {}),
    };
  }

  start(): void {
    if (!this.opts.enabled || this.timer) return;
    this.firstTimer = setTimeout(() => void this.check(), 10_000);
    // A tiny manifest read every 2 minutes – keeps PC and Laptop in lockstep quickly.
    this.timer = setInterval(() => void this.check(), 2 * 60_000);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = null;
    this.firstTimer = null;
  }

  /** The greeting was shown: not again on later state updates. */
  ackUpdated(): void {
    this.updatedFrom = undefined;
  }

  /** The user clicked "restart": the window shows the install animation until the app exits. */
  markRestarting(): void {
    this.set('restarting', `Version ${this.latest ?? ''} wird installiert – Workbench startet neu …`);
  }

  private set(status: UpdateStatus, message: string): void {
    this.status = status;
    this.message = message;
    this.opts.onChange(this.state());
  }

  /** A version boot.mjs gave up on (did not start twice). */
  private badVersion(): string | null {
    try {
      const bad = JSON.parse(readFileSync(path.join(this.opts.updatesDir, 'bad.json'), 'utf8')) as { version?: string };
      return typeof bad.version === 'string' ? bad.version : null;
    } catch {
      return null;
    }
  }

  private stagedVersion(): string | null {
    try {
      const active = JSON.parse(readFileSync(path.join(this.opts.updatesDir, 'active.json'), 'utf8')) as { version?: string; dir?: string };
      if (typeof active.version !== 'string' || typeof active.dir !== 'string') return null;
      if (active.version === this.badVersion()) return null;
      if (!existsSync(path.join(this.opts.updatesDir, active.dir, 'dist-electron', 'main', 'index.js'))) return null;
      return active.version;
    } catch {
      return null;
    }
  }

  async check(manual = false): Promise<UpdateState> {
    if (!this.opts.enabled || this.busy || this.status === 'restarting') return this.state();
    this.busy = true;
    try {
      // A staged update stays "ready" (button visible) while the background check runs.
      if (this.status !== 'ready') this.set('checking', 'Suche nach Updates …');
      const envs = await this.opts.listEnvironments().catch(() => [] as SshEnvironment[]);
      let best = null as { source: UpdateSource; manifest: ReleaseManifest } | null;
      const consider = (source: UpdateSource, manifest: ReleaseManifest | null): void => {
        if (manifest && (!best || compareVersions(manifest.version, best.manifest.version) > 0)) best = { source, manifest };
      };
      const checks: Promise<void>[] = envs.map(async (env) => {
        try {
          const out = (await runRemotePython(env, READ_MANIFEST_PY, [], 20_000)).trim().split(/\r?\n/).pop() ?? 'null';
          consider({ kind: 'ssh', env, label: env.label }, parseManifest(JSON.parse(out)));
        } catch (err) {
          this.opts.log(`update check on ${env.label} failed:`, (err as Error).message);
        }
      });
      // GitHub at most every 10 minutes in the background (manual checks always).
      if (this.opts.github !== false && (manual || Date.now() - this.githubCheckedAt > 10 * 60_000)) {
        this.githubCheckedAt = Date.now();
        checks.push(
          (async () => {
            try {
              const raw = await fetchHttps(githubAsset('latest', 'latest.json'), 64 * 1024, 20_000);
              this.githubManifest = parseManifest(JSON.parse(raw.toString('utf8')));
            } catch (err) {
              this.opts.log('update check on GitHub failed:', (err as Error).message);
            }
          })(),
        );
      }
      await Promise.all(checks);
      if (this.opts.github !== false) consider({ kind: 'github', label: 'GitHub' }, this.githubManifest);
      this.checkedAt = new Date().toISOString();
      if (!best || compareVersions(best.manifest.version, this.opts.currentVersion) <= 0) {
        this.latest = undefined;
        this.set('uptodate', `Workbench ist aktuell (Version ${this.opts.currentVersion}).`);
        return this.state();
      }
      const { source, manifest } = best;
      this.latest = manifest.version;
      if (manifest.version === this.badVersion()) {
        this.set('error', `Version ${manifest.version} ist auf diesem Gerät nicht gestartet – warte auf eine neuere.`);
        return this.state();
      }
      if (this.stagedVersion() === manifest.version) {
        this.set('ready', `Version ${manifest.version} ist bereit – startet beim nächsten Neustart.`);
        return this.state();
      }
      this.progress = 0;
      this.set('downloading', `Lade Version ${manifest.version} …`);
      let shown = 0;
      const onProgress = (bytes: number): void => {
        const p = Math.min(1, bytes / manifest.size);
        if (p - shown < 0.04 && p < 1) return; // ≤ 25 window updates per download
        shown = p;
        this.progress = p;
        this.set('downloading', `Lade Version ${manifest.version} … ${Math.round(p * 100)} %`);
      };
      const data =
        source.kind === 'ssh'
          ? await fetchRemoteFile(source.env, `${RELEASE_DIR}/${manifest.file}`, manifest.size, 5 * 60_000, onProgress)
          : await fetchHttps(githubAsset(`v${manifest.version}`, manifest.file), manifest.size, 5 * 60_000, onProgress);
      const sum = createHash('sha256').update(data).digest('hex');
      if (data.length !== manifest.size || sum !== manifest.sha256) throw new Error('Prüfsumme stimmt nicht – Download verworfen');
      this.progress = undefined;
      this.set('installing', `Version ${manifest.version} wird vorbereitet …`);
      await this.stage(manifest, data);
      this.set('ready', `Version ${manifest.version} ist bereit – startet beim nächsten Neustart.`);
      this.opts.log(`update ${manifest.version} staged from ${source.label}`);
    } catch (err) {
      this.set('error', `Update fehlgeschlagen: ${(err as Error).message}`);
    } finally {
      this.busy = false;
    }
    return this.state();
  }

  /** Unpacks next to the running version – every file operation async, the window never waits. */
  private async stage(manifest: ReleaseManifest, data: Buffer): Promise<void> {
    const dir = this.opts.updatesDir;
    await fsp.mkdir(dir, { recursive: true });
    const name = manifest.version;
    const tmpDir = path.join(dir, `${name}.part`);
    const archive = path.join(dir, `${name}.tar.gz`);
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(archive, data);
    try {
      await extractTarGz(archive, tmpDir);
    } finally {
      await fsp.rm(archive, { force: true }).catch(() => undefined);
    }
    const pkg = JSON.parse(await fsp.readFile(path.join(tmpDir, 'package.json'), 'utf8')) as { version?: string };
    const entry = await fsp.access(path.join(tmpDir, 'dist-electron', 'main', 'index.js')).then(() => true, () => false);
    if (pkg.version !== manifest.version || !entry) {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error('Update-Paket ist unvollständig');
    }
    const finalDir = path.join(dir, name);
    if (path.resolve(finalDir) !== path.resolve(this.opts.runningRoot)) await fsp.rm(finalDir, { recursive: true, force: true });
    await fsp.rename(tmpDir, finalDir);
    await fsp.writeFile(path.join(dir, 'active.json.tmp'), JSON.stringify({ version: name, dir: name }, null, 2));
    await fsp.rename(path.join(dir, 'active.json.tmp'), path.join(dir, 'active.json'));
    // Old versions: keep the running one and the new one. In the background.
    for (const entry of await fsp.readdir(dir)) {
      const p = path.join(dir, entry);
      if (!/^\d+\.\d+\.\d+(\.part)?$/.test(entry) || entry === name || path.resolve(p) === path.resolve(this.opts.runningRoot)) continue;
      void fsp.rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
