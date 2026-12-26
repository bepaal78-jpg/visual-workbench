import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import type { WebviewElement } from '../types/webview';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { Button } from './ui';
import { CHAT_GUARD_JS, ISLAND_CLOSED, ISLAND_CLOSING, ISLAND_ESC, ISLAND_HINT, ISLAND_HOST_JS, ISLAND_KEEP_MS, ISLAND_OPEN, ISLAND_ROUTE, PREWARM_JS, navigateJs } from '../lib/t3Island';

/*
 * The REAL T3 Code UI as the left half of the Workbench window. The T3 desktop app's local server
 * serves its web UI; the Workbench is one more paired client (see main/t3Embed.ts). Everything in
 * here – chats, projects, models, streaming – is T3 itself, so both apps always show the same data.
 *
 * T3 opens settings, usage & co. as a floating "island" (route modal, `[data-app-modal]`) over its whole
 * window. In the narrow chat column that would be squeezed, so:
 *  - the chat view never shows such a modal (hidden by CSS) and steps back to the chat right away;
 *  - a second T3 view over the whole Workbench window (transparent, same session) shows only the island.
 * The chat column never moves or resizes, so nothing flickers.
 */

type ConsoleEvent = Event & { message?: string };

export function T3EmbedPanel() {
  const { t3Embed, retryT3Embed } = useWorkbenchState();
  const ref = useRef<WebviewElement | null>(null);
  // The webview's `src` is only the START url. Later navigation is driven by T3 itself and by the
  // main process (`loadURL`); changing `src` on every state update would reload the page.
  const [startUrl, setStartUrl] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);

  // ---- island view state ----
  const islandRef = useRef<WebviewElement | null>(null);
  /** Start URL of the island view (null = not created). */
  const [islandSrc, setIslandSrc] = useState<string | null>(null);
  /** User asked for an island (backdrop shows at once). */
  const [islandWanted, setIslandWanted] = useState(false);
  /** T3's modal is mounted in the island view (view becomes visible). */
  const [islandShown, setIslandShown] = useState(false);
  /** Counts hints that the island is about to be used (restarts the idle timer). */
  const [islandUse, setIslandUse] = useState(0);
  const islandReady = useRef(false);
  const islandSrcRef = useRef<string | null>(null);
  islandSrcRef.current = islandSrc;
  const pendingRoute = useRef<string | null>(null);
  const wantedRef = useRef(false);

  useEffect(() => {
    if (!startUrl && t3Embed?.phase === 'ready' && t3Embed.url) setStartUrl(t3Embed.url);
  }, [startUrl, t3Embed?.phase, t3Embed?.url]);

  const openIsland = useCallback((url: string) => {
    wantedRef.current = true;
    setIslandWanted(true);
    const view = islandRef.current;
    if (view && islandReady.current) {
      void view.executeJavaScript(navigateJs(url)).catch(() => undefined);
    } else if (!islandSrcRef.current) {
      setIslandSrc(url);
    } else {
      pendingRoute.current = url;
    }
  }, []);

  const closeIsland = useCallback(() => {
    wantedRef.current = false;
    pendingRoute.current = null;
    setIslandWanted(false);
    ref.current?.focus();
  }, []);

  // Chat view: focus tracking + guard against route modals.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    const guard = () => {
      try {
        void el.executeJavaScript(CHAT_GUARD_JS).catch(() => undefined);
      } catch {
        return; // not attached yet – dom-ready follows
      }
    };
    // Not loaded up front: the view is a complete second T3 page (over 100 MB) that most sessions never need.
    const warm = () => {
      setIslandUse((n) => n + 1);
      if (islandSrcRef.current) return;
      try {
        setIslandSrc(new URL('/', el.getURL()).href);
      } catch {
        /* not attached yet */
      }
    };
    const onConsole = (e: Event) => {
      const msg = (e as ConsoleEvent).message ?? '';
      if (msg.startsWith(ISLAND_ROUTE)) openIsland(msg.slice(ISLAND_ROUTE.length));
      else if (msg === ISLAND_HINT) warm();
      else if (msg === ISLAND_ESC && wantedRef.current) dismissRef.current();
    };
    el.addEventListener('focus', onFocus);
    el.addEventListener('blur', onBlur);
    el.addEventListener('dom-ready', guard);
    el.addEventListener('did-finish-load', guard);
    el.addEventListener('console-message', onConsole);
    // The page may already be loaded when this effect runs (dom-ready missed).
    guard();
    return () => {
      el.removeEventListener('focus', onFocus);
      el.removeEventListener('blur', onBlur);
      el.removeEventListener('dom-ready', guard);
      el.removeEventListener('did-finish-load', guard);
      el.removeEventListener('console-message', onConsole);
    };
  }, [startUrl, openIsland]);

  // Unused for a while: free the island view.
  useEffect(() => {
    if (!islandSrc || islandWanted || islandShown) return;
    const id = window.setTimeout(() => {
      islandReady.current = false;
      setIslandSrc(null);
    }, ISLAND_KEEP_MS);
    return () => window.clearTimeout(id);
  }, [islandSrc, islandWanted, islandShown, islandUse]);

  // Island view: show when T3's modal is there, hide the moment it closes.
  useEffect(() => {
    const view = islandRef.current;
    if (!view || !islandSrc) return;
    const onReady = () => {
      void view.executeJavaScript(ISLAND_HOST_JS).catch(() => undefined);
      islandReady.current = true;
      const next = pendingRoute.current;
      pendingRoute.current = null;
      if (next) void view.executeJavaScript(navigateJs(next)).catch(() => undefined);
      // Nobody waiting: load the route modals once in the background, so the first open is instant.
      else if (!wantedRef.current) void view.executeJavaScript(PREWARM_JS).catch(() => undefined);
    };
    const onConsole = (e: Event) => {
      const msg = (e as ConsoleEvent).message ?? '';
      if (msg === ISLAND_OPEN) {
        if (wantedRef.current) setIslandShown(true);
      } else if (msg === ISLAND_CLOSING) {
        // Give chat back at once; the view stays visible until T3's exit animation is done.
        if (wantedRef.current) closeIsland();
      } else if (msg === ISLAND_CLOSED) {
        setIslandShown(false);
        if (wantedRef.current) closeIsland();
      }
    };
    view.addEventListener('dom-ready', onReady);
    view.addEventListener('did-finish-load', onReady);
    view.addEventListener('console-message', onConsole);
    return () => {
      view.removeEventListener('dom-ready', onReady);
      view.removeEventListener('did-finish-load', onReady);
      view.removeEventListener('console-message', onConsole);
    };
  }, [islandSrc, closeIsland]);

  // Esc / backdrop click (e.g. while the island view is still loading).
  const dismiss = useCallback(() => {
    const view = islandRef.current;
    if (view && islandReady.current) void view.executeJavaScript('history.back()').catch(() => undefined);
    closeIsland();
  }, [closeIsland]);

  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  // Focus the island once it is actually visible (a hidden webview cannot take focus).
  useEffect(() => {
    if (!islandWanted || !islandShown) return;
    const id = requestAnimationFrame(() => islandRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [islandWanted, islandShown]);

  useEffect(() => {
    if (!islandWanted) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [islandWanted, dismiss]);


  const phase = t3Embed?.phase ?? 'connecting';
  const showOverlay = !startUrl || phase !== 'ready';
  const booting = phase === 'offline' && /startet/i.test(t3Embed?.detail ?? '');
  const loading = phase === 'connecting' || phase === 'pairing' || booting;

  return (
    <div
      data-panel-focus="chat"
      tabIndex={-1}
      data-focused={focused ? 'true' : undefined}
      className="relative flex h-full min-h-0 min-w-0 flex-col bg-canvas outline-none"
    >
      {startUrl && (
        <webview
          ref={ref}
          data-surface="t3"
          src={startUrl}
          partition="persist:wb-t3"
          // Without it Electron drops links with a new window before the main process can open them in the browser.
          allowpopups={'true' as unknown as boolean}
          className="h-full w-full flex-1 bg-canvas"
          style={{ display: 'flex' }}
        />
      )}
      {showOverlay && (
        <div
          className={
            startUrl
              ? 'absolute inset-x-0 top-0 z-10 flex items-center gap-2 border-b border-line bg-canvas/95 px-3 py-1.5 text-xs text-muted'
              : 'flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted'
          }
        >
          {loading && <LoaderCircle className="size-4 animate-spin text-accent" />}
          <span className={startUrl ? 'min-w-0 flex-1 truncate' : 'max-w-xs'}>{t3Embed?.detail ?? 'Verbinde mit dem Chat …'}</span>
          {!loading && (
            <Button size="sm" variant="ghost" onClick={() => void retryT3Embed()}>
              <RefreshCw className="size-3.5" /> Erneut verbinden
            </Button>
          )}
        </div>
      )}
      {islandSrc &&
        createPortal(
          <div className="wb-t3-island-layer" data-open={islandWanted ? 'true' : undefined}>
            <div className="wb-t3-island-dim fixed inset-0 bg-black/75 backdrop-blur-xs" onMouseDown={dismiss}>
              {islandWanted && !islandShown && (
                <div className="flex h-full items-center justify-center">
                  <LoaderCircle className="wb-t3-island-spinner size-5 animate-spin text-muted" />
                </div>
              )}
            </div>
            <webview
              ref={islandRef}
              src={islandSrc}
              partition="persist:wb-t3"
              allowpopups={'true' as unknown as boolean}
              useragent={`${navigator.userAgent} WBIsland`}
              className="wb-t3-island-view fixed inset-x-0 bottom-0 top-12 bg-transparent"
              data-visible={islandShown ? 'true' : undefined}
              style={{ display: 'flex' }}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}
