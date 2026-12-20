import { useEffect, useState } from 'react';
import type { DetachablePanel } from '../types/workbenchApi';

/** `#detached=desktop` → this window shows only that panel (a "gelöstes" Fenster). */
export function detachedPanelOfThisWindow(): DetachablePanel | null {
  const m = /(?:^#|&)detached=(chat|desktop|mobile)\b/.exec(window.location.hash);
  return (m?.[1] as DetachablePanel | undefined) ?? null;
}

export const DETACHED_PANEL = detachedPanelOfThisWindow();

export const PANEL_WINDOW_LABELS: Record<DetachablePanel, string> = {
  chat: 'Chat',
  desktop: 'Desktop',
  mobile: 'Handy',
};

/** Panels currently living in their own window (kept in sync by the main process). */
export function useDetachedPanels(): DetachablePanel[] {
  const [panels, setPanels] = useState<DetachablePanel[]>([]);
  useEffect(() => {
    const api = window.workbench;
    if (!api?.getDetachedPanels || !api.onDetachedPanels) return;
    let alive = true;
    void api.getDetachedPanels().then((p) => alive && setPanels(p)).catch(() => undefined);
    const off = api.onDetachedPanels((p) => setPanels(p));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return panels;
}
