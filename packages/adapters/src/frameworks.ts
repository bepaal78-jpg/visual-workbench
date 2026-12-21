import type { FrameworkKind } from '@visual-workbench/core';
import type { ManualReloadStrategy } from './types.js';

/**
 * Static, data-only description of how a framework's dev mode behaves.
 * The DevServerManager is generic and only consults this table.
 */
export interface FrameworkDefinition {
  framework: FrameworkKind;
  /** Adapter id from docs/05. */
  adapterId: string;
  label: string;
  /** Lines that mean "a reload/HMR cycle started". */
  reloadStartPatterns: RegExp[];
  /** Lines that mean "a reload/HMR cycle finished successfully". */
  reloadCompletePatterns: RegExp[];
  /** Lines that mean "the reload/compile failed". */
  reloadErrorPatterns: RegExp[];
  /** Lines that mean "the dev server is up" (in addition to URL detection). */
  readyPatterns: RegExp[];
  manualReload: ManualReloadStrategy;
  /**
   * When true, a watched source-file change automatically triggers the manual reload
   * strategy (Flutter's CLI does not hot reload on save by itself).
   */
  reloadOnFileChange: boolean;
  /** File extensions (lowercase, with dot) that count as source changes. Empty = all. */
  sourceExtensions: string[];
  /**
   * How long after a file change we wait for a log signal before the file watcher
   * itself declares the reload complete. Frameworks with reliable log signals get a
   * long window, unknown setups a short one.
   */
  watcherFallbackMs: number;
  defaultDesktopUrl: string | null;
}

/** Files whose change requires a (partial) native rebuild instead of hot reload. */
export const NATIVE_CHANGE_FILES: RegExp[] = [
  /(^|[\\/])AndroidManifest\.xml$/i,
  /(^|[\\/])build\.gradle(\.kts)?$/i,
  /(^|[\\/])settings\.gradle(\.kts)?$/i,
  /(^|[\\/])gradle\.properties$/i,
  /(^|[\\/])Cargo\.toml$/i,
  /(^|[\\/])tauri\.conf\.json$/i,
  /(^|[\\/])pubspec\.yaml$/i,
  /(^|[\\/])Podfile$/i,
  /(^|[\\/])Info\.plist$/i,
  /\.(cs|vb|fs)proj$/i,
  /(^|[\\/])app\.json$/i,
  /(^|[\\/])app\.config\.(js|ts)$/i,
];

const VITE_START = [/\[vite\].*(hmr update|page reload)/i];
const VITE_DONE = [/\[vite\].*(hmr update|page reload)/i, /\[vite\].*hmr invalidate/i];
const VITE_ERROR = [/\[vite\]\s+(internal server error|error\b)/i, /\[vite\].*\berror:/i, /\[plugin:[^\]]+\]/i, /Pre-transform error/i];
const URL_READY = [/\bready in \d+/i, /Local:\s+https?:\/\//i];

const WEB_EXT = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '.astro', '.html', '.css', '.scss', '.sass', '.less', '.json', '.md', '.mdx', '.svg'];

export const FRAMEWORK_DEFINITIONS: Record<FrameworkKind, FrameworkDefinition> = {
  'web-vite': {
    framework: 'web-vite',
    adapterId: 'vite-web',
    label: 'Vite (Web)',
    reloadStartPatterns: VITE_START,
    reloadCompletePatterns: VITE_DONE,
    reloadErrorPatterns: VITE_ERROR,
    readyPatterns: URL_READY,
    manualReload: 'notify',
    reloadOnFileChange: false,
    sourceExtensions: WEB_EXT,
    watcherFallbackMs: 1500,
    defaultDesktopUrl: 'http://localhost:5173',
  },
  'web-nextjs': {
    framework: 'web-nextjs',
    adapterId: 'nextjs-web',
    label: 'Next.js',
    reloadStartPatterns: [/○ Compiling/i, /\bcompiling\b/i, /wait\s+-\s+compiling/i],
    reloadCompletePatterns: [/✓ Compiled/i, /\bcompiled\b.*\bin\s+[\d.]+\s*m?s/i, /compiled (successfully|client and server)/i, /Fast Refresh (done|had to perform a full reload)/i],
    reloadErrorPatterns: [/Failed to compile/i, /⨯ .*error/i, /\berror\s+-\s+/i, /Module not found/i],
    readyPatterns: [/✓ Ready in/i, /ready - started server/i, /Local:\s+https?:\/\//i],
    manualReload: 'notify',
    reloadOnFileChange: false,
    sourceExtensions: WEB_EXT,
    watcherFallbackMs: 4000,
    defaultDesktopUrl: 'http://localhost:3000',
  },
  'web-generic': {
    framework: 'web-generic',
    adapterId: 'generic-web',
    label: 'Web (generic)',
    reloadStartPatterns: [...VITE_START, /\bcompiling\b/i, /\brebuilding\b/i, /File change detected/i],
    reloadCompletePatterns: [...VITE_DONE, /compiled successfully/i, /webpack.*compiled/i, /\bbuilt in [\d.]+\s*m?s/i, /Reloading (browsers|page)/i, /Watching for file changes/i],
    reloadErrorPatterns: [...VITE_ERROR, /Failed to compile/i, /\bERROR in\b/],
    readyPatterns: [...URL_READY, /Accepting connections at/i, /Available on:/i, /Serving!/i, /listening on/i],
    manualReload: 'notify',
    reloadOnFileChange: false,
    sourceExtensions: WEB_EXT,
    watcherFallbackMs: 800,
    defaultDesktopUrl: 'http://localhost:8080',
  },
  electron: {
    framework: 'electron',
    adapterId: 'electron',
    label: 'Electron (Renderer HMR)',
    reloadStartPatterns: [...VITE_START, /\brebuilding\b/i, /restarting electron/i],
    reloadCompletePatterns: [...VITE_DONE, /compiled successfully/i, /webpack.*compiled/i, /electron app (re)?started/i, /\bbuilt in [\d.]+\s*m?s/i],
    reloadErrorPatterns: [...VITE_ERROR, /Failed to compile/i],
    readyPatterns: [...URL_READY, /starting electron app/i, /dev server running for the electron renderer/i],
    manualReload: 'notify',
    reloadOnFileChange: false,
    sourceExtensions: WEB_EXT,
    watcherFallbackMs: 2000,
    defaultDesktopUrl: 'http://localhost:5173',
  },
  tauri: {
    framework: 'tauri',
    adapterId: 'tauri',
    label: 'Tauri',
    reloadStartPatterns: [...VITE_START, /\bCompiling\s+\S+\s+v[\d.]+/, /File .* changed\. Rebuilding application/i],
    reloadCompletePatterns: [...VITE_DONE, /Finished\s+`?dev`?\s+profile/i, /Finished dev \[/i],
    reloadErrorPatterns: [...VITE_ERROR, /error\[E\d+\]/, /error: could not compile/i],
    readyPatterns: [...URL_READY, /Running\s+`?target[\\/]/i],
    manualReload: 'notify',
    reloadOnFileChange: false,
    sourceExtensions: [...WEB_EXT, '.rs', '.toml'],
    watcherFallbackMs: 2500,
    defaultDesktopUrl: 'http://localhost:1420',
  },
  'expo-react-native': {
    framework: 'expo-react-native',
    adapterId: 'expo',
    label: 'Expo / React Native (Metro)',
    reloadStartPatterns: [/Bundling\b/i, /\bReloading apps?\b/i, /BUNDLE\s+.*\d+(\.\d+)?%/],
    reloadCompletePatterns: [/(Web|Android|iOS)\s+Bundled\s+\d+\s*ms/i, /\bBundled\s+\d+\s*ms/i, /BUNDLE\s+.*100\.0%/, /Fast Refresh/i],
    reloadErrorPatterns: [/(Web|Android|iOS) Bundling failed/i, /\bSyntaxError\b/, /Unable to resolve module/i, /error: .*\.(t|j)sx?:/i],
    readyPatterns: [/Metro waiting on/i, /Waiting on http:\/\//i, /Web is waiting on/i, /Logs for your project will appear below/i],
    manualReload: 'stdin-r',
    reloadOnFileChange: false,
    sourceExtensions: ['.js', '.jsx', '.ts', '.tsx', '.json', '.css'],
    watcherFallbackMs: 4000,
    defaultDesktopUrl: 'http://localhost:8081',
  },
  flutter: {
    framework: 'flutter',
    adapterId: 'flutter',
    label: 'Flutter',
    reloadStartPatterns: [/Performing hot (reload|restart)/i, /Initializing hot (reload|restart)/i],
    reloadCompletePatterns: [/Reloaded \d+ (of \d+ )?librar(y|ies)/i, /Restarted application in/i, /Hot reload (succeeded|performed)/i],
    reloadErrorPatterns: [/Hot (reload|restart) (was rejected|failed)/i, /Error: .*\.dart:\d+/i, /Compilation failed/i],
    readyPatterns: [/Flutter run key commands/i, /A Dart VM Service on .* is available/i, /lib[\\/]main\.dart is being served at/i, /To hot reload changes while running/i],
    manualReload: 'stdin-r',
    reloadOnFileChange: true,
    sourceExtensions: ['.dart'],
    watcherFallbackMs: 6000,
    defaultDesktopUrl: null,
  },
  'native-windows': {
    framework: 'native-windows',
    adapterId: 'native-windows',
    label: 'Native Windows (dotnet watch / Python)',
    reloadStartPatterns: [/dotnet watch.*(File changed|Building|Hot reload of changes)/i, /dotnet watch.*Restarting/i],
    reloadCompletePatterns: [/dotnet watch.*Hot reload (of changes )?succeeded/i, /dotnet watch.*Hot reload changes applied/i, /dotnet watch.*Started/i, /dotnet watch.*Build succeeded/i],
    reloadErrorPatterns: [/dotnet watch.*(Build failed|Unable to apply hot reload|error)/i, /error CS\d+/],
    readyPatterns: [/dotnet watch.*Started/i, /Now listening on/i, /Application started/i],
    manualReload: 'restart',
    reloadOnFileChange: false,
    sourceExtensions: ['.cs', '.xaml', '.razor', '.cshtml', '.vb', '.fs', '.py', '.css', '.json'],
    watcherFallbackMs: 3000,
    defaultDesktopUrl: null,
  },
  unknown: {
    framework: 'unknown',
    adapterId: 'unknown',
    label: 'Unknown',
    reloadStartPatterns: [],
    reloadCompletePatterns: [...VITE_DONE, /compiled successfully/i],
    reloadErrorPatterns: [/Failed to compile/i],
    readyPatterns: URL_READY,
    manualReload: 'notify',
    reloadOnFileChange: false,
    sourceExtensions: [],
    watcherFallbackMs: 800,
    defaultDesktopUrl: null,
  },
};

export function getFrameworkDefinition(framework: FrameworkKind): FrameworkDefinition {
  return FRAMEWORK_DEFINITIONS[framework] ?? FRAMEWORK_DEFINITIONS.unknown;
}

export type LogSignal = 'reload-start' | 'reload-complete' | 'reload-error' | 'ready' | null;

/** Classifies a single (ANSI-stripped) log line for a framework. Error wins over completion. */
export function classifyLogLine(framework: FrameworkKind, line: string): LogSignal {
  const def = getFrameworkDefinition(framework);
  if (def.reloadErrorPatterns.some((p) => p.test(line))) return 'reload-error';
  if (def.reloadCompletePatterns.some((p) => p.test(line))) return 'reload-complete';
  if (def.reloadStartPatterns.some((p) => p.test(line))) return 'reload-start';
  if (def.readyPatterns.some((p) => p.test(line))) return 'ready';
  return null;
}

/** Removes ANSI escape sequences (CSI, OSC, two-byte ESC) with a linear scan. */
export function stripAnsi(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c !== 0x1b && c !== 0x9b) {
      out += text[i++];
      continue;
    }
    const csi = c === 0x9b || text[i + 1] === '[';
    const osc = c === 0x1b && text[i + 1] === ']';
    i += c === 0x9b ? 1 : 2;
    if (csi) {
      // Parameter and intermediate bytes, then one final byte.
      while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x3f) i++;
      while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
      if (i < text.length) i++;
    } else if (osc) {
      // Until BEL or ST (ESC \).
      while (i < text.length && text.charCodeAt(i) !== 0x07 && !(text.charCodeAt(i) === 0x1b && text[i + 1] === '\\')) i++;
      i += text.charCodeAt(i) === 0x07 ? 1 : 2;
    }
  }
  return out;
}

/**
 * Extracts the first local dev URL from a log line, e.g. "Local:   http://localhost:5173/".
 * Network URLs (LAN IPs) are ignored in favour of localhost so the preview stays local.
 */
export function extractLocalUrl(line: string): string | null {
  const match = line.match(/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/[^\s'"`)\]]*)?/i);
  if (!match) return null;
  let url = match[0];
  while (/[.,;]$/.test(url)) url = url.slice(0, -1);
  url = url.replace('://0.0.0.0', '://localhost');
  // Ignore Flutter/Dart VM service and devtools endpoints – they are not the app.
  if (/\/devtools\//i.test(url) || /=\/?$/.test(url) || /\/ws\/?$/i.test(url.split('#')[0]!) || /\/ws#/i.test(url)) return null;
  if (/Dart VM Service|DevTools debugger|Debug service listening/i.test(line)) return null;
  return url;
}

export function isNativeChangeFile(filePath: string): boolean {
  return NATIVE_CHANGE_FILES.some((p) => p.test(filePath));
}

/** Directories never worth watching. */
export const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-electron',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.expo',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.dart_tool',
  'target',
  'bin',
  'obj',
  '.gradle',
  '.idea',
  '.vs',
  '.vscode',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.t3workbench-cache',
  'Pods',
]);

export function isIgnoredPath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]+/);
  if (parts.some((p) => IGNORED_DIRECTORIES.has(p))) return true;
  const base = parts[parts.length - 1] ?? '';
  if (base === '.t3workbench.json') return true;
  if (/(~|\.swp|\.swx|\.tmp|\.log)$/i.test(base) || base.startsWith('.#')) return true;
  return false;
}
