import { useSyncExternalStore } from 'react';

/**
 * Eye toggles: which workspace panels are hidden. The mounted layout (21:9 or 16:9) owns the
 * panels and publishes their state + a toggle here; the header renders the eye buttons from it.
 */
export type PanelKey = 'chat' | 'desktop' | 'mobile' | 'bottom';

export const PANEL_LABELS: Record<PanelKey, string> = {
  chat: 'Chat',
  desktop: 'Desktop-Ansicht',
  mobile: 'Handy-Ansicht',
  bottom: 'Untere Leiste',
};

export interface PanelVisibilitySnapshot {
  hidden: Record<PanelKey, boolean>;
  toggle: ((key: PanelKey) => void) | null;
}

const EMPTY: PanelVisibilitySnapshot = {
  hidden: { chat: false, desktop: false, mobile: false, bottom: false },
  toggle: null,
};

let snapshot: PanelVisibilitySnapshot = EMPTY;
const listeners = new Set<() => void>();

export function publishPanelVisibility(next: PanelVisibilitySnapshot | null): void {
  const value = next ?? EMPTY;
  const same =
    value.toggle === snapshot.toggle &&
    (Object.keys(value.hidden) as PanelKey[]).every((k) => value.hidden[k] === snapshot.hidden[k]);
  if (same) return;
  snapshot = value;
  for (const l of listeners) l();
}

/** Shows a hidden panel; also works while the layout is still becoming active (whiteboard → preview). */
export function showPanel(key: PanelKey): void {
  if (snapshot.toggle) {
    if (snapshot.hidden[key]) snapshot.toggle(key);
    return;
  }
  const once = (): void => {
    if (!snapshot.toggle) return;
    listeners.delete(once);
    if (snapshot.hidden[key]) snapshot.toggle(key);
  };
  listeners.add(once);
  window.setTimeout(() => listeners.delete(once), 3000);
}

export function usePanelVisibility(): PanelVisibilitySnapshot {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => snapshot,
  );
}
