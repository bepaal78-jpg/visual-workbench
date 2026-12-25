import { useEffect, useState, type ReactNode } from 'react';
import { Check, X } from 'lucide-react';
import { useAppUpdateState } from '../hooks/useAppUpdateState';

const GREETED_KEY = 'wb:update-greeted';

export function ProgressBar({ progress }: { progress?: number }) {
  return (
    <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/8">
      {progress === undefined ? (
        <div className="wb-update-indeterminate absolute inset-y-0 left-0 w-2/5 rounded-full bg-gradient-to-r from-emerald-500/0 via-emerald-400 to-emerald-500/0" />
      ) : (
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-emerald-400 shadow-[0_0_10px_rgb(52_211_153_/_0.6)] transition-[width] duration-300 ease-out"
          style={{ width: `${Math.max(3, Math.round(progress * 100))}%` }}
        />
      )}
    </div>
  );
}

function Logo({ size }: { size: number }) {
  return <img src="./icon.svg" alt="" width={size} height={size} className="shrink-0 rounded-[22%]" draggable={false} />;
}

/**
 * Self-update without a frozen window: a small card while the new version downloads and unpacks
 * (work goes on), a full-window install animation while the app restarts, and a short greeting
 * after the first start of the new version. Other cards of this corner come in as children and
 * are stacked above it instead of being covered.
 */
export function UpdateOverlay({ children }: { children?: ReactNode }) {
  const state = useAppUpdateState();
  const [dismissedReady, setDismissedReady] = useState<string | null>(null);
  const [greeting, setGreeting] = useState<{ from: string; to: string } | null>(null);

  const updatedFrom = state?.updatedFrom;
  const current = state?.current;
  useEffect(() => {
    if (!updatedFrom || !current) return;
    try {
      if (localStorage.getItem(GREETED_KEY) === current) return;
      localStorage.setItem(GREETED_KEY, current);
    } catch {
      /* storage off: show anyway */
    }
    setGreeting({ from: updatedFrom, to: current });
    const t = window.setTimeout(() => setGreeting(null), 5500);
    return () => window.clearTimeout(t);
  }, [updatedFrom, current]);

  if (state?.status === 'restarting') {
    return (
      <div className="fixed inset-0 z-[200] flex items-center justify-center bg-page/92 backdrop-saturate-50" role="alert" aria-live="assertive">
        <div className="wb-update-card flex w-[320px] flex-col items-center gap-5 text-center">
          <div className="relative flex h-[104px] w-[104px] items-center justify-center">
            <svg className="wb-update-ring absolute inset-0" viewBox="0 0 104 104" aria-hidden>
              <circle cx="52" cy="52" r="49" fill="none" stroke="rgb(255 255 255 / 0.07)" strokeWidth="3" />
              <circle cx="52" cy="52" r="49" fill="none" stroke="rgb(52 211 153)" strokeWidth="3" strokeLinecap="round" strokeDasharray="70 238" />
            </svg>
            <div className="wb-update-logo">
              <Logo size={64} />
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="text-[15px] font-semibold text-fg">Update auf Version {state.latest} wird installiert</div>
            <div className="text-[12.5px] text-muted">Die Workbench startet gleich neu – deine Projekte und Einstellungen bleiben erhalten.</div>
          </div>
          <ProgressBar />
        </div>
      </div>
    );
  }

  const busy = state?.status === 'downloading' || state?.status === 'installing';
  const ready = state?.status === 'ready' && state.latest && dismissedReady !== state.latest;
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-[150] flex flex-col items-end gap-2">
      {children}
      {greeting && (
        <div className="wb-update-card pointer-events-auto flex w-[300px] items-center gap-3 rounded-[12px] border border-line bg-elevated/95 p-3 shadow-[0_12px_32px_-12px_rgb(0_0_0_/_0.8)]" role="status">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-300">
            <Check size={16} />
          </div>
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-fg">Auf Version {greeting.to} aktualisiert</div>
            <div className="text-[11.5px] text-muted">Vorher {greeting.from} – alles läuft wie gewohnt.</div>
          </div>
        </div>
      )}
      {(busy || ready) && state && (
        <div className="wb-update-card pointer-events-auto w-[300px] rounded-[12px] border border-line bg-elevated/95 p-3 shadow-[0_12px_32px_-12px_rgb(0_0_0_/_0.8)]" role="status" aria-live="polite">
          <div className="mb-2.5 flex items-center gap-2.5">
            <Logo size={28} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-fg">
                {state.status === 'downloading' ? `Update ${state.latest} wird geladen` : state.status === 'installing' ? `Update ${state.latest} wird vorbereitet` : `Update ${state.latest} ist bereit`}
              </div>
              <div className="truncate text-[11.5px] text-muted">
                {state.status === 'downloading'
                  ? `${Math.round((state.progress ?? 0) * 100)} % – du kannst weiterarbeiten`
                  : state.status === 'installing'
                    ? 'Wird entpackt und geprüft …'
                    : `Aktuell ${state.current} – Neustart dauert nur wenige Sekunden`}
              </div>
            </div>
            {ready && (
              <button
                type="button"
                onClick={() => setDismissedReady(state.latest ?? null)}
                className="rounded-[6px] p-1 text-faint transition-colors hover:bg-hover hover:text-fg"
                aria-label="Später"
                title="Später (startet beim nächsten Öffnen)"
              >
                <X size={14} />
              </button>
            )}
          </div>
          {busy ? (
            <ProgressBar progress={state.status === 'downloading' ? state.progress : undefined} />
          ) : (
            <button
              type="button"
              onClick={() => void window.workbench?.restartToUpdate?.()}
              className="w-full rounded-[8px] bg-emerald-500/90 px-3 py-1.5 text-[12.5px] font-medium text-black transition-colors hover:bg-emerald-400 active:scale-[0.99]"
            >
              Jetzt neu starten
            </button>
          )}
        </div>
      )}
    </div>
  );
}
