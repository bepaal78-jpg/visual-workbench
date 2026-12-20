import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/*
 * Keep-alive host: heavy <webview>s (the embedded T3 UI) are rendered ONCE, outside the layout
 * trees, and only positioned over whatever "slot" currently stands in for them. Switching between
 * the 21:9 and 16:9 layouts, collapsing or moving panels therefore never remounts the webview –
 * T3 keeps its page, scroll position and streaming state instead of showing its loading screen.
 *
 * Positioning is purely event-driven (ResizeObserver on the slot and every resizable panel,
 * window resize) – no animation-frame polling, so it costs nothing while idle.
 */

type SlotRegistry = {
  register(name: string, el: HTMLElement): void;
  unregister(name: string, el: HTMLElement): void;
};

const KeepAliveContext = createContext<SlotRegistry | null>(null);
/** false = slots below are on a hidden page: they keep their layout but never claim the keep-alive content. */
export const KeepAliveSlotsActive = createContext(true);

interface HostEntry {
  name: string;
  render: () => ReactNode;
}

export function KeepAliveProvider({ entries, children }: { entries: HostEntry[]; children: ReactNode }) {
  const [slots, setSlots] = useState<Record<string, HTMLElement | null>>({});
  // Stable registry; an old slot unregistering after a new one registered must not clear it.
  const registry = useRef<SlotRegistry>({
    register: (name, el) => setSlots((prev) => (prev[name] === el ? prev : { ...prev, [name]: el })),
    unregister: (name, el) => setSlots((prev) => (prev[name] !== el ? prev : { ...prev, [name]: null })),
  });
  return (
    <KeepAliveContext.Provider value={registry.current}>
      {children}
      {entries.map((e) => (
        <HostFrame key={e.name} slot={slots[e.name] ?? null}>
          {e.render()}
        </HostFrame>
      ))}
    </KeepAliveContext.Provider>
  );
}

function HostFrame({ slot, children }: { slot: HTMLElement | null; children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  // Only mount the content once a slot asked for it; afterwards keep it mounted for good.
  const [everShown, setEverShown] = useState(false);
  useEffect(() => {
    if (slot) setEverShown(true);
  }, [slot]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    if (!slot) {
      // Keep the page alive but out of sight and out of the hit-testing path.
      frame.style.visibility = 'hidden';
      frame.style.pointerEvents = 'none';
      return;
    }
    let raf = 0;
    let rescan = true;
    const observed = new Set<Element>();
    const place = () => {
      raf = 0;
      if (rescan) {
        rescan = false;
        // A sibling panel growing moves the slot without resizing it: watch every resizable panel.
        document.querySelectorAll('[data-panel], [data-panel-group]').forEach((el) => {
          if (observed.has(el)) return;
          observed.add(el);
          ro.observe(el);
        });
      }
      const r = slot.getBoundingClientRect();
      const hidden = r.width < 12 || r.height < 12;
      frame.style.left = `${r.left}px`;
      frame.style.top = `${r.top}px`;
      frame.style.width = `${Math.max(0, r.width)}px`;
      frame.style.height = `${Math.max(0, r.height)}px`;
      frame.style.visibility = hidden ? 'hidden' : 'visible';
      frame.style.pointerEvents = hidden ? 'none' : 'auto';
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(slot);
    place();
    // Panels appear/disappear when layouts change: rescan only when a panel element changes
    // (ignores unrelated UI updates like logs, badges, toasts, typing).
    const root = slot.closest('[data-keepalive-root]') ?? document.body;
    const hasPanelNode = (nodes: NodeList): boolean => {
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i]!;
        if (n.nodeType !== 1) continue;
        const el = n as Element;
        if (el.hasAttribute('data-panel') || el.hasAttribute('data-panel-group') || el.querySelector('[data-panel], [data-panel-group]')) {
          return true;
        }
      }
      return false;
    };
    const mo = new MutationObserver((records) => {
      if (document.hidden) return;
      for (let i = 0; i < records.length; i++) {
        const r = records[i]!;
        if (hasPanelNode(r.addedNodes) || hasPanelNode(r.removedNodes)) {
          rescan = true;
          schedule();
          return;
        }
      }
    });
    mo.observe(root, { childList: true, subtree: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [slot]);

  return (
    <div
      ref={frameRef}
      className="wb-keepalive-frame fixed z-[5] flex min-h-0 min-w-0 flex-col overflow-hidden"
      style={{ left: 0, top: 0, width: 0, height: 0, visibility: 'hidden' }}
    >
      {everShown ? children : null}
    </div>
  );
}

/**
 * Stand-in for a keep-alive panel. Inside a KeepAliveProvider it only reserves the space; without one
 * (e.g. a detached window) it renders `fallback` inline.
 */
export function KeepAliveSlot({ name, fallback, className }: { name: string; fallback: () => ReactNode; className?: string }) {
  const ctx = useContext(KeepAliveContext);
  const active = useContext(KeepAliveSlotsActive);
  const current = useRef<HTMLDivElement | null>(null);
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      if (current.current && (current.current !== el || !active)) ctx?.unregister(name, current.current);
      current.current = el;
      if (el && active) ctx?.register(name, el);
    },
    [ctx, name, active],
  );
  if (!ctx) return <>{fallback()}</>;
  return <div ref={ref} className={className ?? 'h-full w-full min-h-0 min-w-0'} data-keepalive-slot={name} />;
}
