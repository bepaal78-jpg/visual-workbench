import { useSyncExternalStore } from 'react';

/**
 * Which project version the previews show (null = the live dev server) and which one is shown
 * next to the desktop preview for comparison. Shared by the URL bar, desktop and phone panels.
 */
export interface VersionRef {
  id: string;
  name: string;
  url: string;
}

export interface VersionViewSnapshot {
  active: VersionRef | null;
  compare: VersionRef | null;
}

// Shared by all workbench windows (main + "gelöste" ones) through localStorage + the storage event.
// Version URLs point at short-lived local servers, so the main window starts fresh every launch.
const STORAGE_KEY = 'wb:version-view';
const EMPTY: VersionViewSnapshot = { active: null, compare: null };
const listeners = new Set<() => void>();

function readStored(): VersionViewSnapshot {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<VersionViewSnapshot>) : null;
    return { active: v?.active ?? null, compare: v?.compare ?? null };
  } catch {
    return EMPTY;
  }
}

const isDetachedWindow = typeof window !== 'undefined' && /(?:^#|&)detached=/.test(window.location.hash);
if (typeof window !== 'undefined' && !isDetachedWindow) {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}
let snapshot: VersionViewSnapshot = typeof window !== 'undefined' ? readStored() : EMPTY;

function apply(next: VersionViewSnapshot): void {
  if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
  snapshot = next;
  for (const l of listeners) l();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) apply(readStored());
  });
  // The AI (MCP) can switch versions too – the main process tells every window.
  window.workbench?.onVersionView?.((v) => {
    const next = { active: v?.active ?? null, compare: v?.compare ?? null };
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
    apply(next);
  });
  if (!isDetachedWindow) void window.workbench?.reportVersionView?.(snapshot)?.catch(() => undefined);
}

export function setVersionView(patch: Partial<VersionViewSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    /* storage unavailable */
  }
  void window.workbench?.reportVersionView?.(snapshot)?.catch(() => undefined);
  for (const l of listeners) l();
}

export function getVersionView(): VersionViewSnapshot {
  return snapshot;
}

export function useVersionView(): VersionViewSnapshot {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
  );
}

/** "vor 3 Tagen" style label. */
export function relativeTime(ms: number): string {
  if (!ms) return '';
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60_000);
  if (min < 1) return 'gerade eben';
  if (min < 60) return `vor ${min} Min.`;
  const h = Math.round(min / 60);
  if (h < 24) return `vor ${h} Std.`;
  const d = Math.round(h / 24);
  if (d < 31) return d === 1 ? 'gestern' : `vor ${d} Tagen`;
  return new Date(ms).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
}
