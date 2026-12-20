import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { KnownProjectEntry } from '@visual-workbench/core';
import type { SshEnvironment } from './t3Environments.js';

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function normProjectPath(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

export function isInsideDir(child: string, parent: string): boolean {
  const c = normProjectPath(child);
  const p = normProjectPath(parent);
  return c === p || c.startsWith(p + path.sep);
}

/** Reads `.wb-remote.json` sidecars below `mirrorBase` so mirrored server projects stay selectable even without T3 entries. */
export function readMirrorSidecars(mirrorBase: string, envs: Pick<SshEnvironment, 'environmentId' | 'label'>[]): KnownProjectEntry[] {
  if (!isDir(mirrorBase)) return [];
  const envById = new Map(envs.map((e) => [e.environmentId, e]));
  const out: KnownProjectEntry[] = [];
  let envDirs: string[] = [];
  try {
    envDirs = readdirSync(mirrorBase);
  } catch {
    return out;
  }
  for (const envName of envDirs) {
    const envDir = path.join(mirrorBase, envName);
    if (!isDir(envDir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(envDir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.wb-remote.json')) continue;
      const localDir = path.join(envDir, f.slice(0, -'.wb-remote.json'.length));
      if (!isDir(localDir)) continue;
      try {
        const meta = JSON.parse(readFileSync(path.join(envDir, f), 'utf8')) as { environmentId?: string; remoteRoot?: string };
        if (!meta.environmentId || !meta.remoteRoot) continue;
        const env = envById.get(meta.environmentId);
        const cleanRemote = meta.remoteRoot.replace(/\/+$/, '');
        out.push({
          id: `mirror:${meta.environmentId}:${cleanRemote}`,
          title: path.posix.basename(cleanRemote) || path.basename(localDir),
          path: path.resolve(localDir),
          source: 'recent',
          remoteEnvironmentId: meta.environmentId,
          remoteLabel: env?.label ?? envName.replace(/_/g, ' '),
          remotePath: meta.remoteRoot,
        });
      } catch {
        /* ignore malformed sidecar */
      }
    }
  }
  return out;
}

export interface MergeKnownProjectsInput {
  remote: KnownProjectEntry[];
  mirrorSidecars: KnownProjectEntry[];
  localT3: KnownProjectEntry[];
  recentPaths: string[];
  mirrorBase: string;
  /** When true (T3 database is active), mirror T3 projects 1:1 without appending stale recent folders or deleted remote sidecars. */
  strictT3?: boolean;
  /** Environment IDs whose live remote project list was fetched successfully; sidecars for these IDs are ignored. */
  loadedRemoteEnvs?: ReadonlySet<string>;
  pathExists?: (p: string) => boolean;
}

/**
 * Combines remote T3 projects, mirrored server projects, local T3 projects and recent local folders
 * without duplicating mirror folders that accidentally landed in local T3 state.
 * In `strictT3` mode, returns exact T3 Code projects 1:1 (pinned first, then recent activity).
 */
export function mergeKnownProjects(input: MergeKnownProjectsInput): KnownProjectEntry[] {
  const exists = input.pathExists ?? isDir;
  const out: KnownProjectEntry[] = [];
  const seenPaths = new Set<string>();
  const seenRemote = new Set<string>();
  const remoteKey = (e: Pick<KnownProjectEntry, 'remoteEnvironmentId' | 'remotePath'>): string | null =>
    e.remoteEnvironmentId && e.remotePath ? `${e.remoteEnvironmentId}:${e.remotePath.replace(/\/+$/, '').toLowerCase()}` : null;

  const push = (entry: KnownProjectEntry): void => {
    const pKey = normProjectPath(entry.path);
    if (seenPaths.has(pKey)) return;
    const rKey = remoteKey(entry);
    if (rKey && seenRemote.has(rKey)) return;
    seenPaths.add(pKey);
    if (rKey) seenRemote.add(rKey);
    out.push(entry);
  };

  for (const e of input.remote) push(e);
  for (const e of input.mirrorSidecars) {
    if (input.strictT3 && e.remoteEnvironmentId && input.loadedRemoteEnvs?.has(e.remoteEnvironmentId)) continue;
    push(e);
  }
  for (const e of input.localT3) {
    // A mirror folder belongs to a remote environment – never show it as a duplicate local T3 project.
    if (isInsideDir(e.path, input.mirrorBase)) continue;
    push(e);
  }
  if (!input.strictT3) {
    for (const raw of input.recentPaths) {
      if (!raw || isInsideDir(raw, input.mirrorBase) || !exists(raw)) continue;
      const resolved = path.resolve(raw);
      push({
        id: `recent:${normProjectPath(resolved)}`,
        title: path.basename(resolved) || resolved,
        path: resolved,
        source: 'recent',
      });
    }
  }
  return out;
}
