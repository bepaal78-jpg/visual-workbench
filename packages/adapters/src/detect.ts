import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DetectedAppTarget, FrameworkKind } from '@visual-workbench/core';
import { getFrameworkDefinition } from './frameworks.js';
import type { PackageManager, ProjectDetection } from './types.js';

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  main?: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

async function readJson<T>(p: string): Promise<T | null> {
  const text = await readText(p);
  if (text == null) return null;
  try {
    // Tolerate a UTF-8 BOM (common on Windows).
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

export async function detectPackageManager(projectPath: string): Promise<PackageManager> {
  if (await exists(path.join(projectPath, 'pnpm-lock.yaml'))) return 'pnpm';
  if (await exists(path.join(projectPath, 'yarn.lock'))) return 'yarn';
  if ((await exists(path.join(projectPath, 'bun.lockb'))) || (await exists(path.join(projectPath, 'bun.lock')))) return 'bun';
  return 'npm';
}

export function runScriptCommand(pm: PackageManager, script: string): string {
  switch (pm) {
    case 'npm':
      return `npm run ${script}`;
    case 'bun':
      return `bun run ${script}`;
    case 'pnpm':
      return `pnpm run ${script}`;
    case 'yarn':
      return `yarn ${script}`;
  }
}

/** Only string entries of a package.json map; tolerates hand-edited files with numbers, arrays or null. */
function stringMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function allDeps(pkg: PackageJson | null): Record<string, string> {
  return { ...stringMap(pkg?.dependencies), ...stringMap(pkg?.devDependencies) };
}

function hasDep(pkg: PackageJson | null, name: string | RegExp): boolean {
  const deps = Object.keys(allDeps(pkg));
  return typeof name === 'string' ? deps.includes(name) : deps.some((d) => name.test(d));
}

function pickScript(pkg: PackageJson | null, names: string[]): string | null {
  for (const n of names) if (typeof pkg?.scripts?.[n] === 'string' && pkg.scripts[n]) return n;
  return null;
}

/** Finds `--port 1234` / `-p 1234` / `PORT=1234` in a script string. */
function portFromScript(script: string | undefined): number | null {
  if (typeof script !== 'string' || !script) return null;
  const m = script.match(/(?:--port[ =]|-p\s+|PORT=)(\d{2,5})/);
  return m ? Number(m[1]) : null;
}

/** Next.js basePath (a literal '/x' or the fallback in `process.env.X || '/x'`): the dev server answers 404 on '/'. */
async function nextBasePath(projectPath: string): Promise<string> {
  for (const f of ['next.config.mjs', 'next.config.js', 'next.config.ts', 'next.config.cjs']) {
    const text = await readText(path.join(projectPath, f));
    if (!text) continue;
    const m = text.match(/basePath\s*[:=][^\n]*?['"`](\/[\w\-/]+?)\/?['"`]/);
    return m ? m[1] : '';
  }
  return '';
}

function withBase(url: string | null, base: string): string | null {
  return url && base ? url.replace(/\/$/, '') + base : url;
}

async function viteConfigPort(projectPath: string): Promise<number | null> {
  for (const f of ['vite.config.ts', 'vite.config.js', 'vite.config.mts', 'vite.config.mjs', 'electron.vite.config.ts', 'electron.vite.config.js']) {
    const text = await readText(path.join(projectPath, f));
    if (!text) continue;
    const m = text.match(/port\s*:\s*(\d{2,5})/);
    if (m) return Number(m[1]);
  }
  return null;
}

async function findFiles(projectPath: string, matcher: (name: string) => boolean, maxDepth = 2): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isFile() && matcher(e.name)) results.push(path.join(dir, e.name));
    }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'bin', 'obj', 'target', 'build', 'dist'].includes(e.name)) {
        await walk(path.join(dir, e.name), depth + 1);
      }
    }
  }
  await walk(projectPath, 0);
  return results.sort();
}

async function readTauriDevUrl(projectPath: string): Promise<string | null> {
  for (const rel of ['src-tauri/tauri.conf.json', 'src-tauri/Tauri.toml']) {
    const file = path.join(projectPath, rel);
    if (rel.endsWith('.json')) {
      const conf = await readJson<{ build?: { devUrl?: string; devPath?: string } }>(file);
      const url = conf?.build?.devUrl ?? conf?.build?.devPath;
      if (url && /^https?:\/\//.test(url)) return url;
    } else {
      const text = await readText(file);
      const m = text?.match(/dev-?(?:url|path)\s*=\s*"(https?:\/\/[^"]+)"/i);
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

function withSlash(url: string): string {
  return url.replace(/\/?$/, '/');
}

function result(
  framework: FrameworkKind,
  reason: string,
  pm: PackageManager,
  devCommand: string | null,
  desktopUrl: string | null,
  extra: Partial<ProjectDetection> = {},
): ProjectDetection {
  const url = desktopUrl ?? getFrameworkDefinition(framework).defaultDesktopUrl;
  return {
    framework,
    reason,
    packageManager: pm,
    devCommand,
    desktopUrl: url ? withSlash(url) : null,
    mobileUrl: url ? withSlash(url) : null,
    ...extra,
  };
}

/**
 * Detects the framework of a single directory (without scanning sub-apps).
 * Detection order matters: Tauri and Electron projects usually also use Vite,
 * Expo uses React, so the most specific framework wins.
 */
async function detectSingleDir(projectPath: string): Promise<ProjectDetection> {
  const pm = await detectPackageManager(projectPath);
  const pkg = await readJson<PackageJson>(path.join(projectPath, 'package.json'));
  const scripts = stringMap(pkg?.scripts);
  const devScript = pickScript(pkg, ['dev', 'start', 'serve']);

  // --- Tauri -------------------------------------------------------------
  if ((await exists(path.join(projectPath, 'src-tauri'))) || hasDep(pkg, /^@tauri-apps\/(cli|api)$/)) {
    const devUrl = await readTauriDevUrl(projectPath);
    // The preview shows the web UI: its own dev script is enough (no Rust build, starts in seconds).
    const web = devScript && !/\btauri\b/.test(scripts[devScript] ?? '') ? devScript : null;
    if (web) {
      const port = portFromScript(scripts[web]);
      const base = hasDep(pkg, 'next') ? await nextBasePath(projectPath) : '';
      return result('tauri', 'Tauri app – web dev server for the preview', pm, runScriptCommand(pm, web), withBase(devUrl ?? (port ? `http://localhost:${port}` : null), base));
    }
    const cmd = scripts['tauri'] ? `${runScriptCommand(pm, 'tauri')} dev` : 'npx tauri dev';
    return result('tauri', 'src-tauri/ or @tauri-apps dependency found', pm, cmd, devUrl);
  }

  // --- Electron ------------------------------------------------------------
  if (hasDep(pkg, 'electron')) {
    const script = pickScript(pkg, ['dev', 'start']);
    const port = portFromScript(script ? scripts[script] : undefined) ?? (await viteConfigPort(projectPath));
    const url = port ? `http://localhost:${port}` : null;
    let command = script ? runScriptCommand(pm, script) : 'npx electron .';
    // `main` lives in build output (never mirrored, stale after edits): build first, then start.
    const main = typeof pkg?.main === 'string' ? pkg.main : '';
    if (script !== 'dev' && scripts['build'] && /^(\.\/)?(dist|build|out)\//.test(main)) command = `${runScriptCommand(pm, 'build')} && ${command}`;
    // No dev web server (no Vite): a native window, nothing to preview at a URL.
    const web = Boolean(port) || hasDep(pkg, 'vite') || hasDep(pkg, 'electron-vite');
    // Native app without its own dev loop: the Workbench's fast runner (build without type check,
    // live style swap / window reload / app restart on changes – no full rebuild every time).
    const ownLoop = /\b(electron-forge|electron-vite|webpack|vite|nodemon|electronmon|concurrently)\b/.test(script ? scripts[script] ?? '' : '');
    if (!web && script !== 'dev' && !ownLoop) command = 'wb-electron';
    return result('electron', 'package.json depends on electron', pm, command, url, web ? {} : { desktopUrl: null, mobileUrl: null, nativeWindow: { processName: 'electron' } });
  }

  // --- Expo / React Native -------------------------------------------------
  if (hasDep(pkg, 'expo') || hasDep(pkg, 'react-native')) {
    const appJson = await readJson<{ expo?: { android?: { package?: string } } }>(path.join(projectPath, 'app.json'));
    const androidPackage = appJson?.expo?.android?.package;
    const isExpo = hasDep(pkg, 'expo');
    const cmd = isExpo ? 'npx expo start --web' : 'npx react-native start';
    return result(
      'expo-react-native',
      isExpo ? 'package.json depends on expo' : 'package.json depends on react-native',
      pm,
      cmd,
      isExpo ? 'http://localhost:8081' : null,
      androidPackage ? { androidPackage } : {},
    );
  }

  // --- Flutter -------------------------------------------------------------
  const pubspec = await readText(path.join(projectPath, 'pubspec.yaml'));
  if (pubspec && /\bflutter\s*:/.test(pubspec)) {
    const hasWeb = await exists(path.join(projectPath, 'web'));
    const hasWindows = await exists(path.join(projectPath, 'windows'));
    const appName = pubspec.match(/^name:\s*([\w-]+)/m)?.[1];
    const gradle =
      (await readText(path.join(projectPath, 'android', 'app', 'build.gradle'))) ??
      (await readText(path.join(projectPath, 'android', 'app', 'build.gradle.kts')));
    const androidPackage = gradle?.match(/applicationId\s*=?\s*["']([\w.]+)["']/)?.[1];
    const extra: Partial<ProjectDetection> = androidPackage ? { androidPackage } : {};
    if (hasWeb) {
      return result(
        'flutter',
        'pubspec.yaml with flutter sdk (web target)',
        pm,
        'flutter run -d web-server --web-port 8686 --web-hostname localhost',
        'http://localhost:8686',
        extra,
      );
    }
    if (hasWindows) {
      return result('flutter', 'pubspec.yaml with flutter sdk (windows target)', pm, 'flutter run -d windows', null, {
        ...extra,
        nativeWindow: appName ? { processName: appName } : {},
      });
    }
    return result('flutter', 'pubspec.yaml with flutter sdk', pm, 'flutter run', null, extra);
  }

  // --- Next.js -------------------------------------------------------------
  if (hasDep(pkg, 'next')) {
    const script = pickScript(pkg, ['dev']);
    const port = portFromScript(script ? scripts[script] : undefined);
    const base = await nextBasePath(projectPath);
    return result('web-nextjs', 'package.json depends on next', pm, script ? runScriptCommand(pm, script) : 'npx next dev', withBase(port ? `http://localhost:${port}` : base ? 'http://localhost:3000' : null, base));
  }

  // --- Vite ----------------------------------------------------------------
  const viteConfigs = (await listDir(projectPath)).filter((f) => /^vite\.config\.(c|m)?(j|t)s$/.test(f));
  if (hasDep(pkg, 'vite') || viteConfigs.length > 0) {
    const script = pickScript(pkg, ['dev', 'start']);
    const port = portFromScript(script ? scripts[script] : undefined) ?? (await viteConfigPort(projectPath));
    return result('web-vite', hasDep(pkg, 'vite') ? 'package.json depends on vite' : 'vite.config found', pm, script ? runScriptCommand(pm, script) : 'npx vite', port ? `http://localhost:${port}` : null);
  }

  // --- Native Windows (.NET / Python) ---------------------------------------
  const projects = await findFiles(projectPath, (n) => /\.(cs|vb|fs)proj$/i.test(n));
  if (projects.length > 0) {
    const proj = projects[0]!;
    const rel = path.relative(projectPath, proj);
    const name = path.basename(proj).replace(/\.(cs|vb|fs)proj$/i, '');
    return result('native-windows', `.NET project ${rel}`, pm, `dotnet watch run --project "${rel}"`, null, {
      nativeWindow: { processName: name },
    });
  }
  const pyEntry = (await listDir(projectPath)).find((f) => ['main.py', 'app.py', 'gui.py'].includes(f));
  if (pyEntry && !pkg) {
    return result('native-windows', `Python entry ${pyEntry}`, pm, `python ${pyEntry}`, null, {
      nativeWindow: { processName: 'python' },
    });
  }

  // --- Generic web ---------------------------------------------------------
  if (pkg && devScript) {
    const port = portFromScript(scripts[devScript]);
    const guessedUrl = port ? `http://localhost:${port}` : null;
    return {
      framework: 'web-generic',
      reason: `package.json script "${devScript}"`,
      packageManager: pm,
      devCommand: runScriptCommand(pm, devScript),
      desktopUrl: guessedUrl ? withSlash(guessedUrl) : null,
      mobileUrl: guessedUrl ? withSlash(guessedUrl) : null,
    };
  }
  if ((await exists(path.join(projectPath, 'index.html'))) || (await exists(path.join(projectPath, 'public', 'index.html')))) {
    // Built-in live server: no npm install, no download of vite on first start.
    const rootArg = (await exists(path.join(projectPath, 'index.html'))) ? '' : ' --root public';
    return result('web-generic', 'static index.html', pm, `wb-serve${rootArg} --port 8080`, 'http://localhost:8080');
  }

  return {
    framework: 'unknown',
    reason: 'No known framework markers found',
    packageManager: pm,
    devCommand: devScript ? runScriptCommand(pm, devScript) : null,
    desktopUrl: null,
    mobileUrl: null,
  };
}

/**
 * Generic web apps without a port in their script fall back to a guessed default URL (8080).
 * That guess must not be locked in as the target URL: the dev server announces its real URL.
 */
function reliableUrl(det: ProjectDetection): string | null {
  if (!det.desktopUrl) return null;
  if (det.framework === 'web-generic' && det.desktopUrl === 'http://localhost:8080/' && !(det.devCommand ?? '').includes('8080')) return null;
  return det.desktopUrl;
}

const SUBAPP_SINGLE_DIRS = ['web', 'mobile', 'frontend', 'client', 'admin', 'desktop', 'app', 'portal', 'docs'];
const SUBAPP_PARENT_DIRS = ['apps', 'packages', 'services', 'examples'];
const EXTRA_DEV_SCRIPT_RE = /^(dev|start|serve|web|mobile|desktop|android|storybook)(:[\w-]+)?$/i;

function classifyTargetKind(framework: FrameworkKind, relPath: string, name: string): DetectedAppTarget['kind'] {
  const hint = `${relPath} ${name}`.toLowerCase();
  if (framework === 'expo-react-native' || /\b(mobile|ios|android|phone|handy)\b/.test(hint)) return 'mobile';
  if (framework === 'electron' || framework === 'tauri' || framework === 'native-windows' || /\bdesktop\b/.test(hint)) {
    return 'desktop';
  }
  if (framework === 'unknown') return 'unknown';
  return 'web';
}

/**
 * Scans the project root and common monorepo/sub-app folders (`apps/*`, `web/`, `mobile/`, …)
 * plus multi-app npm scripts (`dev:web`, `dev:mobile`, …) so the user can switch between
 * multiple websites or apps inside one workspace.
 */
export async function detectProjectTargets(projectPath: string): Promise<DetectedAppTarget[]> {
  const root = path.resolve(projectPath);
  const targets: DetectedAppTarget[] = [];
  const seen = new Set<string>();

  const pushTarget = (t: DetectedAppTarget): void => {
    const key = `${t.cwd.toLowerCase()}::${t.devCommand ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(t);
  };

  const scanDir = async (dir: string, rel: string): Promise<void> => {
    const det = await detectSingleDir(dir);
    const pkg = await readJson<PackageJson>(path.join(dir, 'package.json'));
    const folderLabel = rel === '.' ? pkg?.name || path.basename(root) || 'Root' : rel;

    if (det.framework !== 'unknown' || det.devCommand) {
      pushTarget({
        id: rel === '.' ? 'root' : rel.replace(/\\/g, '/'),
        name: folderLabel,
        relativePath: rel === '.' ? '.' : rel.replace(/\\/g, '/'),
        cwd: dir,
        framework: det.framework,
        devCommand: det.devCommand,
        defaultUrl: reliableUrl(det),
        kind: classifyTargetKind(det.framework, rel, folderLabel),
      });
    }

    // Also inspect additional dev scripts in package.json (e.g. dev:web, dev:admin, dev:mobile).
    const scripts = stringMap(pkg?.scripts);
    for (const [scriptName, scriptBody] of Object.entries(scripts)) {
      if (!EXTRA_DEV_SCRIPT_RE.test(scriptName)) continue;
      const cmd = runScriptCommand(det.packageManager, scriptName);
      if (cmd === det.devCommand) continue;
      // Skip build/test/lint helper scripts if matched accidentally.
      if (/^(build|test|typecheck|lint)/i.test(scriptName)) continue;
      const port = portFromScript(scriptBody);
      const url = port ? `http://localhost:${port}/` : reliableUrl(det);
      const id = `${rel === '.' ? 'root' : rel.replace(/\\/g, '/')}#${scriptName}`;
      pushTarget({
        id,
        name: `${folderLabel} (${scriptName})`,
        relativePath: rel === '.' ? '.' : rel.replace(/\\/g, '/'),
        cwd: dir,
        framework: det.framework === 'unknown' ? 'web-generic' : det.framework,
        devCommand: cmd,
        defaultUrl: url,
        kind: classifyTargetKind(det.framework, rel, scriptName),
      });
    }
  };

  await scanDir(root, '.');

  for (const sub of SUBAPP_SINGLE_DIRS) {
    const candidate = path.join(root, sub);
    if (await exists(candidate)) await scanDir(candidate, sub);
  }

  for (const parent of SUBAPP_PARENT_DIRS) {
    const parentDir = path.join(root, parent);
    const entries = await fs.readdir(parentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      await scanDir(path.join(parentDir, entry.name), `${parent}/${entry.name}`);
    }
  }

  return targets;
}

/**
 * Detects the primary framework of a project folder plus all runnable sub-apps/targets.
 */
/** Name of the optional per-project override file (also written by AI agents). */
export const WORKBENCH_PROJECT_FILE = '.workbench.json';

interface WorkbenchProjectFile {
  /** Dev command, run in the project root (or `cwd`). `wb-serve …` uses the Workbench's built-in live server. */
  dev?: string;
  /** URL the previews open. */
  url?: string;
  mobileUrl?: string;
  framework?: FrameworkKind;
  /** Subfolder to run `dev` in. */
  cwd?: string;
}

const KNOWN_FRAMEWORKS: FrameworkKind[] = ['web-vite', 'web-nextjs', 'web-generic', 'electron', 'tauri', 'expo-react-native', 'flutter', 'native-windows'];

/** Reads `.workbench.json` – an explicit dev setup that wins over automatic detection. */
export async function readWorkbenchProjectFile(projectPath: string): Promise<ProjectDetection | null> {
  const file = await readJson<WorkbenchProjectFile>(path.join(projectPath, WORKBENCH_PROJECT_FILE));
  if (!file || typeof file.dev !== 'string' || !file.dev.trim()) return null;
  const framework = file.framework && KNOWN_FRAMEWORKS.includes(file.framework) ? file.framework : 'web-generic';
  const url = typeof file.url === 'string' && /^https?:\/\//.test(file.url) ? file.url : null;
  const mobile = typeof file.mobileUrl === 'string' && /^https?:\/\//.test(file.mobileUrl) ? file.mobileUrl : url;
  const pm = await detectPackageManager(projectPath);
  const cwd = typeof file.cwd === 'string' && file.cwd.trim() ? file.cwd.trim() : '';
  // `cwd` is expressed as a `cd` prefix so the command also works for the single-target path.
  // `cd /d` lets cmd.exe switch drives too (cwd "D:\\app" from a project on C:); POSIX shells never see a drive path.
  const cdCmd = cwd && /^[A-Za-z]:[\\/]/.test(cwd) ? 'cd /d' : 'cd';
  const dev = cwd ? `${cdCmd} "${cwd.replace(/"/g, '')}" && ${file.dev.trim()}` : file.dev.trim();
  return {
    ...result(framework, `${WORKBENCH_PROJECT_FILE}`, pm, dev, url),
    mobileUrl: mobile ? withSlash(mobile) : url ? withSlash(url) : null,
  };
}

export async function detectProject(projectPath: string): Promise<ProjectDetection> {
  const explicit = await readWorkbenchProjectFile(projectPath);
  if (explicit) return { ...explicit, targets: [] };
  const [primary, targets] = await Promise.all([detectSingleDir(projectPath), detectProjectTargets(projectPath)]);
  if (primary.framework === 'unknown' && targets.length > 0) {
    const firstRunnable = targets.find((t) => t.framework !== 'unknown' && t.devCommand) ?? targets[0]!;
    return {
      ...primary,
      framework: firstRunnable.framework,
      reason: `Sub-App erkannt (${firstRunnable.relativePath})`,
      devCommand: firstRunnable.devCommand,
      desktopUrl: firstRunnable.defaultUrl,
      mobileUrl: firstRunnable.defaultUrl,
      targets,
    };
  }
  return { ...primary, targets };
}

/** Convenience wrapper required by the workbench contract. */
export async function detectProjectFramework(projectPath: string): Promise<FrameworkKind> {
  return (await detectProject(projectPath)).framework;
}
