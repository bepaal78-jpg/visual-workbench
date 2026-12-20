import { useEffect, useRef, useState } from 'react';
import { AppWindow, Check, MessageSquare, Monitor, PanelTopClose, Smartphone } from 'lucide-react';
import type { DetachablePanel } from '../types/workbenchApi';
import { DETACHED_PANEL, PANEL_WINDOW_LABELS, useDetachedPanels } from '../state/windowPanels';
import { useWorkbench } from '../state/WorkbenchContext';
import { Button, IconButton, MENU_ITEM, POPOVER_SURFACE } from './ui';

/** "Lösen": moves the panel into its own window – inside that window it brings it back. */
export function DetachButton({ panel, className }: { panel: DetachablePanel; className?: string }) {
  const { api, run } = useWorkbench();
  if (!api.detachPanel || !api.attachPanel) return null;
  const inOwnWindow = DETACHED_PANEL === panel;
  return (
    <IconButton
      size="xs"
      data-detach={panel}
      className={className}
      label={inOwnWindow ? 'Zurück ins Workbench-Fenster' : `${PANEL_WINDOW_LABELS[panel]} lösen – eigenes Fenster`}
      onClick={() =>
        void run(inOwnWindow ? 'Fenster andocken' : 'Fenster lösen', () => (inOwnWindow ? api.attachPanel!(panel) : api.detachPanel!(panel)))
      }
    >
      {inOwnWindow ? <PanelTopClose size={12} /> : <AppWindow size={12} />}
    </IconButton>
  );
}

/** Shown in the workbench window where a detached panel used to be. */
export function DetachedPlaceholder({ panel }: { panel: DetachablePanel }) {
  const { api, run } = useWorkbench();
  return (
    <div className="wb-card flex h-full min-h-0 flex-col items-center justify-center gap-3 bg-canvas px-4 text-center">
      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/14 text-accent-ink">
        <AppWindow size={18} />
      </span>
      <div className="text-[13px] font-medium text-fg">{PANEL_WINDOW_LABELS[panel]} läuft in eigenem Fenster</div>
      <div className="flex gap-2">
        <Button size="sm" variant="subtle" onClick={() => void run('Fenster zeigen', async () => api.detachPanel?.(panel))}>
          Fenster zeigen
        </Button>
        <Button size="sm" variant="primary" onClick={() => void run('Fenster andocken', async () => api.attachPanel?.(panel))}>
          Zurückholen
        </Button>
      </div>
    </div>
  );
}

const MENU_PANELS: { panel: DetachablePanel; icon: typeof Monitor }[] = [
  { panel: 'chat', icon: MessageSquare },
  { panel: 'desktop', icon: Monitor },
  { panel: 'mobile', icon: Smartphone },
];

/** Header menu: T3 Code, Desktop or Handy as its own window (or back into the workbench). */
export function DetachMenu() {
  const { api, run } = useWorkbench();
  const detached = useDetachedPanels();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  if (!api.detachPanel || !api.attachPanel) return null;
  return (
    <div ref={rootRef} className="relative">
      <IconButton size="md" label="Fenster lösen" data-detach-menu onClick={() => setOpen((o) => !o)}>
        <AppWindow size={15} />
        {detached.length > 0 && <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent" />}
      </IconButton>
      {open && (
        <div className={`${POPOVER_SURFACE} absolute top-full right-0 z-50 mt-1.5 w-60 p-1`}>
          <div className="px-2 pt-1 pb-1.5 text-[11px] text-faint">Als eigenes Fenster</div>
          {MENU_PANELS.map(({ panel, icon: Icon }) => {
            const isOut = detached.includes(panel);
            return (
              <div key={panel} className="flex items-center gap-1">
                <button
                  type="button"
                  className={MENU_ITEM}
                  onClick={() => {
                    setOpen(false);
                    void run('Fenster lösen', () => api.detachPanel!(panel));
                  }}
                >
                  <Icon size={14} />
                  <span className="flex-1">{PANEL_WINDOW_LABELS[panel]}</span>
                  {isOut && <Check size={13} className="text-ok" />}
                </button>
                {isOut && (
                  <IconButton
                    size="xs"
                    label="Zurückholen"
                    onClick={() => {
                      setOpen(false);
                      void run('Fenster andocken', () => api.attachPanel!(panel));
                    }}
                  >
                    <PanelTopClose size={12} />
                  </IconButton>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
