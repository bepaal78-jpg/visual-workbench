import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AppWindow, ExternalLink, Globe, Play, RotateCw, SquareArrowDownLeft } from 'lucide-react';
import type { CaptureResult } from '@visual-workbench/core';
import type { NativeDockView } from '../../preload/api';
import { Button, EmptyState } from './ui';

/**
 * The desktop preview for real desktop apps (Electron, Tauri, .NET, Flutter for Windows):
 * main docks the app's own window exactly over this element (nativeDock.ts). Nothing is mirrored –
 * the user sees and uses the real app, 1:1.
 *
 * This component only reports where the panel is. The app window is hidden (bounds null) while
 * a Workbench popup (menu, dialog, palette) overlaps it, while marking (a frozen screenshot is shown
 * then, so markings work like on web pages) and when the panel is gone.
 */

/** Workbench popups that must stay visible above the docked app. */
const OVERLAY_SELECTOR =
  '[role="dialog"],[role="menu"],[role="listbox"],[data-wb-overlay],.wb-dropdown-glass,.wb-dialog-backdrop,.wb-t3-island-layer[data-open]';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function intersects(a: Rect, b: DOMRect): boolean {
  return b.width > 0 && b.height > 0 && a.x < b.right && a.x + a.width > b.left && a.y < b.bottom && a.y + a.height > b.top;
}

export function useNativeBounds(el: HTMLElement | null, active: boolean, onCovered?: (covered: boolean) => void, designWidth = 0): void {
  const coveredCb = useRef(onCovered);
  coveredCb.current = onCovered;
  useEffect(() => {
    const api = window.workbench;
    if (!api?.setNativeDockBounds) return;
    if (!el || !active) {
      void api.setNativeDockBounds(null).catch(() => undefined);
      return;
    }
    let raf = 0;
    let last = '';
    let rescan = true;
    const observed = new Set<Element>();
    const push = (b: (Rect & { dpr: number; designWidth: number }) | null): void => {
      const key = JSON.stringify(b);
      if (key === last) return;
      last = key;
      void api.setNativeDockBounds!(b).catch(() => undefined);
    };
    const place = (): void => {
      raf = 0;
      if (rescan) {
        rescan = false;
        // A neighbouring panel growing moves this element without resizing it.
        document.querySelectorAll('[data-panel], [data-panel-group]').forEach((p) => {
          if (observed.has(p)) return;
          observed.add(p);
          ro.observe(p);
        });
      }
      const r = el.getBoundingClientRect();
      // Clip to the window (the stage may be partly scrolled out).
      const x = Math.max(0, r.left);
      const y = Math.max(0, r.top);
      const rect = { x, y, width: Math.min(window.innerWidth, r.right) - x, height: Math.min(window.innerHeight, r.bottom) - y };
      const visible = rect.width >= 2 && rect.height >= 2 && !document.hidden && (el.checkVisibility?.({ visibilityProperty: true } as CheckVisibilityOptions) ?? true);
      const covered =
        visible &&
        [...document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)].some((o) => !el.contains(o) && !o.contains(el) && intersects(rect, o.getBoundingClientRect()));
      coveredCb.current?.(covered);
      push(visible && !covered ? { ...rect, dpr: window.devicePixelRatio || 1, designWidth } : null);
    };
    const schedule = (): void => {
      if (!document.hidden && !raf) raf = requestAnimationFrame(place);
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    // Popups and layout changes: re-check only when not hidden (coalesced to one per frame).
    const mo = new MutationObserver((records) => {
      if (document.hidden) return;
      let relevant = false;
      for (let i = 0; i < records.length; i++) {
        const r = records[i]!;
        if (r.type === 'attributes' || r.addedNodes.length > 0 || r.removedNodes.length > 0) {
          relevant = true;
          break;
        }
      }
      if (!relevant) return;
      rescan = true;
      schedule();
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'data-open', 'data-wb-page'] });
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', schedule);
    place();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', schedule);
      void api.setNativeDockBounds!(null).catch(() => undefined);
    };
  }, [el, active, designWidth]);
}

/** Largest box of the given aspect ratio inside `w`×`h` (whole device pixels). */
export function fitAspect(w: number, h: number, aspect: number | null): { width: number; height: number } {
  if (!aspect || !(aspect > 0) || w <= 0 || h <= 0) return { width: Math.max(0, Math.floor(w)), height: Math.max(0, Math.floor(h)) };
  const width = Math.min(w, h * aspect);
  return { width: Math.floor(width), height: Math.floor(width / aspect) };
}

/**
 * Where the docked app lives. `aspect` = the chosen desktop format (16:9, 16:10 …; null = fill):
 * the app window gets exactly that shape, centred like the web preview.
 * `frozen` = screenshot shown while marking (children = AnnotationOverlay).
 */
export function NativeAppStage({
  frozen,
  aspect,
  designWidth,
  children,
}: {
  frozen: CaptureResult | null;
  aspect: number | null;
  /** The format's width (1920 …): the app lays out at that width, scaled into the panel. 0 = natural. */
  designWidth: number;
  children?: ReactNode;
}) {
  const [outer, setOuter] = useState<HTMLDivElement | null>(null);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [covered, setCovered] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (!outer) return;
    const PAD = aspect ? 12 : 0;
    const measure = (): void => {
      const r = outer.getBoundingClientRect();
      const next = fitAspect(r.width - PAD * 2, r.height - PAD * 2, aspect);
      setSize((s) => (s && s.width === next.width && s.height === next.height ? s : next));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(outer);
    measure();
    return () => ro.disconnect();
  }, [outer, aspect]);
  useNativeBounds(el, !frozen && !!size, setCovered, designWidth);
  return (
    <div ref={setOuter} className="absolute inset-0 flex items-center justify-center overflow-hidden bg-canvas">
      <div
        ref={setEl}
        className={`relative overflow-hidden ${aspect ? 'rounded-[3px] shadow-[0_0_0_1px_rgba(255,255,255,0.06)]' : ''}`}
        style={size ? { width: size.width, height: size.height } : { width: '100%', height: '100%' }}
      >
      {frozen ? (
        <div className="relative h-full w-full">
          <img
            src={`data:image/png;base64,${frozen.pngBase64}`}
            alt="App (Standbild zum Markieren)"
            draggable={false}
            className="absolute inset-0 h-full w-full select-none"
          />
          {children}
        </div>
      ) : covered ? null : (
        <div className="flex h-full w-full items-center justify-center text-[11px] text-faint">
          <RotateCw size={12} className="mr-1.5 animate-spin" /> App-Fenster wird eingebettet …
        </div>
      )}
      </div>
    </div>
  );
}

/** Freezes the docked app into a screenshot while marking is on (the real window can't carry overlays). */
export function useFrozenNativeShot(on: boolean): CaptureResult | null {
  const [shot, setShot] = useState<CaptureResult | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    const id = ++seq.current;
    if (!on) {
      setShot(null);
      return;
    }
    void window.workbench
      ?.capturePreview('desktop', false)
      .then((c) => {
        if (seq.current === id) setShot(c);
      })
      .catch(() => undefined);
  }, [on]);
  return on ? shot : null;
}

/** Status for a desktop app that is not docked (yet). */
export function NativeAppStatus({
  dock,
  devStatus,
  hasWebUrl,
  onStart,
  onUseWeb,
}: {
  dock: NativeDockView;
  devStatus: string;
  hasWebUrl: boolean;
  onStart: () => void;
  onUseWeb: () => void;
}) {
  const redock = () => void window.workbench?.nativeDockAction?.('redock');
  if (dock.status === 'released') {
    return (
      <EmptyState
        icon={<ExternalLink size={18} />}
        title="App läuft als eigenes Fenster"
        description={dock.title ? `„${dock.title}“ ist ausgelöst. Hol sie jederzeit zurück in die Workbench.` : undefined}
        action={
          <Button variant="primary" icon={<SquareArrowDownLeft size={13} />} onClick={redock}>
            Wieder einbetten
          </Button>
        }
      />
    );
  }
  if (dock.status === 'unsupported') {
    return <EmptyState icon={<AppWindow size={18} />} title="Native Einbettung nicht verfügbar" description={dock.detail || undefined} />;
  }
  if (dock.status === 'notfound') {
    return (
      <EmptyState
        icon={<AppWindow size={18} />}
        title="App-Fenster nicht gefunden"
        description={dock.detail || undefined}
        action={
          <div className="flex gap-2">
            <Button variant="primary" icon={<RotateCw size={13} />} onClick={redock}>
              Erneut suchen
            </Button>
            {hasWebUrl && (
              <Button icon={<Globe size={13} />} onClick={onUseWeb}>
                Web-Ansicht
              </Button>
            )}
          </div>
        }
      />
    );
  }
  const running = devStatus === 'running' || devStatus === 'starting' || devStatus === 'reloading';
  if (!running) {
    return (
      <EmptyState
        icon={<AppWindow size={18} />}
        title="Desktop-App"
        description="Die echte App wird hier eingebettet – genau wie auf dem PC, mit ihrem eigenen Fenster."
        action={
          <Button variant="primary" icon={<Play size={13} />} onClick={onStart}>
            App starten
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={<RotateCw size={18} className="animate-spin" />}
      title="App startet …"
      description={dock.detail || 'Warte auf das App-Fenster …'}
      action={
        hasWebUrl ? (
          <Button size="sm" icon={<Globe size={13} />} onClick={onUseWeb}>
            Solange Web-Ansicht
          </Button>
        ) : undefined
      }
    />
  );
}
