import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';

/**
 * Android build of a Tauri app. Gradle alone cannot do it (its Rust step talks to the running
 * Tauri CLI), so the CLI builds: node packages → web part → Rust → APK.
 * A mirrored server project is built in a copy: the mirror syncs back, and build output must not
 * end up on the server.
 */

/** Optional `android` block in `.workbench.json`. */
export interface AndroidProjectOptions {
  env: Record<string, string>;
  /** Commands to run before the build (e.g. fetch files that are not in the repository). */
  prepare: string[];
}

export function readAndroidOptions(dir: string): AndroidProjectOptions {
  try {
    const a = (JSON.parse(readFileSync(path.join(dir, '.workbench.json'), 'utf8')) as { android?: { env?: Record<string, unknown>; prepare?: unknown } }).android;
    const prepare = typeof a?.prepare === 'string' ? [a.prepare] : Array.isArray(a?.prepare) ? a.prepare.filter((c): c is string => typeof c === 'string' && !!c.trim()) : [];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(a?.env ?? {})) if (/^\w+$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) env[k] = String(v);
    return { env, prepare };
  } catch {
    return { env: {}, prepare: [] };
  }
}

/** Short folder name: Windows, Gradle and the NDK still stumble over paths longer than 260 characters. */
export function copyDirFor(toolsDir: string, root: string): string {
  return path.join(toolsDir, 'b', createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 8));
}

const COPY_SKIP = new Set(['node_modules', '.git', 'target', '.next', '.gradle', '.cxx', 'graphify-out']);
/** Belong to the machine they were written on (paths to its SDK). */
const COPY_SKIP_FILES = new Set(['local.properties', '.wb-mirror-state.json', '.t3workbench.json']);
const MANIFEST = '.wb-copy.json';

/** Copies what changed since last time; files the build itself wrote stay, so the next build is quick. */
export async function syncCopy(from: string, to: string, signal?: AbortSignal): Promise<{ copied: number; removed: number }> {
  await mkdir(to, { recursive: true });
  let old: Record<string, string> = {};
  try {
    old = JSON.parse(readFileSync(path.join(to, MANIFEST), 'utf8')) as Record<string, string>;
  } catch {
    /* first copy */
  }
  const next: Record<string, string> = {};
  let copied = 0;
  const walk = async (rel: string): Promise<void> => {
    if (signal?.aborted) throw new Error('abgebrochen');
    for (const e of await readdir(path.join(from, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!COPY_SKIP.has(e.name)) await walk(r);
      } else if (e.isFile() && !COPY_SKIP_FILES.has(e.name)) {
        const src = path.join(from, r);
        const st = await stat(src);
        const key = `${st.size}:${Math.round(st.mtimeMs)}`;
        next[r] = key;
        const dst = path.join(to, r);
        if (old[r] === key && existsSync(dst)) continue;
        await mkdir(path.dirname(dst), { recursive: true });
        await copyFile(src, dst);
        // "Now", not the source's time: Cargo and Gradle must notice an older file that came back.
        const now = new Date();
        await utimes(dst, now, now);
        copied++;
      }
    }
  };
  await walk('');
  let removed = 0;
  for (const r of Object.keys(old)) {
    if (r in next) continue;
    await rm(path.join(to, r), { force: true });
    removed++;
  }
  writeFileSync(path.join(to, MANIFEST), JSON.stringify(next));
  return { copied, removed };
}

/**
 * Install commands that fit the lock file, best first (a lock file does not say which pnpm wrote it, and
 * 10 and 11 reject each other's). pnpm/yarn come through npx, so nothing has to be installed first.
 */
export function installCommands(dir: string): { cmds: string[]; lock: string | null } {
  const has = (f: string): boolean => existsSync(path.join(dir, f));
  let pm = '';
  try {
    const v = (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { packageManager?: unknown }).packageManager;
    if (typeof v === 'string') pm = v;
  } catch {
    /* no package.json */
  }
  const pinned = /^(pnpm|yarn)@(\d+\.\d+\.\d+)/.exec(pm);
  if (has('pnpm-lock.yaml')) return { cmds: (pinned?.[1] === 'pnpm' ? [pinned[2]!] : ['11', '10']).map((v) => `npx --yes pnpm@${v} install --frozen-lockfile`), lock: 'pnpm-lock.yaml' };
  if (has('yarn.lock')) return { cmds: [pinned?.[1] === 'yarn' && !pinned[2]!.startsWith('1.') ? `npx --yes @yarnpkg/cli-dist@${pinned[2]} install --immutable` : 'npx --yes yarn@1 install --frozen-lockfile'], lock: 'yarn.lock' };
  if (has('bun.lock') || has('bun.lockb')) return { cmds: ['npx --yes bun@1 install --frozen-lockfile'], lock: has('bun.lock') ? 'bun.lock' : 'bun.lockb' };
  if (has('package-lock.json')) return { cmds: ['npm ci --no-audit --no-fund'], lock: 'package-lock.json' };
  return { cmds: ['npm install --no-audit --no-fund'], lock: null };
}

const DEPS_MARK = path.join('node_modules', '.wb-deps');

/** Hash of what decides the installed packages; null = nothing to install. */
function depsKey(dir: string, lock: string | null): string {
  const h = createHash('sha1');
  for (const f of ['package.json', lock]) if (f) h.update(readFileSync(path.join(dir, f)));
  return h.digest('hex');
}

/** True when packages have to be installed. In the user's own folder an existing node_modules is trusted. */
export function depsMissing(dir: string, isCopy: boolean): boolean {
  if (!existsSync(path.join(dir, 'package.json'))) return false;
  if (!existsSync(path.join(dir, 'node_modules'))) return true;
  if (!isCopy) return !existsSync(path.join(dir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'));
  try {
    return readFileSync(path.join(dir, DEPS_MARK), 'utf8') !== depsKey(dir, installCommands(dir).lock);
  } catch {
    return true;
  }
}

export function markDeps(dir: string): void {
  writeFileSync(path.join(dir, DEPS_MARK), depsKey(dir, installCommands(dir).lock));
}

/** Where Tauri puts its APKs. */
export const TAURI_APK_DIR = path.join('src-tauri', 'gen', 'android', 'app', 'build', 'outputs', 'apk');

/** Everything before the Tauri CLI runs: fresh copy (mirrored project), packages, the project's own steps. */
export async function prepareTauri(src: string, dir: string, detail: (d: string) => void, run: (cmd: string, env: Record<string, string>) => Promise<void>, signal: AbortSignal): Promise<void> {
  const isCopy = dir !== src;
  if (isCopy) {
    detail('Kopiere das Projekt zum Bauen…');
    await syncCopy(src, dir, signal);
  }
  const { env, prepare } = readAndroidOptions(dir);
  if (depsMissing(dir, isCopy)) {
    detail('Installiere die Pakete des Projekts…');
    // Without CI=true a package manager could wait for an answer nobody gives.
    const { cmds } = installCommands(dir);
    for (const [i, cmd] of cmds.entries()) {
      try {
        await run(cmd, { ...env, CI: 'true' });
        break;
      } catch (err) {
        if (signal.aborted || i === cmds.length - 1) throw err;
      }
    }
    if (isCopy) markDeps(dir);
  }
  for (const cmd of prepare) {
    detail(`Vorbereiten: ${cmd}`);
    await run(cmd, env);
  }
  await run('rustup target add aarch64-linux-android', env);
}

/** The Tauri CLI starts the project's own commands ("cross-env … next build") without npm: their folder has to be on PATH. */
export function withBin(dir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [key]: [path.join(dir, 'node_modules', '.bin'), env[key]].filter(Boolean).join(path.delimiter) };
}
