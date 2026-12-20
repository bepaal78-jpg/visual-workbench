import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ArrowLeft,
  Crosshair,
  ExternalLink,
  Globe,
  EyeOff,
  FolderOpen,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  Play,
  RotateCw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { BUILTIN_DESKTOP_PRESETS } from '@visual-workbench/core';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { useElementSize } from '../hooks/useElementSize';
import { usePersistentState } from '../hooks/usePersistentState';
import { useAnnotationTools } from '../hooks/useAnnotationTools';
import { displayUrl, normalizeUrlInput, pageRoute, syncRoute } from '../lib/format';
import { AnnotationOverlay } from './AnnotationOverlay';
import { DevServerGate, useDevServerGate } from './DevServerGate';
import { PreviewFrame, type PreviewFrameHandle } from './PreviewFrame';
import { VersionSwitcher } from './VersionSwitcher';
import { AiActivityPill } from './AiActivity';
import { DetachButton } from './DetachButton';
import { OptionsMenu } from './OptionsMenu';
import { SplitFrame, SplitSelect } from './SplitPreview';
import { setVersionView, useVersionView } from '../state/versionView';
import { useNativeDock } from '../state/nativeDock';
import { NativeAppStage, NativeAppStatus, useFrozenNativeShot } from './NativeAppStage';
import type { WebviewElement } from '../types/webview';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  PanelHeader,
  Segmented,
  Select,
  Toolbar,
  ToolbarDivider,
} from './ui';

type ZoomSetting = 'fit' | '0.5' | '0.75' | '1';

const ZOOM_OPTIONS: { value: ZoomSetting; label: string }[] = [
  { value: 'fit', label: 'Fit' },
  { value: '0.5', label: '50%' },
  { value: '0.75', label: '75%' },
  { value: '1', label: '100%' },
];

const STAGE_PAD = 10;

/** Format picker sections, in list order (fit is listed on its own). */
const DESKTOP_PRESET_GROUPS: [string, typeof BUILTIN_DESKTOP_PRESETS][] = (() => {
  const groups = new Map<string, typeof BUILTIN_DESKTOP_PRESETS>();
  for (const p of BUILTIN_DESKTOP_PRESETS) {
    if (!p.width || !p.height) continue;
    const g = p.group ?? 'Sonstige';
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  return [...groups];
})();

interface DesktopPreviewPanelProps {
  /** Forced CSS zoom (16:9 "Nebeneinander" split mode). */
  zoomOverride?: number;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  /** Eye toggle: hides this panel (restorable from the hidden-panels strip). */
  onHide?: () => void;
}

export function DesktopPreviewPanel({ zoomOverride, maximized, onToggleMaximize, onHide }: DesktopPreviewPanelProps) {
  const {
    api,
    state,
    run,
    updateConfig,
    interactionMode,
    setInteractionMode,
    flashAnnotationId,
    focusAnnotation,
    setBottomTab,
    openProjectDialog,
    isElectron,
  } = useWorkbenchState();
  const { config, devServer } = state;

  const frameRef = useRef<PreviewFrameHandle | null>(null);
  useEffect(() => {
    const onReload = () => frameRef.current?.reload();
    window.addEventListener('wb-reload-previews', onReload);
    return () => window.removeEventListener('wb-reload-previews', onReload);
  }, []);
  const [stageRef, stage] = useElementSize<HTMLDivElement>();
  const [zoom, setZoom] = usePersistentState<ZoomSetting>('desktopZoom', 'fit');
  const [loading, setLoading] = useState(false);

  const targetUrl = state.desktopCurrentUrl || devServer.desktopUrl || '';
  const gated = useDevServerGate(targetUrl);
  const detectedUrls = useMemo(() => {
    const set = new Set<string>(devServer.detectedUrls ?? []);
    if (devServer.desktopUrl) set.add(devServer.desktopUrl);
    for (const t of state.detectedTargets ?? []) {
      if (t.defaultUrl) set.add(t.defaultUrl);
    }
    return [...set];
  }, [devServer.desktopUrl, devServer.detectedUrls, state.detectedTargets]);
  const [currentUrl, setCurrentUrl] = useState(targetUrl);
  const [urlInput, setUrlInput] = useState(displayUrl(targetUrl));
  const [editingUrl, setEditingUrl] = useState(false);

  useEffect(() => {
    setCurrentUrl(targetUrl);
  }, [targetUrl]);
  useEffect(() => {
    if (!editingUrl) setUrlInput(displayUrl(currentUrl));
  }, [currentUrl, editingUrl]);

  const preset =
    BUILTIN_DESKTOP_PRESETS.find((p) => p.id === config.activeDesktopPresetId) ?? BUILTIN_DESKTOP_PRESETS[0]!;
  const isFit = preset.width === 0 || preset.height === 0;
  const versionView = useVersionView();
  const compare = isElectron ? versionView.compare : null;
  const COMPARE_GAP = 8;
  const [split, setSplit] = usePersistentState<number>('desktopSplit', 1);
  // Each extra view keeps its own key so closing one does not reload the others.
  const [splitKeys, setSplitKeys] = useState<number[]>([]);
  const splitOn = isElectron && !compare && split > 1 && !!targetUrl;
  useEffect(() => {
    setSplitKeys((keys) => {
      const want = Math.max(0, split - 1);
      if (keys.length === want) return keys;
      if (keys.length > want) return keys.slice(0, want);
      let next = Math.max(0, ...keys) + 1;
      return [...keys, ...Array.from({ length: want - keys.length }, () => next++)];
    });
  }, [split]);
  const panes = compare ? 2 : splitOn ? split : 1;

  // ---- geometry -------------------------------------------------------------
  const geometry = useMemo(() => {
    const zoomNum = zoomOverride ?? (zoom === 'fit' ? null : Number(zoom));
    // Comparing versions: two equal halves, same size and scale on both sides.
    const sw = Math.max(1, Math.floor((stage.width - COMPARE_GAP * (panes - 1)) / panes));
    const sh = Math.max(1, Math.floor(stage.height));
    if (isFit) {
      const z = zoomNum ?? 1;
      return { boxW: Math.floor(sw / z), boxH: Math.floor(sh / z), scale: z, padded: false };
    }
    const fitScale = Math.min((sw - STAGE_PAD * 2) / preset.width, (sh - STAGE_PAD * 2) / preset.height);
    const scale = zoomNum ?? Math.max(0.05, Math.min(1, fitScale));
    return { boxW: preset.width, boxH: preset.height, scale, padded: true };
  }, [panes, isFit, preset.height, preset.width, stage.height, stage.width, zoom, zoomOverride]);

  const deviceLabel = isFit
    ? `Desktop ${geometry.boxW}×${geometry.boxH}`
    : `Desktop ${preset.width}×${preset.height}`;

  // ---- native desktop app (Electron, Tauri, .NET, Flutter for Windows) --------
  const dock = useNativeDock();
  const fw = devServer.framework;
  const nativeCapable =
    isElectron &&
    (fw === 'electron' ||
      (!state.remoteProject &&
        ((fw === 'tauri' && (!targetUrl || /\btauri\b/i.test(devServer.command))) ||
          fw === 'native-windows' ||
          (fw === 'flutter' && !devServer.desktopUrl))));
  const native = isElectron && dock.wanted && !compare;
  const nativeDocked = native && dock.status === 'docked';
  const annotateActive = interactionMode === 'annotate';
  const frozen = useFrozenNativeShot(nativeDocked && annotateActive);
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const nativeRoute = `app://${(dock.exe ?? 'app').toLowerCase()}`;

  // ---- annotations ---------------------------------------------------------
  const devUrls = [devServer.desktopUrl, devServer.mobileUrl];
  const devKey = devUrls.join(' ');
  const getRoute = useCallback(
    () => (nativeDocked ? nativeRoute : pageRoute(frameRef.current?.getURL() || currentUrl, devKey.split(' '))),
    [currentUrl, devKey, nativeDocked, nativeRoute],
  );
  const nativeCapture = useCallback(() => Promise.resolve(frozenRef.current), []);
  const tools = useAnnotationTools({
    surface: 'desktop',
    frameRef,
    deviceLabel: nativeDocked ? `Desktop-App ${dock.title ?? ''}`.trim() : deviceLabel,
    getRoute,
    currentRoute: nativeDocked ? nativeRoute : pageRoute(currentUrl, devUrls),
    enableProbe: !nativeDocked,
    ...(nativeDocked ? { captureOverride: nativeCapture } : {}),
  });

  // ---- navigation ----------------------------------------------------------
  const onNavigate = useCallback(
    (url: string) => {
      setCurrentUrl(url);
      if (!config.routeSync) return;
      const mobileBase = state.mobileCurrentUrl || devServer.mobileUrl || devServer.desktopUrl;
      if (!mobileBase) return;
      const target = syncRoute(url, mobileBase);
      if (target && target !== state.mobileCurrentUrl) {
        void run('Route-Sync', () => api.navigatePreview('mobile', target));
      }
    },
    [api, config.routeSync, devServer.desktopUrl, devServer.mobileUrl, run, state.mobileCurrentUrl],
  );

  const submitUrl = () => {
    setEditingUrl(false);
    let next = normalizeUrlInput(urlInput);
    if (!next) return;
    if (next.startsWith('/')) {
      const base = currentUrl || devServer.desktopUrl;
      if (!base) return;
      try {
        next = new URL(next, base).toString();
      } catch {
        return;
      }
    }
    void run('Navigation', () => api.navigatePreview('desktop', next));
  };

  const openCount = tools.annotations.filter((a) => a.status !== 'resolved').length;

  return (
    <section
      data-panel-focus="desktop"
      tabIndex={-1}
      className="wb-card flex h-full min-h-0 min-w-0 flex-col bg-canvas outline-none"
    >
      {/* Compact single-row top bar so the desktop preview gets maximum vertical space */}
      <div
        onDoubleClick={onToggleMaximize}
        className="flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-canvas px-2.5 select-none [scrollbar-width:none]"
      >
        <Monitor size={13} className="shrink-0 text-muted" />
        <IconButton size="xs" label="Zurück" onClick={() => frameRef.current?.goBack()} disabled={!targetUrl}>
          <ArrowLeft size={13} />
        </IconButton>
        <IconButton
          size="xs"
          label="Neu laden"
          onClick={() => frameRef.current?.reload()}
          disabled={!targetUrl}
        >
          <RotateCw size={12} className={loading ? 'animate-spin' : undefined} />
        </IconButton>
        {native ? (
          <div
            className="flex h-7 min-w-[140px] flex-1 items-center gap-1.5 truncate rounded-[10px] bg-white/[0.05] px-2.5 text-[11px] text-fg"
            title={dock.exe ? `${dock.title ?? ''} · ${dock.exe}` : undefined}
          >
            <AppWindow size={12} className="shrink-0 text-accent-ink" />
            <span className="truncate">{nativeDocked ? dock.title || dock.exe || 'App' : 'Desktop-App'}</span>
            {nativeDocked && dock.exe && <span className="truncate font-mono text-faint">{dock.exe}</span>}
          </div>
        ) : (
        <form
          className="min-w-[140px] flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            submitUrl();
          }}
        >
          <input
            value={urlInput}
            spellCheck={false}
            placeholder="http://localhost:5173/"
            onFocus={(e) => {
              setEditingUrl(true);
              e.currentTarget.select();
            }}
            onBlur={() => setEditingUrl(false)}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setUrlInput(displayUrl(currentUrl));
                e.currentTarget.blur();
              }
            }}
            className="h-7 w-full rounded-[10px] border border-transparent bg-white/[0.05] px-2.5 font-mono text-[11px] text-fg placeholder:text-faint outline-none hover:bg-white/[0.07] focus:border-accent focus:bg-canvas"
          />
        </form>
        )}
        {nativeCapable && (
          <Segmented<'auto' | 'web'>
            size="xs"
            ariaLabel="Darstellung der Desktop-App"
            value={config.desktopPreviewMode === 'web' ? 'web' : 'auto'}
            onChange={(v) => void updateConfig({ desktopPreviewMode: v })}
            options={[
              { value: 'auto', label: 'Nativ', icon: <AppWindow size={11} />, title: 'Die echte App eingebettet – 1:1 wie auf dem PC' },
              { value: 'web', label: 'Web', icon: <Globe size={11} />, title: 'Nur die Web-Oberfläche (Renderer) im Browser-Rahmen' },
            ]}
          />
        )}
        {nativeDocked && (
          <IconButton size="xs" label="Als eigenes Fenster öffnen" onClick={() => void api.nativeDockAction?.('release')}>
            <ExternalLink size={12} />
          </IconButton>
        )}
        <AiActivityPill />
        <VersionSwitcher />
        {!native && (
          <Select
            value={preset.id}
            triggerLabel={preset.id === 'fit' ? 'Fit' : preset.format || `${preset.width}×${preset.height}`}
            title={preset.id === 'fit' ? 'Fit · Panelgröße – Bildschirmformat wechseln' : `${preset.format ? `${preset.format} · ` : ''}${preset.name} (${preset.width}×${preset.height}) – Bildschirmformat wechseln`}
            aria-label="Bildschirmformat"
            onChange={(e) => void updateConfig({ activeDesktopPresetId: e.target.value })}
            className="h-6 w-auto shrink-0 gap-1.5 ps-2 pe-1.5 text-[11px]"
          >
            <option value="fit">Fit · Panelgröße</option>
            {DESKTOP_PRESET_GROUPS.map(([group, presets]) => (
              <optgroup key={group} label={group}>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.format} · {p.name} ({p.width}×{p.height})
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        )}
        {detectedUrls.length > 1 && (
          <Select
            value={detectedUrls.includes(targetUrl) ? targetUrl : ''}
            title="Mehrere erkannte Webseiten/Ports – hier wechseln"
            onChange={(e) => {
              if (e.target.value) void run('Webseite wechseln', () => api.navigatePreview('desktop', e.target.value));
            }}
            className="h-6 w-[128px] shrink-0 font-mono text-[11px]"
          >
            {!detectedUrls.includes(targetUrl) && <option value="">Webseite…</option>}
            {detectedUrls.map((u) => (
              <option key={u} value={u}>
                {displayUrl(u) || u}
              </option>
            ))}
          </Select>
        )}
        {isElectron && !compare && (
          <SplitSelect value={split} max={4} onChange={setSplit} />
        )}
        {!zoomOverride && !native && (
          <OptionsMenu
            title="Zoom"
            icon={<SlidersHorizontal size={12} />}
            label={ZOOM_OPTIONS.find((z) => z.value === zoom)?.label ?? 'Fit'}
            showCount={false}
            items={ZOOM_OPTIONS.map((z) => ({
              id: `zoom-${z.value}`,
              label: `Zoom ${z.label}`,
              checked: zoom === z.value,
              onChange: () => setZoom(z.value),
            }))}
          />
        )}
        {openCount > 0 && (
          <Badge mono tone="accent" title="Offene Desktop-Markierungen">
            [D] {openCount}
          </Badge>
        )}
        <span className="ml-auto" />
        {onToggleMaximize && (
          <IconButton
            size="xs"
            label={maximized ? 'Grid wiederherstellen' : 'Desktop maximieren (Doppelklick)'}
            onClick={onToggleMaximize}
          >
            {maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </IconButton>
        )}
        {onHide && !maximized && (
          <IconButton size="xs" label="Desktop-Ansicht ausblenden" data-panel-eye="desktop" onClick={onHide}>
            <EyeOff size={12} />
          </IconButton>
        )}
      </div>

      <div ref={stageRef} className="wb-stage relative min-h-0 flex-1 overflow-auto">
        {loading && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-accent/20">
            <div className="h-full w-1/3 animate-[wb-pulse_1s_ease-in-out_infinite] bg-accent" />
          </div>
        )}
        {native ? (
          nativeDocked ? (
            <NativeAppStage frozen={frozen} aspect={isFit ? null : preset.width / preset.height} designWidth={isFit ? 0 : preset.width}>
              {frozen && (
                <AnnotationOverlay
                  surface="desktop"
                  annotations={tools.here}
                  pageKey={tools.pageKey}
                  linkCandidates={tools.linkCandidates}
                  mode={interactionMode}
                  scale={1}
                  onDraftStart={tools.onDraftStart}
                  onCreate={tools.onCreate}
                  flashId={flashAnnotationId}
                  onBadgeClick={(id) => {
                    setBottomTab('queue');
                    focusAnnotation(id);
                  }}
                />
              )}
            </NativeAppStage>
          ) : (
            <NativeAppStatus
              dock={dock}
              devStatus={devServer.status}
              hasWebUrl={!!targetUrl}
              onStart={() => void run('App starten', () => api.startDev())}
              onUseWeb={() => void updateConfig({ desktopPreviewMode: 'web' })}
            />
          )
        ) : !targetUrl && !compare ? (
          <DesktopEmpty
            hasProject={!!config.projectPath}
            status={devServer.status}
            framework={config.framework}
            onOpenProject={() => void openProjectDialog()}
            onStart={() => void run('Dev-Server starten', () => api.startDev())}
          />
        ) : gated && !compare ? (
          <DevServerGate />
        ) : compare ? (
          <div className="flex h-full min-h-0" style={{ gap: COMPARE_GAP }}>
            <div className="relative min-w-0 flex-1 overflow-auto">
              <CompareLabel tone={versionView.active ? 'version' : 'live'} text={versionView.active?.name ?? 'Live'} />
              {!targetUrl ? (
                <DesktopEmpty
                  hasProject={!!config.projectPath}
                  status={devServer.status}
                  framework={config.framework}
                  onOpenProject={() => void openProjectDialog()}
                  onStart={() => void run('Dev-Server starten', () => api.startDev())}
                />
              ) : (
                <div
                  className="flex min-h-full min-w-full items-center justify-center"
                  style={{ padding: geometry.padded ? STAGE_PAD : 0, width: 'max-content', height: 'max-content' }}
                >
                  <div
                    className="relative shrink-0"
                    style={{ width: geometry.boxW * geometry.scale, height: geometry.boxH * geometry.scale }}
                  >
                    <div
                      className={
                        geometry.padded
                          ? 'absolute top-0 left-0 overflow-hidden rounded-md bg-canvas shadow-[0_0_0_1px_var(--color-line-strong),0_12px_40px_rgb(0_0_0/0.5)]'
                          : 'absolute top-0 left-0 overflow-hidden bg-canvas'
                      }
                      style={{
                        width: geometry.boxW,
                        height: geometry.boxH,
                        transform: `scale(${geometry.scale})`,
                        transformOrigin: '0 0',
                      }}
                    >
                      <PreviewFrame
                        ref={frameRef}
                        surface="desktop"
                        src={targetUrl}
                        onNavigate={onNavigate}
                        onLoadingChange={setLoading}
                        className="h-full w-full"
                      />
                      <AnnotationOverlay
                        surface="desktop"
                        annotations={tools.here}
                  pageKey={tools.pageKey}
                        linkCandidates={tools.linkCandidates}
                        mode={interactionMode}
                        scale={geometry.scale}
                        probe={tools.probe}
                        onWheelScroll={tools.scroll}
                        onDraftStart={tools.onDraftStart}
                        onCreate={tools.onCreate}
                        flashId={flashAnnotationId}
                        onBadgeClick={(id) => {
                          setBottomTab('queue');
                          focusAnnotation(id);
                        }}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="relative min-w-0 flex-1 overflow-auto">
              <CompareLabel tone="version" text={compare.name} onClose={() => setVersionView({ compare: null })} />
              <div
                className="flex min-h-full min-w-full items-center justify-center"
                style={{ padding: geometry.padded ? STAGE_PAD : 0, width: 'max-content', height: 'max-content' }}
              >
                <div className="relative shrink-0" style={{ width: geometry.boxW * geometry.scale, height: geometry.boxH * geometry.scale }}>
                  <div
                    className={
                      geometry.padded
                        ? 'absolute top-0 left-0 overflow-hidden rounded-md bg-canvas shadow-[0_0_0_1px_var(--color-line-strong),0_12px_40px_rgb(0_0_0/0.5)]'
                        : 'absolute top-0 left-0 overflow-hidden bg-canvas'
                    }
                    style={{ width: geometry.boxW, height: geometry.boxH, transform: `scale(${geometry.scale})`, transformOrigin: '0 0' }}
                  >
                    <CompareFrame src={compare.url} followPath={currentUrl} />
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className={splitOn ? 'flex h-full min-h-0' : 'contents'} style={splitOn ? { gap: COMPARE_GAP } : undefined}>
            <div className={splitOn ? 'relative min-w-0 flex-1 overflow-auto' : 'contents'}>
          <div
            className="flex min-h-full min-w-full items-center justify-center"
            style={{ padding: geometry.padded ? STAGE_PAD : 0, width: 'max-content', height: 'max-content' }}
          >
            <div
              className="relative shrink-0"
              style={{ width: geometry.boxW * geometry.scale, height: geometry.boxH * geometry.scale }}
            >
              <div
                className={
                  geometry.padded
                    ? 'absolute top-0 left-0 overflow-hidden rounded-md bg-canvas shadow-[0_0_0_1px_var(--color-line-strong),0_12px_40px_rgb(0_0_0/0.5)]'
                    : 'absolute top-0 left-0 overflow-hidden bg-canvas'
                }
                style={{
                  width: geometry.boxW,
                  height: geometry.boxH,
                  transform: `scale(${geometry.scale})`,
                  transformOrigin: '0 0',
                }}
              >
                <PreviewFrame
                  ref={frameRef}
                  surface="desktop"
                  src={targetUrl}
                  onNavigate={onNavigate}
                  onLoadingChange={setLoading}
                  className="h-full w-full"
                />
                <AnnotationOverlay
                  surface="desktop"
                  annotations={tools.here}
                  pageKey={tools.pageKey}
                        linkCandidates={tools.linkCandidates}
                  mode={interactionMode}
                  scale={geometry.scale}
                  probe={tools.probe}
                  onWheelScroll={tools.scroll}
                  onDraftStart={tools.onDraftStart}
                  onCreate={tools.onCreate}
                  flashId={flashAnnotationId}
                  onBadgeClick={(id) => {
                    setBottomTab('queue');
                    focusAnnotation(id);
                  }}
                />
              </div>
            </div>
          </div>
            </div>
            {splitOn &&
              splitKeys.map((k, i) => (
                <div key={k} className="relative min-w-0 flex-1 overflow-auto">
                  <div
                    className="flex min-h-full min-w-full items-center justify-center"
                    style={{ padding: geometry.padded ? STAGE_PAD : 0, width: 'max-content', height: 'max-content' }}
                  >
                    <div className="relative shrink-0" style={{ width: geometry.boxW * geometry.scale, height: geometry.boxH * geometry.scale }}>
                      <div
                        className={
                          geometry.padded
                            ? 'absolute top-0 left-0 overflow-hidden rounded-md bg-canvas shadow-[0_0_0_1px_var(--color-line-strong),0_12px_40px_rgb(0_0_0/0.5)]'
                            : 'absolute top-0 left-0 overflow-hidden bg-canvas'
                        }
                        style={{ width: geometry.boxW, height: geometry.boxH, transform: `scale(${geometry.scale})`, transformOrigin: '0 0' }}
                      >
                        <SplitFrame
                          surface="desktop"
                          index={i + 1}
                          initialUrl={currentUrl || targetUrl}
                          onClose={() => {
                            setSplitKeys((keys) => keys.filter((x) => x !== k));
                            setSplit((n) => Math.max(1, n - 1));
                          }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              ))}
          </div>
        )}
        {annotateActive && (targetUrl || nativeDocked) && (
          <div className="pointer-events-none absolute bottom-2 left-1/2 z-20 -translate-x-1/2 rounded-full border border-accent/40 bg-elevated/95 px-3 py-1 text-[11px] text-fg shadow-lg">
            Markieren aktiv · {isElectron ? 'Element anklicken oder ' : ''}Bereich aufziehen · <span className="font-mono text-muted">M</span> beendet
          </div>
        )}
      </div>
    </section>
  );
}

function DesktopEmpty({
  hasProject,
  status,
  framework,
  onOpenProject,
  onStart,
}: {
  hasProject: boolean;
  status: string;
  framework: string;
  onOpenProject: () => void;
  onStart: () => void;
}) {
  if (!hasProject) {
    return (
      <EmptyState
        icon={<FolderOpen size={18} />}
        title="Kein Projekt geöffnet"
        description="Öffne einen Projektordner – die Workbench erkennt Framework und Dev-Command automatisch."
        action={
          <Button variant="primary" icon={<FolderOpen size={13} />} onClick={onOpenProject}>
            Projekt öffnen
          </Button>
        }
      />
    );
  }
  if (status === 'starting' || status === 'reloading') {
    return <EmptyState icon={<RotateCw size={18} className="animate-spin" />} title="Dev-Server startet…" />;
  }
  return (
    <EmptyState
      icon={<Monitor size={18} />}
      title="Keine Desktop-Vorschau"
      description={
        framework === 'native-windows'
          ? 'Native Windows-App: Nach dem Start wird das echte App-Fenster hier eingebettet.'
          : 'Starte den Dev-Server, um die App hier live anzuzeigen.'
      }
      action={
        <Button variant="primary" icon={<Play size={13} />} onClick={onStart}>
          Dev-Server starten
        </Button>
      }
    />
  );
}

function CompareLabel({ tone, text, onClose }: { tone: 'live' | 'version'; text: string; onClose?: () => void }) {
  return (
    <div className="pointer-events-none sticky top-1.5 left-1.5 z-20 h-0">
      <span
        className={
          tone === 'live'
            ? 'pointer-events-auto inline-flex h-6 items-center gap-1.5 rounded-full bg-black/85 px-2.5 text-[11px] font-medium text-white shadow-lg'
            : 'pointer-events-auto inline-flex h-6 max-w-[260px] items-center gap-1.5 rounded-full bg-accent/95 pr-1 pl-2.5 text-[11px] font-medium text-white shadow-lg'
        }
      >
        {tone === 'live' && <span className="h-1.5 w-1.5 rounded-full bg-ok" />}
        <span className="truncate">{text}</span>
        {onClose && (
          <button type="button" title="Vergleich beenden" onClick={onClose} className="rounded-full p-0.5 hover:bg-white/20">
            <X size={11} />
          </button>
        )}
      </span>
    </div>
  );
}

/** The other version next to the live preview (own partition – never an MCP/annotation surface). */
function CompareFrame({ src, followPath }: { src: string; followPath: string }) {
  const ref = useRef<WebviewElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onReady = () => setReady(true);
    el.addEventListener('dom-ready', onReady);
    return () => el.removeEventListener('dom-ready', onReady);
  }, [src]);
  // Same page on both sides: the version follows the live preview's path.
  useEffect(() => {
    const el = ref.current;
    if (!el || !ready || !followPath) return;
    try {
      const live = new URL(followPath);
      const base = new URL(src);
      // Only a whole site version (served from "/") on its own server mirrors the live route;
      // a single page of the project stays exactly that page.
      if (base.pathname !== '/' || base.origin === live.origin || !/^https?:$/.test(live.protocol)) return;
      const now = el.getURL();
      if (now && new URL(now).pathname === live.pathname) return;
      void el.loadURL(`${base.origin}${live.pathname}${live.search}${live.hash}`).catch(() => undefined);
    } catch {
      /* about:blank etc. */
    }
  }, [followPath, ready, src]);
  return <webview ref={ref} key={src} src={src} partition="persist:wb-compare" allowpopups={'true' as unknown as boolean} className="h-full w-full" />;
}
