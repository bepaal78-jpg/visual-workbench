import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CaptureResult, NormalizedRect, SurfaceType, UIAnnotation } from '@visual-workbench/core';
import type { AnnotationDraftResult } from '../components/AnnotationOverlay';
import type { PreviewFrameHandle } from '../components/PreviewFrame';
import { cropCaptureToThumbnail } from '../lib/image';
import { buildPresenceScript, buildProbeScript, buildRevealScript, buildScrollScript, toProbeResult, type PresenceHit, type PresenceItem, type ProbeResult } from '../lib/probe';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { useVersionView } from '../state/versionView';

/**
 * Route identity for markings: [origin +] path + query (+ hash routes like "#/settings", "#!/a", "#page=2"),
 * no trailing slash. Plain anchors ("#pricing") are the same page.
 */
export function routeKey(route: string | null | undefined): string {
  let r = (route ?? '/').trim() || '/';
  const hashAt = r.indexOf('#');
  if (hashAt >= 0 && !/^[/!]|[/=]/.test(r.slice(hashAt + 1))) r = r.slice(0, hashAt);
  r = r.replace(/\/+(?=($|\?|#))/, '');
  return r || '/';
}

interface Options {
  surface: SurfaceType;
  frameRef?: { current: PreviewFrameHandle | null };
  deviceLabel: string;
  /** Returns the current route (web) or activity (ADB). */
  getRoute: () => string;
  /** Current route as state (re-renders on navigation) – markings of other pages are hidden. */
  currentRoute: string;
  /** Element picker only works where we can run JS in the guest (webview / same-origin iframe). */
  enableProbe: boolean;
  /** Screenshot for the thumbnail when the preview is no webview (e.g. the frozen native app image). */
  captureOverride?: () => Promise<CaptureResult | null>;
}

/**
 * Glue between an `AnnotationOverlay` and the workbench bridge:
 * element probing, early capture for the thumbnail and persisting the new
 * annotation with route + device metadata.
 */
export function useAnnotationTools({ surface, frameRef, deviceLabel, getRoute, currentRoute, enableProbe, captureOverride }: Options) {
  const { api, state, addAnnotation, notify, sendAnnotationsToOpenChat, annotationFocus } = useWorkbenchState();
  const captureRef = useRef<Promise<CaptureResult | null> | null>(null);

  const versionName = useVersionView().active?.name;
  /** All markings of this surface (for counts). */
  const annotations = useMemo(
    () => state.annotations.filter((a) => a.surface === surface),
    [state.annotations, surface],
  );
  /** Same page, same version … */
  const samePage = useMemo(() => {
    const route = routeKey(currentRoute);
    return annotations.filter((a) => routeKey(a.routeOrActivity) === route && (a.versionName ?? null) === (versionName ?? null));
  }, [annotations, currentRoute, versionName]);

  /**
   * … and the marked element is actually on screen. Single-page apps switch views without
   * changing the URL, so the preview is asked while markings are shown. The answer also carries
   * where the element is right now, so a marking follows it while the page scrolls.
   */
  const [live, setLive] = useState<{ key: string; boxes: ReadonlyMap<string, PresenceHit> }>({ key: '', boxes: new Map() });
  const presenceItems = useMemo<PresenceItem[]>(
    () =>
      samePage.flatMap((a) => {
        const ctx = a.domContext ?? a.anchor;
        if (!ctx?.selector) return [];
        const box = a.domContext?.boundingBox ?? a.anchor?.box;
        return [{ id: a.id, selector: ctx.selector, ...(ctx.textPreview ? { text: ctx.textPreview } : {}), ...(box ? { box } : {}) }];
      }),
    [samePage],
  );
  const presenceKey = JSON.stringify(presenceItems);
  const checkNow = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!enableProbe || presenceItems.length === 0) {
      setLive((prev) => (prev.key || prev.boxes.size ? { key: '', boxes: new Map() } : prev));
      checkNow.current = () => undefined;
      return;
    }
    let alive = true;
    let busy = false;
    const script = buildPresenceScript(presenceItems);
    const check = async () => {
      const frame = frameRef?.current;
      if (!frame || document.hidden || busy) return;
      busy = true;
      const res = (await frame.executeJavaScript(script).catch(() => null)) as unknown;
      busy = false;
      if (!alive || !Array.isArray(res)) return;
      const boxes = new Map<string, PresenceHit>();
      for (const x of res) {
        if (typeof x === 'string') boxes.set(x, { id: x });
        else if (x && typeof x === 'object' && typeof (x as PresenceHit).id === 'string') boxes.set((x as PresenceHit).id, x as PresenceHit);
      }
      setLive((prev) => {
        const same =
          prev.key === presenceKey &&
          prev.boxes.size === boxes.size &&
          [...boxes].every(([id, b]) => {
            const o = prev.boxes.get(id);
            return !!o && o.x === b.x && o.y === b.y && o.width === b.width && o.height === b.height && o.vw === b.vw && o.vh === b.vh;
          });
        return same ? prev : { key: presenceKey, boxes };
      });
    };
    checkNow.current = () => void check();
    void check();
    // Gentle poll interval (2 s): keeps laptop CPU low while markings still follow layout/scroll changes.
    // Never runs while hidden or when no annotation matches the current page, and never overlaps.
    const timer = window.setInterval(() => void check(), 2000);
    // A freshly opened page draws its content a moment later: look again soon, so markings appear quickly.
    const soon = [300, 800, 1400].map((ms) => window.setTimeout(() => void check(), ms));
    return () => {
      alive = false;
      checkNow.current = () => undefined;
      window.clearInterval(timer);
      soon.forEach((t) => window.clearTimeout(t));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enableProbe, frameRef, presenceKey]);

  /**
   * Only those that belong to what is on screen right now – drawn where their element is now.
   * A marking tied to an element shows only once this very page confirmed the element: right after
   * navigating (or while the page is still loading) nothing from before lingers.
   */
  const checkable = useMemo(() => new Set(presenceItems.map((p) => p.id)), [presenceItems]);
  const here = useMemo(
    () =>
      samePage
        .filter((a) => !enableProbe || !checkable.has(a.id) || (live.key === presenceKey && live.boxes.has(a.id)))
        .map((a) => followElement(a, live.key === presenceKey ? live.boxes.get(a.id) : undefined)),
    [samePage, live, enableProbe, checkable, presenceKey],
  );
  /** Changes whenever the page (or version) changes: an unsaved draft of the old page is dropped. */
  const pageKey = `${routeKey(currentRoute)}|${versionName ?? ''}`;
  /** Markings a new one can be linked with (any page, version or surface). */
  const linkCandidates = useMemo(() => state.annotations.filter((a) => a.status !== 'resolved'), [state.annotations]);

  const probeImpl = useCallback(
    async (nx: number, ny: number): Promise<ProbeResult | null> => {
      const raw = await frameRef?.current?.executeJavaScript(buildProbeScript(nx, ny));
      return toProbeResult(raw ?? null);
    },
    [frameRef],
  );

  const onDraftStart = useCallback(
    (_rect: NormalizedRect) => {
      captureRef.current = captureOverride ? captureOverride().catch(() => null) : api.capturePreview(surface, false).catch(() => null);
    },
    [api, captureOverride, surface],
  );

  const onCreate = useCallback(
    async (draft: AnnotationDraftResult) => {
      const capture = captureRef.current ? await captureRef.current : null;
      captureRef.current = null;
      const thumbnailDataUrl = capture ? await cropCaptureToThumbnail(capture, draft.rect) : undefined;
      // A box has no element of its own: remember the one in its middle for the on-screen check.
      let anchor: UIAnnotation['anchor'];
      if (!draft.domContext && enableProbe) {
        const hit = await probeImpl(draft.rect.x + draft.rect.width / 2, draft.rect.y + draft.rect.height / 2).catch(() => null);
        if (hit?.selector) anchor = { selector: hit.selector, ...(hit.textPreview ? { textPreview: hit.textPreview } : {}), box: hit.boundingBox };
      }
      const created = await addAnnotation({
        author: 'user',
        surface,
        deviceLabel,
        routeOrActivity: getRoute(),
        rect: draft.rect,
        domContext: draft.domContext,
        thumbnailDataUrl,
        comment: draft.comment,
        status: 'open',
        selectedForPrompt: draft.selectForPrompt,
        kind: draft.kind,
        ...(versionName ? { versionName } : {}),
        ...(draft.linkedIds?.length ? { linkedIds: draft.linkedIds } : {}),
        ...(anchor ? { anchor } : {}),
      });
      if (!created) return;
      if (draft.sendNow) await sendAnnotationsToOpenChat();
      else notify('ok', `[${created.id}] gespeichert · in der Liste „Kommentare & Queue“`);
    },
    [addAnnotation, deviceLabel, enableProbe, getRoute, notify, probeImpl, sendAnnotationsToOpenChat, surface, versionName],
  );

  /** Wheel over the marking overlay: scroll the page underneath, markings follow right away. */
  const scroll = useCallback(
    (nx: number, ny: number, dx: number, dy: number) => {
      const frame = frameRef?.current;
      if (!frame) return;
      void frame
        .executeJavaScript(buildScrollScript(nx, ny, dx, dy))
        .catch(() => null)
        .then(() => checkNow.current());
    },
    [frameRef],
  );

  /** Click in the list / chat: open the marking's page in this preview and scroll to its element. */
  const lastFocus = useRef(0);
  const routeRef = useRef(currentRoute);
  routeRef.current = currentRoute;
  useEffect(() => {
    if (!annotationFocus || annotationFocus.n === lastFocus.current) return;
    lastFocus.current = annotationFocus.n;
    const a = state.annotations.find((x) => x.id === annotationFocus.id);
    if (!a || a.surface !== surface || !enableProbe) return;
    if ((a.versionName ?? null) !== (versionName ?? null)) {
      notify('info', `[${a.id}] gehört zu ${a.versionName ? `Version „${a.versionName}“` : 'Live'} – oben die Version umschalten, dann erscheint sie.`);
      return;
    }
    let cancelled = false;
    void (async () => {
      const frame = frameRef?.current;
      if (!frame) return;
      const want = routeKey(a.routeOrActivity);
      const liveUrl = frame.getURL();
      const currentPath = liveUrl && !liveUrl.startsWith('about:') ? getRoute() : routeRef.current;
      if (want !== routeKey(currentPath) && /^(\/|https?:\/\/)/.test(a.routeOrActivity)) {
        await frame.executeJavaScript(`location.assign(${JSON.stringify(a.routeOrActivity)}), true`).catch(() => null);
        // wait for the page (and a single-page app's view) to arrive
        let arrived = false;
        for (let i = 0; i < 40 && !cancelled && !arrived; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const url = frameRef?.current?.getURL();
          arrived =
            Boolean(url) &&
            routeKey(getRoute()) === want &&
            (await frameRef?.current?.executeJavaScript('document.readyState').catch(() => null)) === 'complete';
        }
        // Never point at a look-alike element on another page (redirect to a login, page gone …).
        if (cancelled || !arrived) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      const ctx = a.domContext ?? a.anchor;
      if (cancelled || !ctx?.selector) return;
      const box = a.domContext?.boundingBox ?? a.anchor?.box;
      const item: PresenceItem = { id: a.id, selector: ctx.selector, ...(ctx.textPreview ? { text: ctx.textPreview } : {}), ...(box ? { box } : {}) };
      // retry a little: client-rendered pages draw their content after "complete"
      for (let i = 0; i < 8 && !cancelled; i++) {
        const ok = await frameRef?.current?.executeJavaScript(buildRevealScript(item)).catch(() => null);
        if (ok) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      checkNow.current();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotationFocus]);

  return {
    annotations,
    here,
    linkCandidates,
    probe: enableProbe ? probeImpl : undefined,
    scroll: enableProbe ? scroll : undefined,
    onDraftStart,
    onCreate,
    pageKey,
  };
}

/**
 * Moves a marking to where its element is right now (the page scrolled, the layout moved).
 * Element picks take the element's box; boxes shift by how far their anchor element moved.
 */
function followElement(a: UIAnnotation, now: PresenceHit | undefined): UIAnnotation {
  if (!now || now.x === undefined || now.y === undefined || !now.vw || !now.vh) return a;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  if (a.domContext?.boundingBox && now.width !== undefined && now.height !== undefined) {
    const top = now.y / now.vh;
    const left = now.x / now.vw;
    const bottom = (now.y + now.height) / now.vh;
    const right = (now.x + now.width) / now.vw;
    const x = clamp(left);
    const y = clamp(top);
    const rect = { x, y, width: Math.max(0, clamp(right) - x), height: Math.max(0, clamp(bottom) - y) };
    return sameRect(rect, a.rect) ? a : { ...a, rect };
  }
  const was = a.anchor?.box;
  if (!a.domContext && was) {
    const dx = (now.x - was.x) / now.vw;
    const dy = (now.y - was.y) / now.vh;
    if (Math.abs(dx) < 0.0005 && Math.abs(dy) < 0.0005) return a;
    return { ...a, rect: { ...a.rect, x: a.rect.x + dx, y: a.rect.y + dy } };
  }
  return a;
}

function sameRect(a: NormalizedRect, b: NormalizedRect): boolean {
  return Math.abs(a.x - b.x) < 0.0005 && Math.abs(a.y - b.y) < 0.0005 && Math.abs(a.width - b.width) < 0.0005 && Math.abs(a.height - b.height) < 0.0005;
}
