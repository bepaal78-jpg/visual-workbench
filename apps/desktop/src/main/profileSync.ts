import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UIAnnotation, WorkbenchConfig } from '@visual-workbench/core';
import { runRemotePython } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';
import type { VersionMeta } from './versions.js';

/**
 * Keeps PC and Laptop in sync through the user's SSH server (`~/.t3-workbench/sync/`):
 *  - which remote project & T3 thread is currently active (`active.json`, keyed by canonical server path);
 *  - per-project markings (`annotations`, `deleted`, `counters`) merged last-write-wins per `updatedAt`;
 *  - per-project UI/preview configuration (`activeDesktopPresetId`, `activeMobileProfileId`, layout, dark mode, …);
 *  - `version-meta.json` (custom version names and recently switched live versions).
 */

export const SYNC_DIR = '~/.t3-workbench/sync';

const PORTABLE_CONFIG_KEYS = [
  'framework',
  'layoutMode',
  'standardViewportTab',
  'activeDesktopPresetId',
  'activeMobileProfileId',
  'mobileOrientation',
  'mobileBridgeMode',
  'routeSync',
  'showSafeAreas',
  'showVirtualKeyboard',
  'darkModePreview',
  'desktopPreviewMode',
  'remoteDevServerOn',
  'projectFollowMode',
  'autoStartDevServer',
  'mirrorCleanupDays',
  'hotkeys',
  'desktopUrl',
  'mobileUrl',
  'previewState',
] as const;

export interface SyncedCounters {
  D: number;
  M: number;
  AI: number;
}

export interface SyncedActiveSession {
  version: 1;
  environmentId: string;
  remotePath: string;
  threadId: string | null;
  updatedAt: number;
  updatedBy: string;
}

export interface SyncedProjectDoc {
  version: 1;
  remotePath: string;
  environmentId: string;
  updatedAt: number;
  updatedBy: string;
  configUpdatedAt: number;
  config: Partial<WorkbenchConfig>;
  annotations: UIAnnotation[];
  deleted: Record<string, number>;
  counters: SyncedCounters;
}

export interface SyncedVersionMetaDoc {
  updatedAt: number;
  updatedBy: string;
  meta: VersionMeta;
}

export function normalizeRemotePath(remotePath: string): string {
  return remotePath.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function projectSyncKey(remotePath: string): string {
  return createHash('sha256').update(normalizeRemotePath(remotePath)).digest('hex').slice(0, 16);
}

export function extractSyncConfig(cfg: Partial<WorkbenchConfig>): Partial<WorkbenchConfig> {
  const out: Record<string, unknown> = {};
  for (const k of PORTABLE_CONFIG_KEYS) {
    const v = cfg[k];
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<WorkbenchConfig>;
}

function annotationTimestamp(a: UIAnnotation): number {
  const u = Date.parse(a.updatedAt);
  if (Number.isFinite(u)) return u;
  const c = Date.parse(a.createdAt);
  return Number.isFinite(c) ? c : 0;
}

function maxCountersFrom(annotations: UIAnnotation[], a: SyncedCounters, b?: SyncedCounters): SyncedCounters {
  const out: SyncedCounters = {
    D: Math.max(a.D ?? 0, b?.D ?? 0),
    M: Math.max(a.M ?? 0, b?.M ?? 0),
    AI: Math.max(a.AI ?? 0, b?.AI ?? 0),
  };
  for (const item of annotations) {
    const m = /^(D|M|AI-)(\d+)$/.exec(item.id);
    if (!m) continue;
    const key = m[1] === 'AI-' ? 'AI' : (m[1] as 'D' | 'M');
    out[key] = Math.max(out[key], Number(m[2]));
  }
  return out;
}

/** Deterministic last-write-wins merge of two project sync documents. */
export function mergeSyncedProject(
  local: SyncedProjectDoc,
  remote: SyncedProjectDoc | null,
): { merged: SyncedProjectDoc; changedLocal: boolean; changedRemote: boolean } {
  if (!remote) {
    return { merged: local, changedLocal: false, changedRemote: true };
  }
  const cutoff = Date.now() - 30 * 86_400_000;
  const deleted: Record<string, number> = {};
  for (const [id, ts] of [...Object.entries(local.deleted ?? {}), ...Object.entries(remote.deleted ?? {})]) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff) {
      deleted[id] = Math.max(deleted[id] ?? 0, ts);
    }
  }

  const byId = new Map<string, UIAnnotation>();
  for (const a of local.annotations ?? []) {
    if (a && typeof a.id === 'string') byId.set(a.id, a);
  }
  for (const r of remote.annotations ?? []) {
    if (!r || typeof r.id !== 'string') continue;
    const prev = byId.get(r.id);
    if (!prev || annotationTimestamp(r) > annotationTimestamp(prev)) {
      byId.set(r.id, r);
    }
  }

  const annotations = [...byId.values()]
    .filter((a) => {
      const delAt = deleted[a.id];
      return delAt === undefined || annotationTimestamp(a) > delAt;
    })
    .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.id.localeCompare(b.id));

  const counters = maxCountersFrom(annotations, local.counters, remote.counters);
  const useRemoteConfig = (remote.configUpdatedAt ?? 0) > (local.configUpdatedAt ?? 0);
  const config = extractSyncConfig(useRemoteConfig ? remote.config ?? {} : local.config ?? {});
  const configUpdatedAt = Math.max(local.configUpdatedAt ?? 0, remote.configUpdatedAt ?? 0);

  const sameList = (a: UIAnnotation[], b: UIAnnotation[]): boolean => JSON.stringify(a) === JSON.stringify(b);
  const sameObj = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

  const changedLocal =
    !sameList(annotations, local.annotations ?? []) ||
    !sameObj(deleted, local.deleted ?? {}) ||
    !sameObj(counters, local.counters) ||
    configUpdatedAt > (local.configUpdatedAt ?? 0);

  const changedRemote =
    !sameList(annotations, remote.annotations ?? []) ||
    !sameObj(deleted, remote.deleted ?? {}) ||
    !sameObj(counters, remote.counters) ||
    configUpdatedAt > (remote.configUpdatedAt ?? 0);

  const merged: SyncedProjectDoc = {
    version: 1,
    remotePath: local.remotePath,
    environmentId: local.environmentId || remote.environmentId,
    updatedAt: Math.max(local.updatedAt ?? 0, remote.updatedAt ?? 0, changedRemote ? Date.now() : 0),
    updatedBy: changedRemote ? local.updatedBy : remote.updatedBy,
    configUpdatedAt,
    config,
    annotations,
    deleted,
    counters,
  };
  return { merged, changedLocal, changedRemote };
}

export function deviceIdFor(userDataDir: string): string {
  const file = path.join(userDataDir, 'device-id');
  try {
    const existing = readFileSync(file, 'utf8').trim();
    if (/^[a-zA-Z0-9._-]{4,80}$/.test(existing)) return existing;
  } catch {
    /* create new */
  }
  const host = os.hostname().replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24) || 'device';
  const id = `${host}-${randomBytes(4).toString('hex')}`;
  try {
    mkdirSync(userDataDir, { recursive: true });
    writeFileSync(file, id, 'utf8');
  } catch {
    /* non-fatal */
  }
  return id;
}

const STAT_PY = String.raw`
import json, os, sys
d = os.path.expanduser('~/.t3-workbench/sync')
key = sys.argv[1]
wkey = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else key
def mt(p):
    try:
        return int(os.stat(os.path.join(d, p)).st_mtime_ns)
    except Exception:
        return 0
print(json.dumps({
    'active': mt('active.json'),
    'project': mt(os.path.join('projects', key + '.json')) if key else 0,
    'versionMeta': mt('version-meta.json'),
    'whiteboard': mt(os.path.join('whiteboards', wkey + '.json')) if wkey else 0,
    'whiteboardAi': mt(os.path.join('whiteboards', wkey + '__ai.json')) if wkey else 0,
}))
`;

/** Long-lived: prints the STAT line whenever one of the watched sync files changes (0.4 s check, heartbeat 20 s). */
const WATCH_PY = String.raw`
import json, os, sys, time
d = os.path.expanduser('~/.t3-workbench/sync')
key = sys.argv[1]
wkey = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else key
def mt(p):
    try:
        return int(os.stat(os.path.join(d, p)).st_mtime_ns)
    except Exception:
        return 0
last = None
beat = 0
while True:
    cur = json.dumps({
        'active': mt('active.json'),
        'project': mt(os.path.join('projects', key + '.json')) if key else 0,
        'versionMeta': mt('version-meta.json'),
        'whiteboard': mt(os.path.join('whiteboards', wkey + '.json')) if wkey else 0,
        'whiteboardAi': mt(os.path.join('whiteboards', wkey + '__ai.json')) if wkey else 0,
    }, sort_keys=True)
    now = time.time()
    if cur != last or now - beat > 20:
        try:
            sys.stdout.write(cur + '\n')
            sys.stdout.flush()
        except BrokenPipeError:
            sys.exit(0)
        last = cur
        beat = now
    time.sleep(0.4)
`;

const READ_PY = String.raw`
import json, os, sys
d = os.path.expanduser('~/.t3-workbench/sync')
key = sys.argv[1]
wkey = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else key
def rd(p):
    try:
        with open(os.path.join(d, p), 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None
print(json.dumps({
    'active': rd('active.json'),
    'project': rd(os.path.join('projects', key + '.json')) if key else None,
    'versionMeta': rd('version-meta.json'),
    'whiteboard': rd(os.path.join('whiteboards', wkey + '.json')) if wkey else None,
    'whiteboardAi': rd(os.path.join('whiteboards', wkey + '__ai.json')) if wkey else None,
}))
`;

const WRITE_PY = String.raw`
import json, os, sys
d = os.path.expanduser('~/.t3-workbench/sync')
os.makedirs(os.path.join(d, 'projects'), exist_ok=True)
os.makedirs(os.path.join(d, 'whiteboards'), exist_ok=True)
payload = json.loads(sys.stdin.read())
def wr(rel, data):
    target = os.path.join(d, rel)
    tmp = target + f'.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, target)
if payload.get('active') is not None:
    wr('active.json', payload['active'])
if payload.get('project') is not None and payload.get('projectKey'):
    wr(os.path.join('projects', payload['projectKey'] + '.json'), payload['project'])
if payload.get('versionMeta') is not None:
    wr('version-meta.json', payload['versionMeta'])
wkey = payload.get('whiteboardKey') or payload.get('projectKey')
if payload.get('whiteboard') is not None and wkey:
    wr(os.path.join('whiteboards', wkey + '.json'), payload['whiteboard'])
if payload.get('whiteboardAi') is not None and wkey:
    wr(os.path.join('whiteboards', wkey + '__ai.json'), payload['whiteboardAi'])
print('ok')
`;

export interface ProfileSyncDeps {
  userDataDir: string;
  listEnvironments: () => Promise<SshEnvironment[]>;
  getActiveEnv: () => SshEnvironment | null;
  getRemoteProject: () => { environmentId: string; remotePath: string } | null;
  getLocalProjectDoc: () => {
    config: WorkbenchConfig;
    configUpdatedAt: number;
    annotations: UIAnnotation[];
    deleted: Record<string, number>;
    counters: SyncedCounters;
  } | null;
  getShownThread: () => { threadId: string; environmentId: string } | null;
  getVersionMeta: () => VersionMeta;
  applyProjectDoc: (doc: SyncedProjectDoc) => void;
  applyVersionMeta: (meta: VersionMeta) => void;
  /** `syncEnvironmentId`: the server the sync data was read from (fallback when `environmentId` is unknown here). */
  switchToRemoteProject: (environmentId: string, remotePath: string, syncEnvironmentId: string) => Promise<void>;
  switchToThread: (threadId: string, environmentId: string) => void;
  /**
   * Merge the server copy of the project's whiteboard into the local one (remote may be null) and
   * return the board to upload when the server copy is behind (null = nothing to push).
   */
  syncWhiteboard?: (projectKey: string, remote: unknown | null) => unknown | null;
  /** Board key of a project (project groups share one board); default projectSyncKey(remotePath). */
  whiteboardKeyFor?: (remotePath: string) => string;
  log: (...args: unknown[]) => void;
}

interface SyncCursor {
  lastAppliedActiveAt: number;
  lastAppliedVersionMetaAt: number;
}

/** Background SSH profile & project sync between PC and Laptop. */
export class ProfileSync {
  private readonly deviceId: string;
  private readonly cursorFile: string;
  private cursor: SyncCursor = { lastAppliedActiveAt: 0, lastAppliedVersionMetaAt: 0 };
  private lastMtimes: { active: number; project: number; versionMeta: number; whiteboard: number; whiteboardAi: number } = {
    active: -1,
    project: -1,
    versionMeta: -1,
    whiteboard: -1,
    whiteboardAi: -1,
  };
  private pushWanted = false;
  private activeSessionDirty = false;
  private metaDirty = false;
  private pushTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private running = false;
  private applyingRemote = false;
  private disposed = false;
  private lastPullAt = 0;
  /** A sync was requested while one was running: run again right after. */
  private rerun = false;
  private watch: { child: import('node:child_process').ChildProcess; sig: string; lastLineAt: number } | null = null;
  private watchRetry: NodeJS.Timeout | null = null;
  private watchFailures = 0;

  constructor(private readonly deps: ProfileSyncDeps) {
    this.deviceId = deviceIdFor(deps.userDataDir);
    this.cursorFile = path.join(deps.userDataDir, 'sync-cursor.json');
    try {
      const c = JSON.parse(readFileSync(this.cursorFile, 'utf8')) as Partial<SyncCursor>;
      this.cursor = {
        lastAppliedActiveAt: typeof c.lastAppliedActiveAt === 'number' ? c.lastAppliedActiveAt : 0,
        lastAppliedVersionMetaAt: typeof c.lastAppliedVersionMetaAt === 'number' ? c.lastAppliedVersionMetaAt : 0,
      };
    } catch {
      /* first run */
    }
  }

  start(): void {
    if (this.disposed || this.pollTimer) return;
    this.startTimer = setTimeout(() => void this.syncNow(), 2_000);
    this.startTimer.unref?.();
    // Fallback only: while the live watch is connected, changes of the other device arrive within ~0.5 s.
    this.pollTimer = setInterval(() => {
      if (!this.pushWanted && this.watch && Date.now() - this.watch.lastLineAt < 45_000) return;
      void this.syncNow();
    }, 30_000);
    this.pollTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.startTimer = null;
    this.pushTimer = null;
    this.pollTimer = null;
    this.stopWatch();
  }

  private stopWatch(): void {
    if (this.watchRetry) clearTimeout(this.watchRetry);
    this.watchRetry = null;
    const w = this.watch;
    this.watch = null;
    if (w && w.child.exitCode === null) {
      try {
        w.child.kill();
      } catch {
        /* gone */
      }
    }
  }

  /** Keeps one sleeping SSH stream that reports changes of this project's sync files at once. */
  private async ensureWatch(env: SshEnvironment, key: string, wkey: string): Promise<void> {
    const sig = `${env.environmentId}|${key}|${wkey}`;
    if (this.disposed || this.watch?.sig === sig) return;
    this.stopWatch();
    const { spawn } = await import('node:child_process');
    const { shQuote, sshBaseArgs, sshExecutable } = await import('./remoteMirror.js');
    if (this.disposed || this.watch) return;
    const b64 = Buffer.from(WATCH_PY, 'utf8').toString('base64');
    const remoteCmd = `python3 -u -c ${shQuote(`import base64;exec(base64.b64decode("${b64}"))`)} ${shQuote(key)} ${shQuote(wkey)}`;
    const child = spawn(sshExecutable(), [...sshBaseArgs(env), remoteCmd], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin?.on('error', () => undefined);
    const w = { child, sig, lastLineAt: Date.now() };
    this.watch = w;
    const startedAt = Date.now();
    let buf = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || this.watch !== w) continue;
        w.lastLineAt = Date.now();
        this.watchFailures = 0;
        try {
          const mt = JSON.parse(line) as Partial<ProfileSync['lastMtimes']>;
          const m = this.lastMtimes;
          if (
            (mt.active ?? 0) !== m.active ||
            (mt.project ?? 0) !== m.project ||
            (mt.versionMeta ?? 0) !== m.versionMeta ||
            (mt.whiteboard ?? 0) !== m.whiteboard ||
            (mt.whiteboardAi ?? 0) !== m.whiteboardAi
          ) {
            void this.syncNow();
          }
        } catch {
          /* ignore garbage */
        }
      }
    });
    child.on('error', () => undefined);
    child.on('exit', () => {
      if (this.watch !== w) return;
      this.watch = null;
      if (this.disposed) return;
      if (Date.now() - startedAt < 10_000) this.watchFailures++;
      const delay = Math.min(60_000, 2_000 * 2 ** Math.min(this.watchFailures, 5));
      this.watchRetry = setTimeout(() => {
        this.watchRetry = null;
        void this.ensureWatch(env, key, wkey).catch(() => undefined);
      }, delay);
      this.watchRetry.unref?.();
    });
  }

  isApplyingRemote(): boolean {
    return this.applyingRemote;
  }

  /** Call after the user changed project, thread, annotations, config or version metadata locally. */
  schedulePush(opts: { activeSession?: boolean; versionMeta?: boolean; urgent?: boolean } = {}): void {
    if (this.disposed || this.applyingRemote) return;
    this.pushWanted = true;
    if (opts.activeSession) this.activeSessionDirty = true;
    if (opts.versionMeta) this.metaDirty = true;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.syncNow();
    }, opts.urgent ? 400 : 1_200);
    this.pushTimer.unref?.();
  }

  onWindowFocus(): void {
    if (this.disposed || Date.now() - this.lastPullAt < 2_500) return;
    void this.syncNow();
  }

  private saveCursor(): void {
    try {
      writeFileSync(this.cursorFile, JSON.stringify(this.cursor), 'utf8');
    } catch {
      /* best effort */
    }
  }

  private async pickEnv(): Promise<SshEnvironment | null> {
    const active = this.deps.getActiveEnv();
    if (active) return active;
    const list = await this.deps.listEnvironments().catch(() => []);
    return list[0] ?? null;
  }

  private boardKey(remotePath: string): string {
    try {
      return this.deps.whiteboardKeyFor?.(remotePath) || projectSyncKey(remotePath);
    } catch {
      return projectSyncKey(remotePath);
    }
  }

  async syncNow(): Promise<void> {
    if (this.disposed) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    this.lastPullAt = Date.now();
    try {
      const env = await this.pickEnv();
      if (!env) return;
      const remoteProj = this.deps.getRemoteProject();
      const key = remoteProj ? projectSyncKey(remoteProj.remotePath) : '';
      const wkey = remoteProj ? this.boardKey(remoteProj.remotePath) : '';

      const wantsPush = this.pushWanted;
      if (!wantsPush) {
        const statOut = (await runRemotePython(env, STAT_PY, [key, wkey], 10_000)).trim();
        const mt = JSON.parse(statOut || '{}') as { active?: number; project?: number; versionMeta?: number; whiteboard?: number; whiteboardAi?: number };
        if (
          mt.active === this.lastMtimes.active &&
          mt.project === this.lastMtimes.project &&
          mt.versionMeta === this.lastMtimes.versionMeta &&
          (mt.whiteboard ?? 0) === this.lastMtimes.whiteboard &&
          (mt.whiteboardAi ?? 0) === this.lastMtimes.whiteboardAi
        ) {
          return;
        }
      }

      const raw = (await runRemotePython(env, READ_PY, [key, wkey], 15_000)).trim();
      const state = JSON.parse(raw || '{}') as {
        active?: SyncedActiveSession | null;
        project?: SyncedProjectDoc | null;
        versionMeta?: SyncedVersionMetaDoc | null;
        whiteboard?: unknown | null;
        whiteboardAi?: unknown | null;
      };

      // 1) Active session switch (if another device updated it more recently).
      const remoteActive = state.active ?? null;
      if (
        remoteActive &&
        remoteActive.updatedBy !== this.deviceId &&
        remoteActive.updatedAt > this.cursor.lastAppliedActiveAt
      ) {
        this.cursor.lastAppliedActiveAt = remoteActive.updatedAt;
        this.saveCursor();
        this.applyingRemote = true;
        try {
          if (
            remoteActive.remotePath &&
            normalizeRemotePath(remoteActive.remotePath) !== normalizeRemotePath(remoteProj?.remotePath ?? '')
          ) {
            this.deps.log(`profile sync: switching to ${remoteActive.remotePath} from ${remoteActive.updatedBy}`);
            await this.deps.switchToRemoteProject(remoteActive.environmentId || env.environmentId, remoteActive.remotePath, env.environmentId);
          }
          const shown = this.deps.getShownThread();
          if (remoteActive.threadId && remoteActive.threadId !== shown?.threadId) {
            this.deps.switchToThread(remoteActive.threadId, remoteActive.environmentId || env.environmentId);
          }
        } finally {
          this.applyingRemote = false;
        }
      }

      // 2) Version meta merge.
      const remoteMetaDoc = state.versionMeta ?? null;
      if (remoteMetaDoc?.meta && remoteMetaDoc.updatedAt > this.cursor.lastAppliedVersionMetaAt) {
        this.cursor.lastAppliedVersionMetaAt = remoteMetaDoc.updatedAt;
        this.saveCursor();
        this.applyingRemote = true;
        try {
          this.deps.applyVersionMeta(remoteMetaDoc.meta);
        } finally {
          this.applyingRemote = false;
        }
      }

      // 3) Re-read active remote project (in case step 1 switched projects) & merge annotations + config.
      const curProj = this.deps.getRemoteProject();
      const curKey = curProj ? projectSyncKey(curProj.remotePath) : '';
      let remoteProjDoc = curKey === key ? (state.project ?? null) : null;
      const curWkey = curProj ? this.boardKey(curProj.remotePath) : '';
      let remoteWhiteboard: unknown | null = curKey === key && curWkey === wkey ? (state.whiteboard ?? null) : null;
      let remoteWhiteboardAi: unknown | null = curKey === key && curWkey === wkey ? (state.whiteboardAi ?? null) : null;
      if (curProj && (curKey !== key || curWkey !== wkey)) {
        const raw2 = (await runRemotePython(env, READ_PY, [curKey, curWkey], 15_000)).trim();
        const state2 = JSON.parse(raw2 || '{}') as { project?: SyncedProjectDoc | null; whiteboard?: unknown | null; whiteboardAi?: unknown | null };
        remoteProjDoc = state2.project ?? null;
        remoteWhiteboard = state2.whiteboard ?? null;
        remoteWhiteboardAi = state2.whiteboardAi ?? null;
      }
      let writeWhiteboard: unknown | null = null;
      let writeWhiteboardAi: unknown | null = null;
      if (curProj && curKey && this.deps.syncWhiteboard) {
        this.applyingRemote = true;
        try {
          writeWhiteboard = this.deps.syncWhiteboard(curWkey, remoteWhiteboard);
          writeWhiteboardAi = this.deps.syncWhiteboard(`${curWkey}__ai`, remoteWhiteboardAi);
        } catch (err) {
          this.deps.log('whiteboard sync failed:', (err as Error).message);
        } finally {
          this.applyingRemote = false;
        }
      }

      let writeActive: SyncedActiveSession | null = null;
      let writeProj: SyncedProjectDoc | null = null;
      let writeMeta: SyncedVersionMetaDoc | null = null;

      if (curProj) {
        const localData = this.deps.getLocalProjectDoc();
        if (localData) {
          const localDoc: SyncedProjectDoc = {
            version: 1,
            remotePath: normalizeRemotePath(curProj.remotePath),
            environmentId: curProj.environmentId,
            updatedAt: Date.now(),
            updatedBy: this.deviceId,
            configUpdatedAt: localData.configUpdatedAt,
            config: extractSyncConfig(localData.config),
            annotations: localData.annotations,
            deleted: localData.deleted,
            counters: localData.counters,
          };
          const { merged, changedLocal, changedRemote } = mergeSyncedProject(localDoc, remoteProjDoc);
          if (changedLocal) {
            this.applyingRemote = true;
            try {
              this.deps.applyProjectDoc(merged);
            } finally {
              this.applyingRemote = false;
            }
          }
          if (changedRemote || wantsPush) {
            writeProj = merged;
          }
        }
      }

      if ((this.activeSessionDirty || (!remoteActive && curProj)) && curProj) {
        const shown = this.deps.getShownThread();
        const now = Math.max(Date.now(), this.cursor.lastAppliedActiveAt + 1);
        writeActive = {
          version: 1,
          environmentId: curProj.environmentId,
          remotePath: normalizeRemotePath(curProj.remotePath),
          threadId: shown?.threadId ?? null,
          updatedAt: now,
          updatedBy: this.deviceId,
        };
        this.cursor.lastAppliedActiveAt = now;
        this.saveCursor();
      }

      if (this.metaDirty || !remoteMetaDoc) {
        const now = Math.max(Date.now(), this.cursor.lastAppliedVersionMetaAt + 1);
        writeMeta = {
          updatedAt: now,
          updatedBy: this.deviceId,
          meta: this.deps.getVersionMeta(),
        };
        this.cursor.lastAppliedVersionMetaAt = now;
        this.saveCursor();
      }

      const wasDirty = { push: this.pushWanted, active: this.activeSessionDirty, meta: this.metaDirty };
      this.pushWanted = false;
      this.activeSessionDirty = false;
      this.metaDirty = false;

      if (writeActive || writeProj || writeMeta || writeWhiteboard || writeWhiteboardAi) {
        const payload = JSON.stringify({
          ...(writeActive ? { active: writeActive } : {}),
          ...(curKey && (writeProj || writeWhiteboard || writeWhiteboardAi) ? { projectKey: curKey } : {}),
          ...((writeWhiteboard || writeWhiteboardAi) && curWkey ? { whiteboardKey: curWkey } : {}),
          ...(writeProj && curKey ? { project: writeProj } : {}),
          ...(writeWhiteboard && curKey ? { whiteboard: writeWhiteboard } : {}),
          ...(writeWhiteboardAi && curKey ? { whiteboardAi: writeWhiteboardAi } : {}),
          ...(writeMeta ? { versionMeta: writeMeta } : {}),
        });
        try {
          await runRemotePythonWithStdin(env, WRITE_PY, payload, 15_000);
        } catch (e) {
          // Not written: keep the changes pending for the next round (unless new ones came in meanwhile).
          this.pushWanted ||= wasDirty.push;
          this.activeSessionDirty ||= wasDirty.active;
          this.metaDirty ||= wasDirty.meta;
          throw e;
        }
      }

      const mtOut = (await runRemotePython(env, STAT_PY, [curKey, curWkey], 10_000)).trim();
      const mt = JSON.parse(mtOut || '{}') as { active?: number; project?: number; versionMeta?: number; whiteboard?: number; whiteboardAi?: number };
      this.lastMtimes = {
        active: mt.active ?? 0,
        project: mt.project ?? 0,
        versionMeta: mt.versionMeta ?? 0,
        whiteboard: mt.whiteboard ?? 0,
        whiteboardAi: mt.whiteboardAi ?? 0,
      };
      void this.ensureWatch(env, curKey, curWkey).catch((err) => this.deps.log('sync watch failed:', (err as Error).message));
    } catch (err) {
      this.deps.log('profile sync tick failed:', (err as Error).message);
    } finally {
      this.running = false;
      if (this.rerun && !this.disposed) {
        this.rerun = false;
        // Something changed meanwhile (local edit or the other device): sync again at once.
        setTimeout(() => void this.syncNow(), 50).unref?.();
      }
    }
  }
}

async function runRemotePythonWithStdin(env: SshEnvironment, script: string, stdinJson: string, timeoutMs: number): Promise<void> {
  const { spawn } = await import('node:child_process');
  const { shQuote, sshBaseArgs, sshExecutable } = await import('./remoteMirror.js');
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const remoteCmd = `python3 -c ${shQuote(`import base64;exec(base64.b64decode("${b64}"))`)}`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(sshExecutable(), [...sshBaseArgs(env), remoteCmd], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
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
      else reject(new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `ssh ${code}`));
    });
    child.stdin.end(stdinJson);
  });
}
