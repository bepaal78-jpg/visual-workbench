import { useCallback, useEffect, useImperativeHandle, useRef, useState, type CSSProperties, type Ref } from 'react';
import type { SurfaceType } from '@visual-workbench/core';
import type { WebviewElement, WebviewNavigateEvent } from '../types/webview';
import { useWorkbench } from '../state/WorkbenchContext';

export interface PreviewFrameHandle {
  reload(): void;
  goBack(): void;
  getURL(): string | null;
  /** Runs JS in the guest page. Resolves null when not possible (cross-origin iframe, not ready). */
  executeJavaScript<T = unknown>(code: string): Promise<T | null>;
}

interface PreviewFrameProps {
  surface: SurfaceType;
  src: string;
  userAgent?: string;
  className?: string;
  style?: CSSProperties;
  onNavigate?: (url: string) => void;
  onLoadingChange?: (loading: boolean) => void;
  ref?: Ref<PreviewFrameHandle>;
}

/**
 * Embeds the app under test: Electron `<webview>` when running inside the
 * workbench shell, plain `<iframe>` in the browser-preview fallback.
 * The element carries `data-surface` so the main process / MCP tools can
 * identify it.
 */
export function PreviewFrame({
  surface,
  src,
  userAgent,
  className,
  style,
  onNavigate,
  onLoadingChange,
  ref,
}: PreviewFrameProps) {
  const { isElectron } = useWorkbench();
  const webviewRef = useRef<WebviewElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const [iframeNonce, setIframeNonce] = useState(0);

  const navRef = useRef(onNavigate);
  navRef.current = onNavigate;
  const loadRef = useRef(onLoadingChange);
  loadRef.current = onLoadingChange;

  // ---- Seamless reload: still frame of the old page while the new one loads ----
  const [still, setStill] = useState<{ src: string; leaving: boolean } | null>(null);
  useEffect(() => {
    if (!isElectron) return;
    let fade: ReturnType<typeof setTimeout> | null = null;
    const off = window.workbench?.onPreviewFreeze?.((ev) => {
      if (ev.surface !== surface) return;
      if (fade) clearTimeout(fade);
      fade = null;
      if (ev.dataUrl) {
        setStill({ src: ev.dataUrl, leaving: false });
      } else {
        setStill((s) => (s ? { ...s, leaving: true } : s));
        fade = setTimeout(() => setStill(null), 180);
      }
    });
    return () => {
      if (fade) clearTimeout(fade);
      off?.();
    };
  }, [isElectron, surface]);

  // ---- Self-healing: the main process asks for a fresh webview when the page process died
  // (or hangs) and reloading did not help – otherwise the panel would stay a grey area.
  const [mount, setMount] = useState(0);
  const [gone, setGone] = useState<string | null>(null);
  const remountsRef = useRef<number[]>([]);
  useEffect(() => {
    if (!isElectron) return;
    return window.workbench?.onPreviewRemount?.((ev) => {
      if (ev.surface && ev.surface !== surface) return;
      setStill(null);
      const now = Date.now();
      remountsRef.current = remountsRef.current.filter((t) => now - t < 120_000);
      if (remountsRef.current.length >= 2) {
        setGone(ev.reason || 'unbekannt');
        return;
      }
      remountsRef.current.push(now);
      setMount((n) => n + 1);
    });
  }, [isElectron, surface]);
  const rebuild = useCallback(() => {
    remountsRef.current = [];
    setGone(null);
    setStill(null);
    setMount((n) => n + 1);
  }, []);

  // ---- Electron <webview> event wiring --------------------------------------
  useEffect(() => {
    if (!isElectron) return;
    const el = webviewRef.current;
    if (!el) return;
    readyRef.current = false;
    const onDomReady = () => {
      readyRef.current = true;
    };
    const onNav = (e: Event) => {
      const ev = e as WebviewNavigateEvent;
      if (ev.isMainFrame === false) return;
      if (ev.url) navRef.current?.(ev.url);
    };
    const onStart = () => loadRef.current?.(true);
    const onStop = () => loadRef.current?.(false);
    el.addEventListener('dom-ready', onDomReady);
    el.addEventListener('did-navigate', onNav);
    el.addEventListener('did-navigate-in-page', onNav);
    el.addEventListener('did-start-loading', onStart);
    el.addEventListener('did-stop-loading', onStop);
    return () => {
      el.removeEventListener('dom-ready', onDomReady);
      el.removeEventListener('did-navigate', onNav);
      el.removeEventListener('did-navigate-in-page', onNav);
      el.removeEventListener('did-start-loading', onStart);
      el.removeEventListener('did-stop-loading', onStop);
    };
    // the webview is re-keyed (remounted) when the user agent changes or after a crash
  }, [isElectron, userAgent, mount]);

  const handleIframeLoad = useCallback(() => {
    loadRef.current?.(false);
    try {
      const href = iframeRef.current?.contentWindow?.location.href;
      if (href && href !== 'about:blank') navRef.current?.(href);
    } catch {
      /* cross-origin – URL bar keeps last known value */
    }
  }, []);

  useImperativeHandle(
    ref,
    (): PreviewFrameHandle => ({
      reload() {
        if (isElectron) {
          try {
            webviewRef.current?.reload();
          } catch {
            /* not attached yet */
          }
          return;
        }
        loadRef.current?.(true);
        try {
          iframeRef.current?.contentWindow?.location.reload();
        } catch {
          setIframeNonce((n) => n + 1);
        }
      },
      goBack() {
        if (isElectron) {
          const el = webviewRef.current;
          try {
            if (el?.canGoBack()) el.goBack();
          } catch {
            /* ignore */
          }
          return;
        }
        try {
          iframeRef.current?.contentWindow?.history.back();
        } catch {
          /* cross-origin */
        }
      },
      getURL() {
        if (isElectron) {
          try {
            return webviewRef.current?.getURL() ?? null;
          } catch {
            return null;
          }
        }
        try {
          return iframeRef.current?.contentWindow?.location.href ?? null;
        } catch {
          return null;
        }
      },
      async executeJavaScript<T = unknown>(code: string): Promise<T | null> {
        if (isElectron) {
          const el = webviewRef.current;
          if (!el || !readyRef.current) return null;
          try {
            return await el.executeJavaScript<T>(code);
          } catch {
            return null;
          }
        }
        try {
          const win = iframeRef.current?.contentWindow as (Window & { eval(code: string): unknown }) | null;
          if (!win) return null;
          return (win.eval(code) as T) ?? null;
        } catch {
          return null;
        }
      },
    }),
    [isElectron],
  );

  if (isElectron) {
    return (
      <>
      <webview
        ref={webviewRef}
        key={`${userAgent ?? 'default-ua'}:${mount}`}
        data-surface={surface}
        src={src}
        useragent={userAgent}
        partition={`persist:wb-${surface}`}
        webpreferences="backgroundThrottling=no"
        allowpopups={'true' as unknown as boolean}
        className={className}
        style={style}
      />
      {still && (
        <img
          src={still.src}
          alt=""
          draggable={false}
          aria-hidden
          className="pointer-events-none absolute inset-0 z-[5] h-full w-full select-none"
          style={{ opacity: still.leaving ? 0 : 1, transition: 'opacity 160ms ease-out' }}
        />
      )}
      {gone && (
        <div className="absolute inset-0 z-[6] flex items-center justify-center bg-black/70 p-4 text-center" role="alert">
          <div className="max-w-xs space-y-2 text-[12px] text-white/85">
            <div className="text-[13px] font-medium text-white">Vorschau abgestürzt</div>
            <div>
              Die Seite wurde mehrmals beendet. Grund: <span data-no-i18n>{gone}</span>
            </div>
            <button
              type="button"
              onClick={rebuild}
              className="rounded-md bg-white/10 px-3 py-1 text-[12px] text-white hover:bg-white/20"
            >
              Vorschau neu aufbauen
            </button>
          </div>
        </div>
      )}
      </>
    );
  }

  return (
    <iframe
      ref={iframeRef}
      key={`${iframeNonce}:${userAgent ?? ''}`}
      data-surface={surface}
      title={surface === 'desktop' ? 'Desktop-Vorschau' : 'Handy-Vorschau'}
      src={src}
      onLoad={handleIframeLoad}
      className={className}
      style={{ border: 0, background: '#fff', ...style }}
    />
  );
}
