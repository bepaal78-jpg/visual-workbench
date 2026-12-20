import { useSyncExternalStore } from 'react';
import type { NativeDockView } from '../../preload/api';

/**
 * State of the native app window docked into the desktop preview (main/nativeDock.ts).
 * One subscription per Workbench window.
 */
const OFF: NativeDockView = { wanted: false, status: 'off', mode: null, title: null, exe: null, pid: null, detail: null };
let snapshot: NativeDockView = OFF;
const listeners = new Set<() => void>();
let started = false;

function emit(): void {
  for (const l of listeners) l();
}

function start(): void {
  if (started) return;
  started = true;
  const api = window.workbench;
  if (!api?.getNativeDock) return;
  void api
    .getNativeDock()
    .then((s) => {
      snapshot = s;
      emit();
    })
    .catch(() => undefined);
  api.onNativeDock?.((s) => {
    snapshot = s;
    emit();
  });
}

function subscribe(cb: () => void): () => void {
  start();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useNativeDock(): NativeDockView {
  return useSyncExternalStore(subscribe, () => snapshot);
}
