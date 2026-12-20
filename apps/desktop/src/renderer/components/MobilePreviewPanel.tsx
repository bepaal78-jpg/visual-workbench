import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronLeft,
  Circle,
  EyeOff,
  Keyboard,
  Link2,
  Maximize2,
  Minimize2,
  Moon,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanLine,
  SlidersHorizontal,
  Smartphone,
  Square,
  Sun,
  Usb,
} from 'lucide-react';
import type { AdbDeviceInfo, DeviceProfile } from '@visual-workbench/core';
import { resolveMobileProfile, useWorkbenchState } from '../state/WorkbenchContext';
import { DevServerGate, useDevServerGate } from './DevServerGate';
import type { AdbCommandAction } from '../types/workbenchApi';
import { useElementSize } from '../hooks/useElementSize';
import { useAnnotationTools } from '../hooks/useAnnotationTools';
import { captureToDataUrl } from '../lib/image';
import { cn, pageRoute } from '../lib/format';
import { AnnotationOverlay } from './AnnotationOverlay';
import { computeDeviceGeometry, DeviceFrame } from './DeviceFrame';
import { PreviewFrame, type PreviewFrameHandle } from './PreviewFrame';
import { PhoneDeployButton } from './PhoneDeployPopover';
import { OptionsMenu } from './OptionsMenu';
import { DetachButton } from './DetachButton';
import { SplitFrame, SplitSelect } from './SplitPreview';
import { MobileVersionSwitcher } from './MobileVersionSwitcher';
import { usePersistentState } from '../hooks/usePersistentState';
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  PanelHeader,
  Segmented,
  Select,
  ToggleChip,
  Toolbar,
  ToolbarDivider,
} from './ui';

const STAGE_PAD = 6;
const NAV_BAR_H = 44;

/** Generic Android profile used to frame a real ADB device. */
function adbProfile(device: AdbDeviceInfo | null): DeviceProfile {
  const w = device?.screenWidth ?? 1080;
  const h = device?.screenHeight ?? 2400;
  const cssW = 400;
  return {
    id: `adb-${device?.serial ?? 'none'}`,
    name: device?.model ?? 'Android (ADB)',
    platform: 'android',
    width: cssW,
    height: Math.round((cssW * h) / Math.max(1, w)),
    dpr: w / cssW,
    userAgent: '',
    safeAreaTop: 0,
    safeAreaBottom: 0,
  };
}

interface MobilePreviewPanelProps {
  /** False when hidden (16:9 tab not visible) – pauses ADB mirroring. */
  active?: boolean;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  /** Eye toggle: hides this panel (restorable from the hidden-panels strip). */
  onHide?: () => void;
}

export function MobilePreviewPanel({ active = true, maximized, onToggleMaximize, onHide }: MobilePreviewPanelProps) {
  const {
    api,
    state,
    run,
    notify,
    updateConfig,
    interactionMode,
    setInteractionMode,
    allMobileProfiles,
    flashAnnotationId,
    focusAnnotation,
    setBottomTab,
    isElectron,
  } = useWorkbenchState();
  const { config, devServer } = state;
  const [split, setSplit] = usePersistentState<number>('mobileSplit', 1);
  const [splitKeys, setSplitKeys] = useState<number[]>([]);
  useEffect(() => {
    setSplitKeys((keys) => {
      const want = Math.max(0, split - 1);
      if (keys.length === want) return keys;
      if (keys.length > want) return keys.slice(0, want);
      let next = Math.max(0, ...keys) + 1;
      return [...keys, ...Array.from({ length: want - keys.length }, () => next++)];
    });
  }, [split]);

  const frameRef = useRef<PreviewFrameHandle | null>(null);
  useEffect(() => {
    const onReload = () => frameRef.current?.reload();
    window.addEventListener('wb-reload-previews', onReload);
    return () => window.removeEventListener('wb-reload-previews', onReload);
  }, []);
  const [stageRef, stage] = useElementSize<HTMLDivElement>();
  const [currentUrl, setCurrentUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);

  const adbMode = config.mobileBridgeMode === 'adb';
  const activeAdb = state.adbDevices.find((d) => d.serial === state.activeAdbSerial) ?? null;
  const simProfile = resolveMobileProfile(allMobileProfiles, config.activeMobileProfileId);
  const profile = adbMode ? adbProfile(activeAdb) : simProfile;
  const orientation = adbMode ? 'portrait' : config.mobileOrientation;
  const geometry = useMemo(() => computeDeviceGeometry(profile, orientation), [profile, orientation]);

  const targetUrl = state.mobileCurrentUrl || devServer.mobileUrl || devServer.desktopUrl || '';
  const gated = useDevServerGate(targetUrl);
  useEffect(() => setCurrentUrl(targetUrl), [targetUrl]);

  const navH = adbMode ? NAV_BAR_H : 0;
  const SPLIT_GAP = 12;
  const splitOn = !!isElectron && !adbMode && split > 1 && !!targetUrl;
  const panes = splitOn ? split : 1;
  const scale = useMemo(() => {
    if (!stage.width || !stage.height) return 0.5;
    const s = Math.min(
      (stage.width - STAGE_PAD * 2 - SPLIT_GAP * (panes - 1)) / panes / geometry.frameW,
      (stage.height - STAGE_PAD * 2 - navH) / geometry.frameH,
      1,
    );
    return Math.max(0.15, s);
  }, [geometry.frameH, geometry.frameW, navH, panes, stage.height, stage.width]);

  const deviceLabel = adbMode
    ? `${activeAdb?.model ?? 'Android'} (ADB)`
    : `${simProfile.name} (${geometry.screenW}×${geometry.screenH})`;

  const devUrls = [devServer.desktopUrl, devServer.mobileUrl];
  const devKey = devUrls.join(' ');
  const getRoute = useCallback(() => {
    if (adbMode) return activeAdb ? `adb://${activeAdb.serial}` : 'adb';
    return pageRoute(frameRef.current?.getURL() || currentUrl, devKey.split(' '));
  }, [activeAdb, adbMode, currentUrl, devKey]);

  const tools = useAnnotationTools({
    surface: 'mobile',
    frameRef,
    deviceLabel,
    getRoute,
    currentRoute: adbMode ? (activeAdb ? `adb://${activeAdb.serial}` : 'adb') : pageRoute(currentUrl, devUrls),
    enableProbe: !adbMode,
  });

  // ---- actions -------------------------------------------------------------
  const refreshAdb = useCallback(async () => {
    setScanning(true);
    const devices = await run('ADB-Geräte suchen', () => api.refreshAdb());
    setScanning(false);
    if (devices) notify(devices.length ? 'ok' : 'info', devices.length ? `${devices.length} ADB-Gerät(e) gefunden` : 'Kein ADB-Gerät gefunden – USB-Debugging aktiv?');
    return devices ?? [];
  }, [api, notify, run]);

  const adbCommand = (action: AdbCommandAction) =>
    void run('ADB-Befehl', async () => {
      const res = await api.sendAdbCommand(action);
      if (!res.ok) notify('error', `ADB-Befehl „${action}“ fehlgeschlagen`);
      return res;
    });

  const setBridgeMode = async (mode: 'simulator' | 'adb') => {
    if (mode === config.mobileBridgeMode) return;
    await updateConfig({ mobileBridgeMode: mode });
    if (mode === 'adb' && state.adbDevices.length === 0) {
      const devices = await refreshAdb();
      const first = devices.find((d) => d.state === 'device');
      if (first) await run('ADB-Gerät wählen', () => api.selectAdbDevice(first.serial));
    }
  };

  const onDeviceSelect = async (value: string) => {
    if (value === 'action:refresh') {
      await refreshAdb();
      return;
    }
    if (value.startsWith('adb:')) {
      const serial = value.slice(4);
      await run('ADB-Gerät wählen', () => api.selectAdbDevice(serial));
      await updateConfig({ mobileBridgeMode: 'adb' });
      return;
    }
    if (value.startsWith('sim:')) {
      await updateConfig({ activeMobileProfileId: value.slice(4), mobileBridgeMode: 'simulator' });
    }
  };

  const rotate = () => {
    if (adbMode) adbCommand('rotate');
    else void updateConfig({ mobileOrientation: config.mobileOrientation === 'portrait' ? 'landscape' : 'portrait' });
  };

  const toggleDark = () => {
    if (adbMode) adbCommand('toggle_dark_mode');
    else void updateConfig({ darkModePreview: !config.darkModePreview });
  };

  const onVirtualKey = (key: string) => {
    const payload =
      key === 'Backspace' || key === 'Enter'
        ? ({ surface: 'mobile', action: 'keyevent', keyCode: key } as const)
        : ({ surface: 'mobile', action: 'type', text: key } as const);
    void run('Tastatureingabe', () => api.interactPreview(payload));
  };

  const selectValue = adbMode && state.activeAdbSerial ? `adb:${state.activeAdbSerial}` : `sim:${simProfile.id}`;
  const builtin = allMobileProfiles.filter((p) => !p.isCustom);
  const custom = allMobileProfiles.filter((p) => p.isCustom);
  const openCount = tools.annotations.filter((a) => a.status !== 'resolved').length;

  const screen = adbMode ? (
    activeAdb ? (
      <AdbMirror
        active={active}
        device={activeAdb}
        interactive={interactionMode === 'interact'}
      />
    ) : (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-canvas p-6 text-center">
        <Usb size={22} className="text-muted" />
        <div className="text-xs text-muted">
          Kein Gerät gewählt. Android per USB verbinden und USB-Debugging aktivieren – Android Studio ist nicht nötig.
        </div>
        <Button size="xs" icon={<RefreshCw size={11} className={scanning ? 'animate-spin' : undefined} />} onClick={() => void refreshAdb()}>
          Geräte suchen
        </Button>
      </div>
    )
  ) : gated ? (
    <div className="h-full bg-canvas">
      <DevServerGate compact />
    </div>
  ) : targetUrl ? (
    <PreviewFrame
      ref={frameRef}
      surface="mobile"
      src={targetUrl}
      userAgent={simProfile.userAgent}
      onNavigate={setCurrentUrl}
      onLoadingChange={setLoading}
      className="h-full w-full"
    />
  ) : (
    <div className="flex h-full flex-col items-center justify-center gap-2 bg-canvas p-6 text-center text-xs text-muted">
      <Smartphone size={22} />
      Kein Dev-Server aktiv
    </div>
  );

  return (
    <section
      data-panel-focus="mobile"
      tabIndex={-1}
      className="wb-card flex h-full min-h-0 min-w-0 flex-col bg-canvas outline-none"
    >
      {/* Compact single-row top bar so the mobile frame gets maximum vertical height */}
      <div
        onDoubleClick={onToggleMaximize}
        className="@container flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-canvas px-2.5 select-none [scrollbar-width:none]"
      >
        <Select
          value={selectValue}
          onChange={(e) => void onDeviceSelect(e.target.value)}
          className="h-7 w-[138px] shrink-0 text-[11.5px]"
          title={`Gerät (${geometry.screenW}×${geometry.screenH})`}
        >
          <optgroup label="Simulator">
            {builtin.map((p) => (
              <option key={p.id} value={`sim:${p.id}`}>
                {p.name} · {p.width}×{p.height}
              </option>
            ))}
          </optgroup>
          {custom.length > 0 && (
            <optgroup label="Eigene Presets">
              {custom.map((p) => (
                <option key={p.id} value={`sim:${p.id}`}>
                  {p.name} · {p.width}×{p.height}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="USB / ADB">
            {state.adbDevices.map((d) => (
              <option key={d.serial} value={`adb:${d.serial}`} disabled={d.state !== 'device'}>
                {d.model || d.serial}
                {d.state !== 'device' ? ` (${d.state})` : ''}
              </option>
            ))}
            <option value="action:refresh">↻ ADB-Geräte suchen…</option>
          </optgroup>
        </Select>
        {!adbMode && <MobileVersionSwitcher />}
        {isElectron && !adbMode && <SplitSelect value={split} max={3} onChange={setSplit} />}
        <PhoneDeployButton previewUrl={devServer.mobileUrl || devServer.desktopUrl || ''} />
        <IconButton
          size="xs"
          label="Neu laden"
          disabled={adbMode || !targetUrl}
          onClick={() => frameRef.current?.reload()}
        >
          <RotateCw size={12} className={loading ? 'animate-spin' : undefined} />
        </IconButton>
        <IconButton size="xs" label={adbMode ? 'Gerät drehen' : 'Hoch-/Querformat'} onClick={rotate}>
          <RotateCcw size={12} />
        </IconButton>
        <OptionsMenu
          title="Ansicht"
          icon={<SlidersHorizontal size={12} />}
          items={[
            {
              id: 'dark',
              label: 'Dark-Mode-Vorschau',
              icon: config.darkModePreview ? <Moon size={13} /> : <Sun size={13} />,
              checked: config.darkModePreview,
              onChange: () => toggleDark(),
            },
            {
              id: 'safe',
              label: 'Safe Area & Notch',
              hint: adbMode ? 'Nur im Simulator' : 'Notch / Dynamic Island einblenden',
              icon: <ScanLine size={13} />,
              checked: config.showSafeAreas,
              disabled: adbMode,
              onChange: (v) => void updateConfig({ showSafeAreas: v }),
            },
            {
              id: 'keyboard',
              label: 'Virtuelle Tastatur',
              hint: adbMode ? 'Nur im Simulator' : undefined,
              icon: <Keyboard size={13} />,
              checked: config.showVirtualKeyboard,
              disabled: adbMode,
              onChange: (v) => void updateConfig({ showVirtualKeyboard: v }),
            },
            {
              id: 'route',
              label: 'Route mit Desktop koppeln',
              hint: adbMode ? 'Nur im Simulator' : 'Seitenwechsel im Desktop übernehmen',
              icon: <Link2 size={13} />,
              checked: config.routeSync,
              disabled: adbMode,
              onChange: (v) => void updateConfig({ routeSync: v }),
            },
          ]}
        />
        {openCount > 0 && (
          <Badge mono tone="ok" title="Offene Handy-Markierungen">
            [M] {openCount}
          </Badge>
        )}
        <span className="ml-auto" />
        {onToggleMaximize && (
          <IconButton
            size="xs"
            label={maximized ? 'Grid wiederherstellen' : 'Handy maximieren (Doppelklick)'}
            onClick={onToggleMaximize}
          >
            {maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </IconButton>
        )}
        {onHide && !maximized && (
          <IconButton
            size="xs"
            className="sticky right-0 z-10 shrink-0 bg-canvas"
            label="Handy-Ansicht ausblenden"
            data-panel-eye="mobile"
            onClick={onHide}
          >
            <EyeOff size={12} />
          </IconButton>
        )}
      </div>

      <div
        ref={stageRef}
        className="wb-stage relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden"
      >
        {loading && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-accent/20">
            <div className="h-full w-1/3 animate-[wb-pulse_1s_ease-in-out_infinite] bg-accent" />
          </div>
        )}
        <div className="flex shrink-0 items-center" style={{ gap: SPLIT_GAP }}>
        <div
          className="relative shrink-0"
          style={{ width: geometry.frameW * scale, height: geometry.frameH * scale }}
        >
          <div
            className="absolute top-0 left-0"
            style={{ transform: `scale(${scale})`, transformOrigin: '0 0' }}
          >
            <DeviceFrame
              profile={profile}
              geometry={geometry}
              showSafeAreas={!adbMode && config.showSafeAreas}
              showKeyboard={!adbMode && config.showVirtualKeyboard}
              dark={config.darkModePreview}
              onKey={onVirtualKey}
              overlay={
                (adbMode ? !!activeAdb : !!targetUrl) && (
                  <AnnotationOverlay
                    surface="mobile"
                    annotations={tools.here}
                  pageKey={tools.pageKey}
            linkCandidates={tools.linkCandidates}
                    mode={interactionMode}
                    scale={scale}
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
                )
              }
            >
              {screen}
            </DeviceFrame>
          </div>
        </div>

        {splitOn &&
          splitKeys.map((k, n) => (
            <div key={k} className="relative shrink-0" style={{ width: geometry.frameW * scale, height: geometry.frameH * scale }}>
              <div className="absolute top-0 left-0" style={{ transform: `scale(${scale})`, transformOrigin: '0 0' }}>
                <DeviceFrame
                  profile={profile}
                  geometry={geometry}
                  showSafeAreas={config.showSafeAreas}
                  showKeyboard={false}
                  dark={config.darkModePreview}
                  onKey={() => undefined}
                >
                  <div className="relative h-full w-full">
                    <SplitFrame
                      surface="mobile"
                      index={n + 1}
                      initialUrl={currentUrl || targetUrl}
                      userAgent={simProfile.userAgent}
                      onClose={() => {
                        setSplitKeys((keys) => keys.filter((x) => x !== k));
                        setSplit((c) => Math.max(1, c - 1));
                      }}
                    />
                  </div>
                </DeviceFrame>
              </div>
            </div>
          ))}
        </div>

        {adbMode && (
          <div className="mt-2 flex h-8 shrink-0 items-center gap-1 rounded-full border border-line bg-elevated px-2 shadow-lg">
            <IconButton size="xs" label="Zurück" disabled={!activeAdb} onClick={() => adbCommand('back')}>
              <ChevronLeft size={14} />
            </IconButton>
            <IconButton size="xs" label="Home" disabled={!activeAdb} onClick={() => adbCommand('home')}>
              <Circle size={12} />
            </IconButton>
            <IconButton size="xs" label="Letzte Apps" disabled={!activeAdb} onClick={() => adbCommand('recents')}>
              <Square size={11} />
            </IconButton>
          </div>
        )}

        <div className="pointer-events-none absolute right-2 bottom-2 font-mono text-[10px] text-faint">
          {adbMode
            ? activeAdb
              ? `${activeAdb.serial}${activeAdb.androidVersion ? ` · Android ${activeAdb.androidVersion}` : ''}`
              : 'ADB'
            : `${geometry.screenW}×${geometry.screenH} @${simProfile.dpr}x · ${Math.round(scale * 100)}%`}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------ */
/* ADB mirror: live H.264 stream (scrcpy-server on the phone, WebCodecs/GPU   */
/* decode here) at up to 60 FPS. Falls back to screenshot polling.            */
/* ------------------------------------------------------------------------ */

/** `avc1.PPCCLL` from the SPS (NAL type 7) of an Annex-B buffer. */
function avcCodecFromAnnexB(data: Uint8Array): string | null {
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && (data[i + 2] === 1 || (data[i + 2] === 0 && data[i + 3] === 1))) {
      const h = data[i + 2] === 1 ? i + 3 : i + 4;
      if (h + 3 < data.length && (data[h]! & 0x1f) === 7) {
        const hex = (n: number) => n.toString(16).padStart(2, '0');
        return `avc1.${hex(data[h + 1]!)}${hex(data[h + 2]!)}${hex(data[h + 3]!)}`;
      }
    }
  }
  return null;
}

const CAN_STREAM = typeof window !== 'undefined' && 'VideoDecoder' in window;

function AdbMirror({
  active,
  device,
  interactive,
}: {
  active: boolean;
  device: AdbDeviceInfo;
  interactive: boolean;
}) {
  const { api } = useWorkbenchState();
  const [frame, setFrame] = useState<{ src: string; w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'stream' | 'poll'>(() => (CAN_STREAM && api.startAdbStream ? 'stream' : 'poll'));
  const [streaming, setStreaming] = useState(false);
  const [fps, setFps] = useState(0);
  const start = useRef<{ x: number; y: number } | null>(null);
  const imgRef = useRef<HTMLElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Live stream
  useEffect(() => {
    if (!active || device.state !== 'device' || mode !== 'stream' || !api.startAdbStream || !api.onAdbStream) return;
    let alive = true;
    let decoder: VideoDecoder | null = null;
    let frames = 0;
    const fallback = (msg: string) => {
      if (!alive) return;
      alive = false;
      setError(msg);
      setStreaming(false);
      setMode('poll');
    };
    const resetDecoder = () => {
      try {
        if (decoder && decoder.state !== 'closed') decoder.close();
      } catch {
        /* already closed */
      }
      decoder = null;
    };
    const unsub = api.onAdbStream((ev) => {
      if (!alive || ev.serial !== device.serial) return;
      if (ev.type === 'size') {
        resetDecoder(); // new resolution (rotation): next key frame carries the new SPS
        return;
      }
      if (ev.type === 'end') {
        if (ev.error) fallback(ev.error);
        return;
      }
      if (!decoder) {
        if (!ev.key) return;
        const codec = avcCodecFromAnnexB(ev.data);
        if (!codec) return;
        decoder = new VideoDecoder({
          output: (vf) => {
            const c = canvasRef.current;
            if (c) {
              if (c.width !== vf.displayWidth || c.height !== vf.displayHeight) {
                c.width = vf.displayWidth;
                c.height = vf.displayHeight;
              }
              c.getContext('2d')?.drawImage(vf, 0, 0);
            }
            vf.close();
            frames++;
          },
          error: (e) => fallback(`Video-Decoder: ${e.message}`),
        });
        decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' });
        setStreaming(true);
        setError(null);
      }
      try {
        decoder.decode(new EncodedVideoChunk({ type: ev.key ? 'key' : 'delta', timestamp: ev.pts, data: ev.data }));
      } catch (e) {
        fallback(e instanceof Error ? e.message : String(e));
      }
    });
    void api.startAdbStream(device.serial).then(
      (r) => {
        if (!r.ok) fallback(r.error ?? 'Stream konnte nicht starten');
      },
      (e) => fallback(e instanceof Error ? e.message : String(e)),
    );
    const fpsTimer = window.setInterval(() => {
      setFps(frames);
      frames = 0;
    }, 1000);
    return () => {
      alive = false;
      window.clearInterval(fpsTimer);
      unsub();
      resetDecoder();
      setStreaming(false);
      void api.stopAdbStream?.();
    };
  }, [active, api, device.serial, device.state, mode]);

  // Fallback: screenshot polling
  useEffect(() => {
    if (!active || device.state !== 'device' || mode !== 'poll') return;
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const cap = await api.capturePreview('mobile', false);
        const src = captureToDataUrl(cap);
        if (alive && src) {
          setFrame({ src, w: cap.width, h: cap.height });
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
      if (alive) timer = window.setTimeout(tick, document.hidden ? 3000 : 900);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active, api, device.serial, device.state, mode]);

  const toDevice = (clientX: number, clientY: number) => {
    const el = imgRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const nx = (clientX - r.left) / Math.max(1, r.width);
    const ny = (clientY - r.top) / Math.max(1, r.height);
    const w = device.screenWidth ?? frame?.w ?? 1080;
    const h = device.screenHeight ?? frame?.h ?? 2400;
    return { x: Math.round(nx * w), y: Math.round(ny * h) };
  };

  const onDown = (e: ReactPointerEvent) => {
    if (!interactive) return;
    start.current = toDevice(e.clientX, e.clientY);
  };
  const onUp = (e: ReactPointerEvent) => {
    if (!interactive || !start.current) return;
    const s = start.current;
    start.current = null;
    const end = toDevice(e.clientX, e.clientY);
    if (!end) return;
    const moved = Math.hypot(end.x - s.x, end.y - s.y) > 24;
    void api
      .interactPreview(
        moved
          ? { surface: 'mobile', action: 'swipe', x: s.x, y: s.y, endX: end.x, endY: end.y }
          : { surface: 'mobile', action: 'click', x: s.x, y: s.y },
      )
      .catch(() => undefined);
  };

  if (device.state !== 'device') {
    return (
      <div className="flex h-full items-center justify-center bg-black p-6 text-center text-xs text-warn">
        Gerät „{device.model || device.serial}“ ist {device.state}. Bitte USB-Debugging am Handy bestätigen.
      </div>
    );
  }

  return (
    <div
      data-surface="mobile"
      data-adb-serial={device.serial}
      className={cn('relative h-full w-full bg-black', interactive && 'cursor-pointer')}
      onPointerDown={onDown}
      onPointerUp={onUp}
    >
      {mode === 'stream' ? (
        <>
          <canvas
            ref={(el) => {
              canvasRef.current = el;
              imgRef.current = el;
            }}
            aria-label={`Bildschirm ${device.model}`}
            className="h-full w-full select-none"
            style={{ objectFit: 'fill' }}
          />
          {!streaming && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-muted">Starte Live-Bild…</div>
          )}
          {streaming && (
            <div className="pointer-events-none absolute top-1.5 right-1.5 rounded-full bg-black/55 px-1.5 py-px font-mono text-[9.5px] text-white/80">
              {fps} FPS
            </div>
          )}
        </>
      ) : frame ? (
        <img
          ref={(el) => {
            imgRef.current = el;
          }}
          src={frame.src}
          alt={`Bildschirm ${device.model}`}
          title={error ? `Live-Bild nicht verfügbar (${error}) – Screenshot-Modus` : undefined}
          draggable={false}
          className="h-full w-full object-fill select-none"
        />
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-muted">
          {error ? `Spiegelung fehlgeschlagen: ${error}` : 'Verbinde Bildschirm…'}
        </div>
      )}
    </div>
  );
}
