import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';

export interface ShortcutLinkInfo {
  target?: string;
  args?: string;
  icon?: string;
  iconIndex?: number;
}

export interface ShortcutShellApi {
  readShortcutLink(shortcutPath: string): ShortcutLinkInfo;
  writeShortcutLink(
    shortcutPath: string,
    operation: 'create' | 'update' | 'replace',
    options: { icon?: string; iconIndex?: number; appUserModelId?: string },
  ): boolean;
}

export interface SyncShortcutIconsOptions {
  appRoot: string;
  userDataDir: string;
  searchDirs: string[];
  shell: ShortcutShellApi;
  appUserModelId?: string;
  refreshShellCache?: () => void;
  log?: (...args: unknown[]) => void;
}

export interface SyncShortcutIconsResult {
  skipped: boolean;
  updated: string[];
  stableIconPath?: string;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function collectWorkbenchLinks(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 2 || !existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectWorkbenchLinks(full, depth + 1, out);
    } else if (entry.isFile() && /\.lnk$/i.test(entry.name) && /workbench/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function isWorkbenchShortcut(info: ShortcutLinkInfo): boolean {
  const hay = `${info.target ?? ''} ${info.args ?? ''}`;
  return /(?:t3[\s-]*)?visual[\s-]*workbench/i.test(hay);
}

export function defaultWindowsShortcutDirs(desktopDir?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const add = (p?: string) => {
    if (!p) return;
    const norm = path.normalize(p);
    if (!dirs.some((d) => d.toLowerCase() === norm.toLowerCase())) dirs.push(norm);
  };
  add(desktopDir);
  if (env['USERPROFILE']) {
    add(path.join(env['USERPROFILE'], 'Desktop'));
    add(path.join(env['USERPROFILE'], 'OneDrive', 'Desktop'));
  }
  if (env['APPDATA']) {
    add(path.join(env['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
    add(path.join(env['APPDATA'], 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'));
  }
  return dirs;
}

export function refreshWindowsIconCache(): void {
  if (process.platform !== 'win32') return;
  try {
    const exe = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'ie4uinit.exe');
    if (!existsSync(exe)) return;
    const child = spawn(exe, ['-show'], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    /* best effort */
  }
}

/**
 * Keeps Windows Desktop / Start Menu / Taskbar shortcuts synced to the newest bundled icon.ico.
 * Self-updates only replace app code in %APPDATA%, never the packaged .exe, so shortcuts pointing
 * at the old .exe or an outdated repo checkout would otherwise keep showing a stale/broken icon.
 */
export function syncWindowsShortcutIcons(opts: SyncShortcutIconsOptions): SyncShortcutIconsResult {
  const sourceIcon = path.join(opts.appRoot, 'build', 'icon.ico');
  if (!existsSync(sourceIcon)) return { skipped: true, updated: [] };

  const stableIconPath = path.join(opts.userDataDir, 'app-icon.ico');
  const stateFile = path.join(opts.userDataDir, 'shortcut-icon.json');
  const sourceHash = sha256File(sourceIcon);

  // The icon file is only rewritten when it changed; the links are always checked (cheap), so
  // shortcuts created later (Start menu entry, a re-pinned taskbar icon) get the logo as well.
  let iconFresh = false;
  try {
    iconFresh = existsSync(stableIconPath) && sha256File(stableIconPath) === sourceHash;
  } catch {
    /* rewrite below */
  }
  if (!iconFresh) {
    mkdirSync(opts.userDataDir, { recursive: true });
    copyFileSync(sourceIcon, stableIconPath);
  }

  const seen = new Set<string>();
  const links: string[] = [];
  for (const dir of opts.searchDirs) {
    for (const lnk of collectWorkbenchLinks(dir)) {
      const key = lnk.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        links.push(lnk);
      }
    }
  }

  const updated: string[] = [];
  for (const lnk of links) {
    try {
      const info = opts.shell.readShortcutLink(lnk);
      if (!isWorkbenchShortcut(info)) continue;
      if (iconFresh && (info.icon ?? '').toLowerCase() === stableIconPath.toLowerCase() && (info.iconIndex ?? 0) === 0) continue;
      const ok = opts.shell.writeShortcutLink(lnk, 'update', {
        icon: stableIconPath,
        iconIndex: 0,
        ...(opts.appUserModelId ? { appUserModelId: opts.appUserModelId } : {}),
      });
      if (ok) updated.push(lnk);
    } catch (err) {
      opts.log?.(`shortcut icon update failed for ${lnk}:`, err instanceof Error ? err.message : String(err));
    }
  }

  if (updated.length > 0) {
    try {
      (opts.refreshShellCache ?? refreshWindowsIconCache)();
    } catch {
      /* best effort */
    }
  }

  try {
    writeFileSync(
      stateFile,
      JSON.stringify({ hash: sourceHash, updatedAt: new Date().toISOString(), updatedCount: updated.length }, null, 2),
    );
  } catch {
    /* best effort */
  }

  return { skipped: iconFresh && updated.length === 0, updated, stableIconPath };
}

export interface SyncExeIconOptions {
  exePath: string;
  iconPath: string;
  rceditPath: string;
  userDataDir: string;
  log?: (...args: unknown[]) => void;
}

function run(file: string, args: string[], timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
}

/**
 * Self-updates never replace the installed .exe, so its embedded icon (Start menu, Explorer, Alt+Tab,
 * pinned taskbar) stayed the old logo. This writes the current icon into a copy of the .exe and
 * swaps it in (a running .exe may be renamed on Windows); the next start uses it.
 */
export async function syncExeIcon(opts: SyncExeIconOptions): Promise<'skipped' | 'updated' | 'failed'> {
  const { exePath, iconPath, rceditPath, userDataDir, log } = opts;
  if (!existsSync(iconPath) || !existsSync(rceditPath) || !existsSync(exePath)) return 'skipped';
  if (!/\.exe$/i.test(exePath) || /[\\/]electron\.exe$/i.test(exePath) || /node_modules/i.test(exePath)) return 'skipped';
  const stateFile = path.join(userDataDir, 'exe-icon.json');
  const iconHash = sha256File(iconPath);
  const dir = path.dirname(exePath);
  const base = path.basename(exePath);
  // Leftovers of an earlier swap (no longer running now).
  for (const f of readdirSync(dir)) {
    if (f.startsWith(`${base}.old-`) || f === `${base}.new`) {
      try {
        rmSync(path.join(dir, f), { force: true });
      } catch {
        /* still in use – next start */
      }
    }
  }
  const { size, mtimeMs } = statSync(exePath);
  try {
    const prev = JSON.parse(readFileSync(stateFile, 'utf8')) as { hash?: string; exe?: string; size?: number; mtimeMs?: number };
    if (prev.hash === iconHash && prev.exe?.toLowerCase() === exePath.toLowerCase() && prev.size === size && prev.mtimeMs === mtimeMs) return 'skipped';
  } catch {
    /* first run */
  }
  const fresh = `${exePath}.new`;
  try {
    await copyFile(exePath, fresh); // ~250 MB: async, never blocks the main thread
    const code = await run(rceditPath, [fresh, '--set-icon', iconPath], 60_000);
    if (code !== 0 || statSync(fresh).size < size / 2) throw new Error(`rcedit exit ${code}`);
    renameSync(exePath, `${exePath}.old-${Date.now()}`);
    renameSync(fresh, exePath);
    const st = statSync(exePath);
    writeFileSync(stateFile, JSON.stringify({ hash: iconHash, exe: exePath, size: st.size, mtimeMs: st.mtimeMs, updatedAt: new Date().toISOString() }, null, 2));
    log?.(`exe icon updated: ${exePath}`);
    refreshWindowsIconCache();
    return 'updated';
  } catch (err) {
    try {
      rmSync(fresh, { force: true });
    } catch {
      /* ignore */
    }
    // Never leave the app without its .exe.
    if (!existsSync(exePath)) {
      const old = readdirSync(dir).filter((f) => f.startsWith(`${base}.old-`)).sort().pop();
      if (old) renameSync(path.join(dir, old), exePath);
    }
    log?.('exe icon update failed:', err instanceof Error ? err.message : String(err));
    return 'failed';
  }
}
