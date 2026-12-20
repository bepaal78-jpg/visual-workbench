import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import type { AppUpdateState } from '../types/workbenchApi';

/**
 * Compact header button for self-updates: invisible while everything is current, subtle pulsing
 * icon while downloading, and a glowing emerald Download button once ready (details in tooltip).
 */
export function UpdateBadge() {
  const [state, setState] = useState<AppUpdateState | null>(null);

  useEffect(() => {
    const api = window.workbench;
    if (!api?.getUpdateState) return;
    let alive = true;
    void api.getUpdateState().then((s) => alive && setState(s), () => undefined);
    const off = api.onUpdateState?.((s) => setState(s));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  if (!state) return null;
  if (state.status === 'downloading') {
    return (
      <span
        role="status"
        aria-label={`Update ${state.latest} wird heruntergeladen`}
        title={state.message || `Update ${state.latest} wird heruntergeladen …`}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-emerald-500/10 text-emerald-400"
      >
        <Download size={14} className="animate-pulse" />
      </span>
    );
  }
  if (state.status !== 'ready') return null;
  return (
    <button
      type="button"
      onClick={() => void window.workbench?.restartToUpdate?.()}
      aria-label={`Update ${state.latest} installieren und neu starten`}
      title={`Update ${state.latest} bereit – klicken zum Neustarten (aktuell ${state.current})`}
      className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-emerald-500/18 text-emerald-300 shadow-[0_0_16px_-4px_rgb(16_185_129_/_0.75)] ring-1 ring-emerald-400/35 transition-colors active:scale-[0.97] hover:bg-emerald-500/28"
    >
      <Download size={15} />
      <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-300 shadow-[0_0_6px_rgb(110_231_183)]" aria-hidden />
    </button>
  );
}
