import type {
  AnnotationStatus,
  DevServerState,
  FrameworkKind,
  UIAnnotation,
} from '@visual-workbench/core';

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export const FRAMEWORK_LABELS: Record<FrameworkKind, string> = {
  'web-vite': 'Vite',
  'web-nextjs': 'Next.js',
  'web-generic': 'Web',
  electron: 'Electron',
  tauri: 'Tauri',
  'expo-react-native': 'Expo / React Native',
  flutter: 'Flutter',
  'native-windows': 'Windows nativ',
  unknown: 'Unbekannt',
};

export const DEV_STATUS_LABELS: Record<DevServerState['status'], string> = {
  idle: 'Bereit',
  starting: 'Startet…',
  running: 'Läuft',
  reloading: 'Reload…',
  error: 'Fehler',
  stopped: 'Gestoppt',
};

export type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'ai';

export const DEV_STATUS_TONE: Record<DevServerState['status'], Tone> = {
  idle: 'neutral',
  starting: 'warn',
  running: 'ok',
  reloading: 'warn',
  error: 'danger',
  stopped: 'neutral',
};

export const ANNOTATION_STATUS_LABELS: Record<AnnotationStatus, string> = {
  open: 'Offen',
  queued: 'In Queue',
  in_progress: 'In Arbeit',
  resolved: 'Erledigt',
};

export const ANNOTATION_STATUS_TONE: Record<AnnotationStatus, Tone> = {
  open: 'accent',
  queued: 'warn',
  in_progress: 'ai',
  resolved: 'ok',
};

export function annotationTone(a: Pick<UIAnnotation, 'author' | 'surface'>): Tone {
  if (a.author === 'ai') return 'ai';
  return a.surface === 'desktop' ? 'accent' : 'ok';
}

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** Same folder? Compare paths without trailing slashes and case. */
export function normPath(path: string): string {
  return path.replace(/[\\/]+$/, '').toLowerCase();
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '–';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'nie';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 'nie';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return 'gerade eben';
  if (s < 60) return `vor ${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `vor ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `vor ${h} h`;
  return new Date(iso).toLocaleDateString('de-DE');
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
}

/** Short, human readable URL for toolbars: host:port/path, data-URLs collapsed. */
export function displayUrl(url: string | null | undefined): string {
  if (!url) return '';
  if (url.startsWith('data:')) return 'demo://browser-vorschau';
  return url;
}

export function urlPath(url: string | null | undefined): string {
  if (!url) return '/';
  if (url.startsWith('data:')) return '/';
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}${u.hash}` || '/';
  } catch {
    return url;
  }
}

/**
 * Page identity of a preview URL for markings. The project's own pages (localhost, LAN, the dev server's
 * host) keep their path only, so markings survive a port change of the dev server. Any other site
 * carries its origin: "/" on one site is not "/" on another.
 */
export function pageRoute(url: string | null | undefined, devUrls: Array<string | null | undefined> = []): string {
  const path = urlPath(url);
  if (!url || url.startsWith('data:')) return path;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return path;
    const h = u.hostname.toLowerCase();
    const local =
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      h === '127.0.0.1' ||
      h === '[::1]' ||
      h === '0.0.0.0' ||
      /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(h) ||
      devUrls.some((d) => {
        try {
          return !!d && new URL(d).hostname.toLowerCase() === h;
        } catch {
          return false;
        }
      });
    return local ? path : `${u.origin}${path}`;
  } catch {
    return path;
  }
}

export function hostOf(url: string | null | undefined): string {
  if (!url) return '';
  if (url.startsWith('data:')) return 'demo';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Keeps origin of `base`, takes path/search/hash of `source`. */
export function syncRoute(source: string, base: string): string | null {
  try {
    const s = new URL(source);
    const b = new URL(base);
    if (!/^https?:$/.test(s.protocol) || !/^https?:$/.test(b.protocol)) return null;
    return `${b.origin}${s.pathname}${s.search}${s.hash}`;
  } catch {
    return null;
  }
}

export function normalizeUrlInput(value: string): string {
  const v = value.trim();
  if (!v) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return v;
  if (v.startsWith('/')) return v;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+(\.[\w-]+)+)(:\d+)?(\/|$)/i.test(v)) return `http://${v}`;
  return v;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return !['checkbox', 'radio', 'button', 'range', 'submit'].includes(type);
  }
  return false;
}
