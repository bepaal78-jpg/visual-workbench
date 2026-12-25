/**
 * The Workbench itself: services (under the Supervisor), IPC, RPC for MCP, windows.
 * index.ts only boots Electron and calls runWorkbench().
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, promises as fs } from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forwardedHotkey, PREVIEW_FORWARDED_HOTKEYS, setLanguage, tr, type WorkbenchHotkeyId } from '@visual-workbench/core';
import type { AiActivityInfo, DevServerLogEntry, DevServerState, EnsureDevResult, InteractPayload, KnownProjectEntry, WorkbenchServerInput, PreviewSurfaceState, RemoteProjectInfo, SurfaceType, SurfaceViewInfo, UIAnnotation, WorkbenchRpcApi, WorkbenchStateSnapshot } from '@visual-workbench/core';
import { sameOrigin, visibleBounds } from './originCheck.js';
import { PerfMonitor } from './perf.js';
import { Supervisor } from './supervisor.js';
import { T3Activity } from './t3Activity.js';
import { AnnotationRunTracker } from './annotationRunTracker.js';
import { AI_CLEAR_SCRIPT } from './aiOverlay.js';
import { AiEditShow } from './aiEditShow.js';
import { frameworkHasHmr, isLocalPreviewUrl } from './previewRecovery.js';
import { diffFolders, sourceRootOf } from './versionDiff.js';
import { isInsideDir, mergeKnownProjects, normProjectPath, readMirrorSidecars } from './knownProjects.js';
import { defaultWindowsShortcutDirs, syncExeIcon, syncWindowsShortcutIcons } from './winShortcuts.js';
import { ReloadGuard, recordGpuCrash, shouldDisableGpuForNextLaunch } from './crashGuard.js';
import type { RemoteMirror as RemoteMirrorType, RemoteThreadInfo } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';
import type { HandoffImage } from './chatHandoff.js';
import type { AdbCommandAction, AddAnnotationInput, AnnotationPatch, ChatEvent, DetachablePanel, OpenVersionResult, ProjectVersionList, VersionView as VersionViewState, WorkbenchUiContext, SendChatPayload, WorkbenchConfigPatch } from '../preload/api.js';
import { RpcTokens } from './rpcToken.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..', '..');

/** Version of the running app code (an update from boot.mjs or the built-in one). */
function appVersion(): string {
  try {
    return String((JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/** Tells boot.mjs that this update version started fine (resets its failure counter). */
function markBootOk(): void {
  const boot = (globalThis as { __wbBoot?: { version: string; stateFile: string } }).__wbBoot;
  if (!boot) return;
  try {
    writeFileSync(boot.stateFile, JSON.stringify({ version: boot.version, attempts: 0 }));
  } catch {
    /* not critical */
  }
}

/** Everything the Workbench does after Electron is up (index.ts only boots). */
export async function runWorkbench(e: typeof import('electron')): Promise<void> {
  const { app, BrowserWindow, webContents, dialog, ipcMain, nativeImage, shell, session: electronSession } = e;
  app.setName('Visual Workbench');
  // Installs from before the rename keep their settings, projects and updates in the old folder.
  const legacyUserData = path.join(app.getPath('appData'), 'T3 Visual Workbench');
  // An explicit --user-data-dir (tests, second profile) always wins.
  if (!app.commandLine.hasSwitch('user-data-dir') && existsSync(legacyUserData)) app.setPath('userData', legacyUserData);
  // Low-footprint Chromium profile: cap renderer processes, caches and spare/BFCache memory.
  app.commandLine.appendSwitch('renderer-process-limit', '4');
  app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
  app.commandLine.appendSwitch('media-cache-size', String(32 * 1024 * 1024));
  app.commandLine.appendSwitch('disable-features', 'BackForwardCache,SpareRendererForSitePerProcess');
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  app.commandLine.appendSwitch('disable-sync');
  app.commandLine.appendSwitch('disable-default-apps');
  app.commandLine.appendSwitch('disable-speech-api');
  const gpuFallbackActive = shouldDisableGpuForNextLaunch(app.getPath('userData'));
  if (gpuFallbackActive) app.disableHardwareAcceleration();
  const reloadGuard = new ReloadGuard({ windowMs: 60_000, maxReloads: 3, baseDelayMs: 600, maxDelayMs: 8_000 });
  const previewOrigin = await import('./previewOrigin.js');
  previewOrigin.mapAliasHost(app);
  if (process.platform === 'win32') app.setAppUserModelId('com.t3workbench.desktop');
  // Never leak this into dev servers / Electron apps we spawn.
  delete process.env['ELECTRON_RUN_AS_NODE'];

  if (!app.requestSingleInstanceLock()) {
    markBootOk(); // another instance runs: this start was no failed update
    app.quit();
    return;
  }

  const [
    core,
    adapters,
    { StateStore },
    { PreviewController, makeBrowserLike },
    { WorkbenchRpcServer },
    { T3Bridge },
    { AdbCli },
    { ProjectCatalog },
    { T3Sync },
    { T3Embed, T3_EMBED_PARTITION },
    { RemoteMirror, lookupRemoteThread, mirrorPathFor, listRemoteProjects, sendRemoteThreadMessage, sshBaseArgs, sshExecutable, shQuote, runRemotePython },
    { findSshEnvironment, listSshEnvironments, setExtraSshEnvironmentsFile, listT3SshEnvironments },
    handoff,
    adbDeploy,
    adbConnect,
    adbStreamMod,
    versionsMod,
    { McpConnector },
    { NativeDockService },
    { Updater, fetchRemoteFile },
    { ProfileSync, extractSyncConfig, projectSyncKey },
    { WhiteboardStore, localWhiteboardKey, whiteboardSlotKey },
    { LidGuard },
    { remoteDevScript },
    { ErrorCollector },
    { RemoteActivityWatcher },
    serverReg,
    phoneMod,
    buildToolsMod,
    tauriMod,
  ] = await Promise.all([
      import('@visual-workbench/core'),
      import('@visual-workbench/adapters'),
      import('./stateStore.js'),
      import('./previewController.js'),
      import('./rpcServer.js'),
      import('./t3Bridge.js'),
      import('./adbCli.js'),
      import('./projectCatalog.js'),
      import('./t3Sync.js'),
      import('./t3Embed.js'),
      import('./remoteMirror.js'),
      import('./t3Environments.js'),
      import('./chatHandoff.js'),
      import('./adbDeploy.js'),
    import('./adbConnect.js'),
      import('./adbStream.js'),
      import('./versions.js'),
      import('./mcpConnect.js'),
      import('./nativeDockService.js'),
      import('./updater.js'),
      import('./profileSync.js'),
      import('./whiteboardStore.js'),
      import('./lidGuard.js'),
      import('./remoteDev.js'),
      import('./autoErrors.js'),
      import('./remoteActivity.js'),
      import('./serverRegistry.js'),
      import('./phoneInstall.js'),
      import('./buildTools.js'),
      import('./tauriBuild.js'),
    ]);
  const { IPC_CHANNELS, DEFAULT_WORKBENCH_RPC_PORT } = core;

  const logFile = path.join(app.getPath('userData'), 'workbench.log');
  const formatLogArg = (a: unknown): string => {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === 'string') return a;
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  };
  const log = (...args: unknown[]): void => {
    console.log('[workbench]', ...args);
    try {
      if (existsSync(logFile) && statSync(logFile).size > 512 * 1024) {
        try { renameSync(logFile, `${logFile}.old`); } catch { /* ignore */ }
      }
      appendFileSync(logFile, `${new Date().toISOString()} ${args.map(formatLogArg).join(' ')}\n`);
    } catch {
      /* logging must never fail */
    }
  };
  previewOrigin.onPreviewOriginProblem((msg) => log(msg));

  // Never let an unhandled async error crash the Windows GUI process silently.
  process.on('uncaughtException', (err) => log('uncaughtException:', err));
  process.on('unhandledRejection', (reason) => log('unhandledRejection:', reason));
  // Main-thread stall detector: a blocked event loop is what Windows reports as "reagiert nicht".
  // Logged (rate-limited) so a freeze always leaves a trace in workbench.log.
  {
    let expected = Date.now() + 500;
    let lastLogAt = 0;
    setInterval(() => {
      const now = Date.now();
      const lag = now - expected;
      expected = now + 500;
      if (lag > 300 && now - lastLogAt > 10_000) {
        lastLogAt = now;
        log(`main thread stalled ${lag} ms`);
      }
    }, 500).unref();
  }
  if (gpuFallbackActive) log('GPU software fallback active after previous repeated GPU crashes');
  app.on('child-process-gone', (_event, details) => {
    log('child-process-gone:', details.type, details.reason, details.exitCode);
    if (details.type === 'GPU' && details.reason !== 'clean-exit') {
      const triggered = recordGpuCrash(app.getPath('userData'));
      if (triggered) log('GPU crashed repeatedly — software rendering fallback will activate on next start');
      // Nudge visible windows to repaint cleanly after Chromium restarts the GPU process.
      setTimeout(() => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed() && w.isVisible()) {
            try {
              w.webContents.invalidate();
            } catch {
              /* ignore */
            }
          }
        }
      }, 400);
    }
  });
  // Native crashes leave no JS trace: keep local minidumps (never uploaded) and report new ones at start.
  try {
    e.crashReporter.start({ uploadToServer: false, compress: true });
    const dumps = path.join(app.getPath('crashDumps'), 'reports');
    if (existsSync(dumps)) {
      const recent = readdirSync(dumps).filter((f) => Date.now() - statSync(path.join(dumps, f)).mtimeMs < 3 * 86400000);
      if (recent.length) log(`crash dumps (3 days): ${recent.length} in ${dumps}`);
    }
  } catch (err) {
    log('crash reporter unavailable:', (err as Error).message);
  }
  const perf = new PerfMonitor(log, () => {
    const roles = new Map<number, string>();
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed()) continue;
      const url = wc.getURL();
      const what = isWorkbenchHost(wc) ? 'Workbench window' : t3embed.isEmbedGuest(wc) ? 'chat' : preview.surfaceOf(wc) ? `${preview.surfaceOf(wc)} preview` : url.slice(0, 60);
      const pid = wc.getOSProcessId();
      roles.set(pid, roles.has(pid) ? `${roles.get(pid)} + ${what}` : what);
    }
    return roles;
  });
  /** Every long-running part registers here: one bounded shutdown, one last-resort kill, one status list. */
  const supervisor = new Supervisor(log);
  const bootStartedAt = Date.now();

  // The preload is compiled as CommonJS; Node needs a package.json marker next to it
  // because apps/desktop/package.json declares "type": "module".
  const preloadPath = path.join(here, '..', 'preload', 'index.js');
  const preloadMarker = path.join(here, '..', 'preload', 'package.json');
  try {
    if (!existsSync(preloadMarker)) writeFileSync(preloadMarker, '{\n  "type": "commonjs"\n}\n');
  } catch (err) {
    log('could not write preload package.json marker', err);
  }

  // ------------------------------------------------------------ services

  let mainWindow: Electron.BrowserWindow | null = null;
  let profileSync: InstanceType<typeof ProfileSync> | null = null;
  let startupRestoreInProgress = false;
  /** Native desktop apps docked into the desktop panel (created once the IPC helpers exist). */
  let nativeDock: InstanceType<typeof NativeDockService> | null = null;
  /** Panels living in their own window ("lösen"). */
  const detachedWindows = new Map<DetachablePanel, Electron.BrowserWindow>();
  const workbenchWindows = (): Electron.BrowserWindow[] =>
    [mainWindow, ...detachedWindows.values()].filter((w): w is Electron.BrowserWindow => !!w && !w.isDestroyed() && !w.webContents.isDestroyed());
  const isWorkbenchHost = (wc: Electron.WebContents): boolean => workbenchWindows().some((w) => w.webContents.id === wc.id);
  const store = new StateStore(app.getPath('userData'));
  const catalog = new ProjectCatalog(app.getPath('userData'));
  const buildTools = new buildToolsMod.BuildTools({
    onStatus: (s) => {
      for (const w of workbenchWindows()) w.webContents.send(IPC_CHANNELS.BUILD_TOOLS_EVENT, s);
    },
    log: (msg) => log(msg),
  });
  /** Everything here looks at ANDROID_HOME: point it to our own SDK when the PC has none. */
  const useOwnSdk = (): void => {
    const own = buildTools.ownSdk;
    if (own && !process.env['ANDROID_HOME'] && !process.env['ANDROID_SDK_ROOT']) process.env['ANDROID_HOME'] = own;
  };
  useOwnSdk();
  const adb = new AdbCli();
  // `wb-serve …` = the built-in live server (wbServe.js), run on Electron's own Node runtime so it
  // works on every PC without an extra Node/npm install.
  const wbServeScript = path.join(here, 'wbServe.js');
  const wbElectronScript = path.join(here, 'wbElectronDev.js');
  /** Render scale of the docked app (desktop format scaled into the panel), read by wb-electron. */
  const nativeScaleFile = path.join(app.getPath('userData'), 'native-scale.json');
  const nativeDockFile = path.join(app.getPath('userData'), 'native-docked.json');
  type ResolveFn = NonNullable<ConstructorParameters<typeof adapters.DevServerManager>[0]>['resolveCommand'];
  let remoteDevCommand: NonNullable<ResolveFn> = () => null;
  const dev = new adapters.DevServerManager({
    resolveCommand: (command, ctx) => {
      const m = /^\s*wb-serve(?:\s+([\s\S]*))?$/.exec(command);
      if (m) return { command: `"${process.execPath}" "${wbServeScript}" ${m[1] ?? ''}`.trim(), env: { ELECTRON_RUN_AS_NODE: '1' }, local: true };
      // `wb-electron` = fast dev runner for native Electron apps (wbElectronDev.js), same Node runtime.
      if (/^\s*wb-electron\s*$/.test(command)) {
        const run = `"${process.execPath}" "${wbElectronScript}"`;
        const remote = remoteDevCommand('wb-electron', ctx);
        // Only where docking exists (Windows): elsewhere the window must open normally.
        const env = { ELECTRON_RUN_AS_NODE: '1', WB_NATIVE_SCALE_FILE: nativeScaleFile, ...(process.platform === 'win32' ? { WB_DOCK_FILE: nativeDockFile } : {}) };
        if (!remote) return { command: run, env, local: true };
        return { ...remote, command: remote.command.replace(/wb-electron$/, run), env: { ...(remote.env ?? {}), ...env }, local: true };
      }
      return remoteDevCommand(command, ctx);
    },
  });
  /** Extra split views (marked by their user agent when they attach) – never MCP/annotation surfaces. */
  const splitGuests = new Set<number>();
  /** Embedded pages swallow key presses: hand Workbench shortcuts back to the window that shows them. */
  const forwardHotkeys = (guest: Electron.WebContents, host: Electron.WebContents, ids: readonly WorkbenchHotkeyId[]): void => {
    guest.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const hit = forwardedHotkey(
        { key: input.key, ctrlKey: input.control, metaKey: input.meta, altKey: input.alt, shiftKey: input.shift },
        store.getConfig().hotkeys,
        ids,
      );
      if (!hit) return;
      event.preventDefault();
      if (input.isAutoRepeat) return;
      // Only previews can be reloaded or themed in a detached panel window; the rest lives in the main window.
      const local = hit.id === 'reloadPreviews' || hit.id === 'toggleDarkPreview' || hit.id === 'toggleAnnotate';
      const main = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
      const target = local || !main ? host : main;
      if (hit.id.startsWith('focus')) target.focus();
      if (!target.isDestroyed()) target.send(IPC_CHANNELS.T3_EMBED_SHORTCUT, hit.combo);
    });
  };
  const preview = new PreviewController({
    getMainWindow: () => mainWindow,
    store,
    adb,
    getNativeWindowHint: () => {
      const hwnd = nativeDock?.dock.dockedWindow();
      if (hwnd) {
        const st = nativeDock!.getState();
        return { hwnd, label: `${st.exe ?? ''}|${st.title ?? ''}` };
      }
      return dev.getDetection()?.nativeWindow ?? null;
    },
    isExcludedWebview: (wc) => t3embed.isEmbedGuest(wc) || isCompareGuest(wc) || splitGuests.has(wc.id),
    isWorkbenchHost,
    // Only the live app counts (not an older version shown in the preview).
    onConsoleError: (msg) => {
      if (!versionView.active) projectErrors.add('seite', msg);
    },
    onFreeze: (surface, dataUrl) => send(IPC_CHANNELS.PREVIEW_FREEZE_EVENT, { surface, dataUrl }),
    onGuestGone: (surface, reason, exitCode, gaveUp) => {
      const msg = `Vorschau${surface ? ` (${surface})` : ''}: Seitenprozess beendet – ${reason}${exitCode ? ` (Code ${exitCode})` : ''}${gaveUp ? ', Vorschau wird neu aufgebaut' : ''}`;
      log(msg);
      if (!versionView.active) projectErrors.add('seite', msg);
      if (gaveUp) send(IPC_CHANNELS.PREVIEW_REMOUNT_EVENT, { surface, reason });
    },
    // A hot full reload wiped the AI pointer: show the last edit again on the new page.
    onPageShown: (surface) => editShow.pageShown(surface),
  });

  const send = (channel: string, payload: unknown): void => {
    for (const w of workbenchWindows()) w.webContents.send(channel, payload);
  };
  /** Errors of the open project for the AI to check itself (MCP workbench_get_errors). */
  const projectErrors = new ErrorCollector();
  /** The side-by-side comparison <webview> (versions) – never a preview surface for MCP/annotations. */
  const COMPARE_PARTITION = 'persist:wb-compare';
  const isCompareGuest = (wc: Electron.WebContents): boolean => {
    try {
      return wc.session === electronSession.fromPartition(COMPARE_PARTITION);
    } catch {
      return false;
    }
  };

  // Dev server → state + batched log events.
  let logBatch: DevServerLogEntry[] = [];
  let logTimer: NodeJS.Timeout | null = null;
  let prevDevStatus: DevServerState['status'] = 'idle';
  // After a restart the previews must load from the NEW server (the early 'restart' reload can still hit the old one).
  let reloadWhenRunning = false;
  // Projects with Google sign-in: their live preview runs under the registered https origin.
  let liveAlias = false;
  const syncLiveAlias = (s: DevServerState = store.getSnapshot().devServer): void => {
    let port: number | null = null;
    try {
      if (liveAlias && s.desktopUrl) port = Number(new URL(s.desktopUrl).port || 80);
    } catch {
      /* no URL */
    }
    previewOrigin.setLiveAliasPort(port);
  };
  dev.on('state', (s: DevServerState) => {
    store.setDevServer(s);
    nativeDock?.refresh();
    syncLiveAlias(s);
    if (prevDevStatus !== 'running' && s.status === 'running') {
      if (reloadWhenRunning) preview.reloadAll();
      else preview.reloadFailed();
      reloadWhenRunning = false;
    }
    prevDevStatus = s.status;
  });
  dev.on('log', (entry: DevServerLogEntry) => {
    if (entry.isError && entry.text) projectErrors.add('server', entry.text);
    logBatch.push(entry);
    if (!logTimer) {
      logTimer = setTimeout(() => {
        logTimer = null;
        const batch = logBatch;
        logBatch = [];
        send(IPC_CHANNELS.DEV_LOG_EVENT, batch);
      }, 50);
    }
  });
  dev.on('reload', (ev) => {
    const noHmr = !frameworkHasHmr(dev.getState().framework);
    if (ev.source === 'manual' || ev.source === 'restart' || (ev.source === 'file-watcher' && noHmr)) preview.reloadAll();
  });

  // The dev server moved to another port (e.g. 5173 was taken, Vite took 5174): a preview still on the
  // old/default origin would show a foreign app – move it to the real one, keeping the route.
  const oldDevOrigins = new Set<string>();
  let lastDevOrigin = '';
  let lastDevProject = '';
  const followPending = { desktop: '', mobile: '' };
  store.on('changed', (snap) => {
    // Another project: its old ports are not "moved" – the user may run other apps there.
    if (snap.config.projectPath !== lastDevProject) {
      lastDevProject = snap.config.projectPath;
      oldDevOrigins.clear();
      lastDevOrigin = '';
    }
    const originOf = (u: string | null | undefined): string => {
      try {
        return u ? new URL(u).origin : '';
      } catch {
        return '';
      }
    };
    const now = originOf(snap.devServer.desktopUrl);
    if (!now) return;
    if (lastDevOrigin && lastDevOrigin !== now) oldDevOrigins.add(lastDevOrigin);
    lastDevOrigin = now;
    oldDevOrigins.delete(now);
    if (!oldDevOrigins.size || snap.devServer.status !== 'running') return;
    for (const surface of ['desktop', 'mobile'] as const) {
      const cur = surface === 'desktop' ? snap.desktopCurrentUrl : snap.mobileCurrentUrl;
      const want = originOf(surface === 'desktop' ? snap.devServer.desktopUrl : snap.devServer.mobileUrl || snap.devServer.desktopUrl);
      if (!cur || !want || !oldDevOrigins.has(originOf(cur))) continue;
      const u = new URL(cur);
      const target = want + u.pathname + u.search + u.hash;
      if (followPending[surface] === target) continue;
      followPending[surface] = target;
      log(`preview follows dev server: ${surface} ${originOf(cur)} → ${want}`);
      queueMicrotask(() =>
        void preview
          .navigate(surface, target)
          .catch(() => store.setCurrentUrl(surface, target))
          .finally(() => setTimeout(() => (followPending[surface] = ''), 3000)),
      );
    }
  });
  store.on('changed', (snapshot) => {
    setLanguage(snapshot.config.language);
    send(IPC_CHANNELS.STATE_CHANGED, snapshot);
  });

  const emitChat = (event: ChatEvent): void => send(IPC_CHANNELS.CHAT_EVENT, event);

  // "MCP connected" = an RPC client talked to us within the last 60 s.
  let mcpTimer: NodeJS.Timeout | null = null;
  const markMcpActivity = (): void => {
    store.setMcpConnected(true);
    if (mcpTimer) clearTimeout(mcpTimer);
    mcpTimer = setTimeout(() => store.setMcpConnected(false), 60_000);
  };

  // Filled further down once the version manager / AI activity service exist.
  let describeSurfaces: () => { desktop: SurfaceViewInfo; mobile: SurfaceViewInfo } | null = () => null;
  let currentAiActivity: () => AiActivityInfo | null = () => null;
  // Which version the previews show (shared by all windows and the AI over MCP).
  let versionView: VersionViewState = { active: null, compare: null };
  let uiContext: WorkbenchUiContext = { layout: 'unknown', view: 'unknown', hiddenPanels: [], interactionMode: 'interact' };
  /**
   * The AI needs this preview: a hidden one is squeezed to nothing (wrong screenshots, clicks into the
   * void) or already unloaded. Shows it first and waits until its page is there.
   */
  const ensureShown = async (surface: SurfaceType): Promise<void> => {
    const snap = store.getSnapshot();
    if (surface === 'mobile' && snap.config.mobileBridgeMode === 'adb') return;
    if (detachedWindows.has(surface) || !mainWindow || mainWindow.isDestroyed()) return;
    const host = mainWindow.webContents;
    const usable = (): Promise<boolean> =>
      host
        .executeJavaScript(
          `(()=>{const w=document.querySelector('webview[data-surface="${surface}"]');if(!w)return false;return !w.closest('.invisible')&&w.offsetWidth>=150})()`,
          false,
        )
        .catch(() => true) as Promise<boolean>;
    if (await usable()) return;
    const url = surface === 'mobile' ? snap.mobileCurrentUrl || snap.config.mobileUrl || snap.devServer.mobileUrl : snap.desktopCurrentUrl || snap.config.desktopUrl || snap.devServer.desktopUrl;
    if (!url || nativeDock?.getState().wanted) return; // nothing to show there
    send(IPC_CHANNELS.UI_SHOW_SURFACE_EVENT, surface);
    const until = Date.now() + 8000;
    let shown = false;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      shown ||= await usable();
      const wc = shown ? preview.findWebContents(surface) : null;
      if (wc && !wc.isDestroyed() && !wc.isLoading() && /^(https?|file):/.test(wc.getURL())) {
        await new Promise((r) => setTimeout(r, 250)); // the page re-lays out at its new width
        return;
      }
    }
    log(`AI needs the ${surface} preview, but it did not appear`);
  };
  const rpcApi: WorkbenchRpcApi = {
    getState: async () => ({
      ...store.getSnapshot(),
      versionView,
      uiContext: { ...uiContext, detachedPanels: [...detachedWindows.keys()] },
      surfaces: describeSurfaces(),
      aiActivity: currentAiActivity(),
      perf: perf.snapshot(),
      services: supervisor.list(),
      nativeApp: nativeDock && nativeDock.getState().wanted ? { status: nativeDock.getState().status, title: nativeDock.getState().title, exe: nativeDock.getState().exe } : null,
    }),
    // MCP calls = the AI looks at / operates the preview: show it like Claude's desktop control (no tokens).
    capture: async (surface, includeAnnotations, maxWidth) => {
      await ensureShown(surface);
      const res = await preview.capture(surface, includeAnnotations ?? false, maxWidth);
      void preview.showAiPointer(surface, { action: 'look', label: 'Sieht sich die Ansicht an' });
      return res;
    },
    inspect: async (surface) => {
      await ensureShown(surface);
      const res = await preview.inspect(surface);
      void preview.showAiPointer(surface, { action: 'look', label: 'Liest die Seitenstruktur' });
      return res;
    },
    interact: async (payload) => {
      if (payload.action !== 'switch_device' && payload.action !== 'rotate') await ensureShown(payload.surface);
      return preview.interact(payload, { ai: true });
    },
    getAnnotations: async (statusFilter) => store.getAnnotations(statusFilter ?? 'all'),
    addAiAnnotation: async (payload) => {
      if (payload.target) await ensureShown(payload.surface);
      const rect = payload.target ? await preview.locate(payload.surface, payload.target) : payload.rect;
      if (!rect) throw new Error('rect oder target fehlt');
      const thumbnailDataUrl = await preview.captureCrop(payload.surface, rect).catch(() => null);
      const created = store.addAnnotation({
        surface: payload.surface,
        rect,
        comment: payload.comment,
        author: 'ai',
        selectedForPrompt: false,
        ...(payload.routeOrActivity ? { routeOrActivity: payload.routeOrActivity } : {}),
        ...(payload.deviceLabel ? { deviceLabel: payload.deviceLabel } : {}),
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      });
      profileSync?.schedulePush();
      return created;
    },
    updateAnnotationStatus: async (payload) => {
      const updated = store.updateAnnotation(payload.id, { status: payload.status, ...(payload.resolutionNote ? { resolutionNote: payload.resolutionNote } : {}) });
      if (updated) profileSync?.schedulePush();
      if (updated && payload.resolutionNote) {
        const note = store.addChatMessage({
          id: `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          role: 'system',
          content: `[${updated.id}] → ${payload.status}: ${payload.resolutionNote}`,
          attachedAnnotationIds: [updated.id],
          createdAt: new Date().toISOString(),
        });
        emitChat({ type: 'message', message: note });
      }
      return updated;
    },
    waitForReload: async (timeoutMs) => {
      const res = await dev.waitForReload(timeoutMs ?? 5000);
      if (res.reloaded) await preview.settled();
      return res;
    },
  };

  const rpcTokens = new RpcTokens();
  let rpc = new WorkbenchRpcServer(rpcApi, {
    port: Number(process.env['WORKBENCH_RPC_PORT']) || store.getConfig().t3Code.mcpPort || DEFAULT_WORKBENCH_RPC_PORT,
    onRequest: markMcpActivity,
    log,
    tokens: () => rpcTokens.all(),
  });

  const t3 = new T3Bridge({
    store,
    capture: (surface, includeAnnotations) => preview.capture(surface, includeAnnotations),
    emit: emitChat,
    rpcStatus: () => ({ port: rpc.getPort(), listening: rpc.isListening() }),
  });

  // ------------------------------------------- remote T3 projects in the project list
  // Every SSH-reachable T3 environment contributes its projects (same list as T3's sidebar). Opening one
  // starts the mirror first, so a server project works exactly like a local one – no chat needed.
  setExtraSshEnvironmentsFile(path.join(app.getPath('userData'), 'remote-ssh.json'));
  // Servers added in the Workbench (Settings → Servers / project switcher) live in the same file.
  const servers = new serverReg.ServerRegistry(path.join(app.getPath('userData'), 'remote-ssh.json'), listT3SshEnvironments);
  const mirrorBase = path.join(app.getPath('userData'), 'remote-mirrors');
  let remoteEntries: KnownProjectEntry[] = [];
  let loadedRemoteEnvs = new Set<string>();
  // Project groups (server file ~/.t3-workbench/project-groups.json): member folder → primary folder.
  // Members are hidden from the project list and share the primary's whiteboard. Cached for offline starts.
  const groupsFile = path.join(app.getPath('userData'), 'project-groups-cache.json');
  const normGroupPath = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '');
  let groupOf = new Map<string, string>();
  try {
    const raw = JSON.parse(readFileSync(groupsFile, 'utf8')) as Record<string, string>;
    groupOf = new Map(Object.entries(raw).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'));
  } catch {
    /* no groups yet */
  }
  /** Primary folder of a (remote) project path or a folder inside it; the path itself when not grouped. */
  const groupRoot = (p: string): string => {
    const n = normGroupPath(p);
    for (const [member, primary] of groupOf) {
      if (n === member) return primary;
      if (n.startsWith(`${member}/`)) return primary + n.slice(member.length);
    }
    return n;
  };
  const isGroupMember = (p: string | undefined): boolean => Boolean(p && groupOf.has(normGroupPath(p)));
  let sshEnvCache: SshEnvironment[] = [];
  const mirrorSidecarEntries = (): KnownProjectEntry[] => readMirrorSidecars(mirrorBase, sshEnvCache);
  const remoteCatalogEntries = (): KnownProjectEntry[] => {
    const seen = new Set<string>();
    const out: KnownProjectEntry[] = [];
    for (const e of [...remoteEntries, ...mirrorSidecarEntries()]) {
      const k = normProjectPath(e.path);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
    return out;
  };
  const remoteEntryFor = (localPath: string): KnownProjectEntry | null => {
    const key = normProjectPath(localPath);
    return remoteCatalogEntries().find((e) => normProjectPath(e.path) === key) ?? null;
  };
  /**
   * Server projects with "Dev-Server auf: Server": the dev command runs on the server in the project folder,
   * an SSH tunnel brings its port to localhost here – nothing is installed or built on this device.
   */
  remoteDevCommand = (command, ctx) => {
    // T3 server project, or any mirrored server folder (e.g. an older version made live).
    const known = remoteEntryFor(ctx.projectPath);
    const mirrored =
      mirror && mirrorEnv && path.resolve(mirrorPathFor(mirrorBase, mirrorEnv, mirror.remoteRoot)).toLowerCase() === path.resolve(ctx.projectPath).toLowerCase()
        ? { remotePath: mirror.remoteRoot, remoteEnvironmentId: mirrorEnv.environmentId }
        : null;
    const entry = known?.remotePath && known.remoteEnvironmentId ? { remotePath: known.remotePath, remoteEnvironmentId: known.remoteEnvironmentId } : mirrored;
    if (!entry) return null;
    // Desktop apps (Electron) open a real window – that only works here, never on a headless server.
    // Its packages are installed here once (node_modules is never mirrored); an aborted install
    // (no .package-lock.json) is repaired the same way.
    if (dev.getDetection()?.framework === 'electron') {
      const nm = path.join(ctx.cwd, 'node_modules');
      const installed = existsSync(path.join(nm, '.package-lock.json'));
      const hasBinary = !existsSync(path.join(nm, 'electron', 'install.js')) || existsSync(path.join(nm, 'electron', 'dist'));
      if ((installed && hasBinary) || /^\s*(?:npm|pnpm|yarn|bun)\s+(?:install|ci)\b/.test(command)) return null;
      const steps: string[] = [];
      // --package-lock=false: a lock written on the server lacks this OS's native packages; nothing is written back.
      if (!installed) steps.push('npm install --no-audit --no-fund --package-lock=false');
      // npm 11 blocks install scripts by default → fetch the Electron binary explicitly.
      steps.push(`node -e "require('fs').existsSync('node_modules/electron/install.js')&&require('./node_modules/electron/install.js')"`);
      return { command: `${steps.join(' && ')} && ${command}`, note: 'Desktop-App: Pakete werden einmalig auf diesem Gerät installiert, dann startet sie hier.' };
    }
    let why = '';
    if (store.getConfig().remoteDevServerOn !== 'server') {
      // Node project whose packages only exist on the server: run it there instead of installing
      // hundreds of MB on this device (fast switch, nothing left behind here).
      const needsPackages =
        existsSync(path.join(ctx.cwd, 'package.json')) &&
        !existsSync(path.join(ctx.cwd, 'node_modules')) &&
        !existsSync(path.join(ctx.projectPath, 'node_modules'));
      if (!needsPackages) return null;
      why = ' – Pakete liegen nur auf dem Server, hier wird nichts installiert';
    }
    const env = sshEnvCache.find((e) => e.environmentId === entry.remoteEnvironmentId) ?? (mirrorEnv?.environmentId === entry.remoteEnvironmentId ? mirrorEnv : undefined);
    // The server keeps the project's packages: no install step there; pnpm/yarn scripts also run via npm.
    command = command.replace(/^(?:\s*(?:npm|pnpm|yarn|bun)\s+(?:install|ci)\b[^&]*&&\s*)+/, '');
    const port = adapters.commandPort(command, ctx.url);
    if (!env || !port) {
      return { command, note: 'Dev-Server läuft auf diesem Gerät (Server-Verbindung oder Port unbekannt).' };
    }
    const rel = path.relative(ctx.projectPath, ctx.cwd).split(path.sep).filter(Boolean).join('/');
    const dir = rel ? `${entry.remotePath.replace(/\/+$/, '')}/${rel}` : entry.remotePath;
    // The dev server runs detached on the server under a small supervisor: a dropped connection (Wi-Fi,
    // sleep, VPN switch) no longer kills it, a crash restarts it, and a reconnect attaches to the warm
    // server instantly. Not attached for 30 min → it ends itself. The SSH session only tunnels + shows the log.
    const script = remoteDevScript({ dir, port, command, fresh: ctx.fresh === true });
    const base = sshBaseArgs(env).map((a) => (a.startsWith('ServerAliveInterval=') ? 'ServerAliveInterval=5' : a));
    const target = base.pop()!;
    const args = ['-tt', '-o', 'ExitOnForwardFailure=yes', ...base, '-L', `${port}:localhost:${port}`, target];
    // Windows argv quoting: backslashes double only before a quote or the closing quote.
    const q = (a: string): string =>
      /[\s"]/.test(a) ? `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : a;
    // base64: no quoting issues on the way through cmd.exe → ssh → remote shell. gzip: cmd.exe cuts at 8191 characters.
    const b64 = gzipSync(Buffer.from(script, 'utf8'), { level: 9 }).toString('base64');
    return {
      command: [q(sshExecutable()), ...args.map(q), `"echo ${b64} | base64 -d | gunzip | bash"`].join(' '),
      note: `Dev-Server läuft dauerhaft auf ${env.label} (${dir}), Port ${port} per SSH-Tunnel${why}.`,
    };
  };
  const refreshRemoteProjects = async (): Promise<boolean> => {
    const envs = await listSshEnvironments().catch(() => []);
    sshEnvCache = envs;
    const next: KnownProjectEntry[] = [];
    // Folders opened on servers added in the Workbench (no T3 Code needed on the server).
    for (const srv of servers.own()) {
      const env = envs.find((e) => e.environmentId === srv.id);
      if (!env) continue;
      for (const folder of srv.folders ?? []) {
        next.push({
          id: `wbs:${srv.id}:${folder}`,
          title: path.posix.basename(folder) || folder,
          path: mirrorPathFor(mirrorBase, env, folder),
          source: 'recent',
          remoteEnvironmentId: srv.id,
          remoteLabel: srv.label,
          remotePath: folder,
        });
      }
    }
    const nextLoaded = new Set<string>();
    const nextGroups = new Map<string, string>();
    let groupsKnown = false;
    let someOffline = false;
    await Promise.all(
      envs.map(async (env) => {
        try {
          const rows = await listRemoteProjects(env);
          nextLoaded.add(env.environmentId);
          groupsKnown = true;
          for (const r of rows) {
            for (const m of r.members ?? []) nextGroups.set(normGroupPath(m), normGroupPath(r.root));
            next.push({
              id: `t3r:${env.environmentId}:${r.id}`,
              title: r.title,
              path: mirrorPathFor(mirrorBase, env, r.root),
              source: 't3-code',
              t3ProjectId: r.id,
              t3Pinned: Boolean(r.pinnedAt),
              t3Kind: 'project',
              remoteEnvironmentId: env.environmentId,
              remoteLabel: env.label,
              remotePath: r.root,
            });
          }
        } catch (err) {
          // Server unreachable: keep its last known projects.
          log(`remote projects of ${env.label} unavailable:`, (err as Error).message);
          someOffline = true;
          next.push(...remoteEntries.filter((e) => e.remoteEnvironmentId === env.environmentId && !e.id.startsWith('wbs:')));
        }
      }),
    );
    if (groupsKnown) {
      const before = JSON.stringify([...groupOf]);
      // A server is offline: its groups are not in this answer – keep the known ones (groups carry no server id).
      groupOf = someOffline ? new Map([...groupOf, ...nextGroups]) : nextGroups;
      if (JSON.stringify([...groupOf]) !== before) {
        log(`project groups: ${[...groupOf].map(([m, p]) => `${m} -> ${p}`).join(', ') || 'none'}`);
        try {
          writeFileSync(groupsFile, JSON.stringify(Object.fromEntries(groupOf)), 'utf8');
        } catch {
          /* cache only */
        }
      }
    }
    const sig = (l: KnownProjectEntry[]): string => l.map((e) => `${e.id}|${e.title}|${e.path}|${e.t3Pinned}`).join('\n');
    const changed = sig(next) !== sig(remoteEntries);
    remoteEntries = next;
    loadedRemoteEnvs = nextLoaded;
    return changed;
  };

  const applyKnownProjects = (localEntries: KnownProjectEntry[]): KnownProjectEntry[] => {
    const merged = mergeKnownProjects({
      remote: remoteEntries,
      mirrorSidecars: mirrorSidecarEntries(),
      localT3: localEntries,
      recentPaths: store.getRecentProjects(),
      mirrorBase,
      strictT3: t3sync.isAvailable(),
      loadedRemoteEnvs,
    }).filter((e) => !isGroupMember(e.remotePath));
    store.setKnownProjects(merged);
    return merged;
  };

  // Mirrors T3 Code projects + threads (read: T3 database, write: official t3 CLI).
  const t3sync = new T3Sync({
    getProjectPath: () => store.getConfig().projectPath,
    shouldEnsureProject: (folder) => !isInsideDir(folder, mirrorBase),
    // Message history (one `t3 thread show` CLI process per refresh) only feeds the native fallback chat.
    wantsHistory: () => nativeChatShown(),
    onDbChange: () => onT3DbChange(),
    onState: (s) => send(IPC_CHANNELS.T3_SYNC_EVENT, s),
    onHistory: (threadId, messages) => emitChat({ type: 'history', threadId, messages }),
    onProjects: (entries) => void applyKnownProjects(entries),
    log,
  });

  // The real T3 Code UI, embedded as the left half of the window (paired via `t3 pair`).
  // Following: T3 opens a thread of another project → the Workbench opens that project;
  // the Workbench opens a project → T3 shows that project's latest thread.
  let followingT3 = false;
  const t3embed = new T3Embed({
    sync: t3sync,
    fromPartition: (p) => electronSession.fromPartition(p),
    openExternal: (url) => void shell.openExternal(url),
    userDataDir: app.getPath('userData'),
    onState: (s) => {
      send(IPC_CHANNELS.T3_EMBED_EVENT, s);
      const wanted = nativeChatShown();
      if (wanted && !nativeChatWasShown) t3sync.historyRequested();
      nativeChatWasShown = wanted;
    },
    onThreadShown: (threadId, environmentId, initial) => void followT3Thread(threadId, environmentId, initial === true),
    listEnvironments: () => listSshEnvironments(),
    log,
  });

  /** Mirrors ChatPanel: the native chat only replaces the embedded T3 UI when T3 isn't usable. */
  let nativeChatWasShown = false;
  function nativeChatShown(): boolean {
    const phase = t3embed.getState().phase;
    return phase === 'unavailable' || phase === 'error';
  }
  // ------------------------------------------------- AI activity ("wo arbeitet die KI gerade?")
  // Read from T3's own database on every (throttled) write – no tokens, no CLI, nothing while idle.
  const aiThumbs = new Map<string, string>();
  let lastThumbAt = 0;
  const activity = new T3Activity({
    projectRoots: () => [store.getConfig().projectPath ?? ''],
    projectThreadIds: () => t3sync.getState().threads.map((t) => t.threadId),
    onChange: (info, fresh) => {
      send(IPC_CHANNELS.AI_ACTIVITY_EVENT, info);
      for (const step of fresh) editShow.add(step);
    },
    log,
  });
  /** T3 wrote to its database (throttled): other readers of it hook in here. */
  let onT3DbChange: () => void = () => activity.poll();
  currentAiActivity = () => activity.getInfo();

  /** Every UI edit appears in both live previews while the AI goes on working. */
  const editShow = new AiEditShow({
    root: () => store.getConfig().projectPath ?? null,
    surfaces: () => {
      const views = describeSurfaces();
      // Live project page, or another local page (e.g. a static file server); never frozen versions or foreign websites.
      return (['desktop', 'mobile'] as const).filter(
        (s) => !views || views[s].shows === 'live' || (views[s].shows === 'other' && isLocalPreviewUrl(views[s].url ?? '')),
      );
    },
    draw: (surface, payload) => preview.drawAiActivity(surface, payload),
    hasHmr: () => frameworkHasHmr(dev.getState().framework),
    reload: (surface) => preview.reloadLive(surface),
    clear: () => void preview.clearAiActivity(AI_CLEAR_SCRIPT),
    onShown: (step, surfaces) => {
      if (surfaces.includes('desktop') && step.status === 'completed') void captureStepThumb(step.id);
    },
  });

  /** Small picture for the step timeline, at most one every 2.5 s. */
  async function captureStepThumb(stepId: string): Promise<void> {
    if (Date.now() - lastThumbAt < 2500) return;
    lastThumbAt = Date.now();
    try {
      const cap = await preview.capture('desktop', false, 320, true);
      const dataUrl = `data:image/png;base64,${cap.pngBase64}`;
      aiThumbs.set(stepId, dataUrl);
      if (aiThumbs.size > 30) aiThumbs.delete(aiThumbs.keys().next().value!);
      send(IPC_CHANNELS.AI_STEP_THUMB_EVENT, { id: stepId, dataUrl });
    } catch {
      /* preview not capturable right now */
    }
  }

  // ------------------------------------------------- remote projects (SSH environments)
  // A chat of a remote T3 environment works on files on that server. The Workbench mirrors the project
  // to this PC (one sleeping inotify watcher on the server, nothing else) and runs dev server + builds
  // locally – the server never does preview work.
  const remoteThreadCache = new Map<string, RemoteThreadInfo>();
  let mirror: RemoteMirrorType | null = null;
  let mirrorEnv: SshEnvironment | null = null;
  const remoteSidecar = (localPath: string): string => `${localPath}.wb-remote.json`;

  /** Live "what is the AI doing" of the server that hosts the open remote project. */
  let remoteActivity: InstanceType<typeof RemoteActivityWatcher> | null = null;
  const stopRemoteActivity = (): void => {
    if (!remoteActivity) return;
    remoteActivity.stop();
    remoteActivity = null;
    activity.clearRemote();
  };
  const startRemoteActivity = (env: SshEnvironment, remoteRoot: string, localPath: string): void => {
    if (remoteActivity && remoteActivity.env.environmentId === env.environmentId && remoteActivity.remoteRoot === remoteRoot) return;
    stopRemoteActivity();
    const root = remoteRoot.replace(/\/+$/, '');
    const w = new RemoteActivityWatcher(
      env,
      root,
      (tick) => {
        if (remoteActivity !== w) return;
        activity.applyRemote(tick, root, (p) => (p === root || p.startsWith(root + '/') ? path.join(localPath, ...p.slice(root.length + 1).split('/')) : null));
      },
      log,
    );
    remoteActivity = w;
    w.start();
  };

  const stopMirror = (): void => {
    stopRemoteActivity();
    if (!mirror) return;
    mirror.stop();
    mirror = null;
    mirrorEnv = null;
    store.setRemoteProject(null);
  };

  /** Starts (or keeps) the mirror of `remoteRoot` and returns its local folder. */
  const ensureMirror = async (env: SshEnvironment, remoteRoot: string): Promise<string> => {
    const localPath = mirrorPathFor(mirrorBase, env, remoteRoot);
    if (mirror && mirrorEnv?.environmentId === env.environmentId && mirror.remoteRoot === remoteRoot) return localPath;
    stopMirror();
    const info: RemoteProjectInfo = {
      environmentId: env.environmentId,
      label: env.label,
      host: env.host,
      user: env.user,
      port: env.port,
      remotePath: remoteRoot,
      localPath,
      status: 'syncing',
      detail: 'Verbinde …',
      filesSynced: 0,
      lastChangeAt: null,
    };
    const m = new RemoteMirror({
      env,
      remoteRoot,
      localRoot: localPath,
      // The AI on the server edited a file: show it like a local AI step (pointer + frame via DOM changes).
      onChange: (rel, diff) => {
        if (mirror === m && !/(^|\/)(dist|build|out|node_modules|\.git)\//.test(rel)) activity.noteRemoteFileChange(path.join(localPath, rel), diff);
      },
      onStatus: (st) => {
        if (mirror === m) store.patchRemoteProject({ status: st.status, detail: st.detail, filesSynced: st.filesSynced, lastChangeAt: st.lastChangeAt });
      },
      log,
    });
    mirror = m;
    mirrorEnv = env;
    store.setRemoteProject(info);
    startRemoteActivity(env, remoteRoot, localPath);
    try {
      writeFileSync(remoteSidecar(localPath), JSON.stringify({ environmentId: env.environmentId, remoteRoot }, null, 2));
    } catch {
      /* only used to reopen the mirror later */
    }
    try {
      await Promise.race([m.start(), new Promise((_, rej) => setTimeout(() => rej(new Error('Zeitüberschreitung beim ersten Abgleich')), 60_000))]);
    } catch (err) {
      log('remote mirror first sync failed:', (err as Error).message);
      // A workspace root / giant folder: never mirrored, the open fails with the reason.
      const gone = (err as Error).name === 'MirrorGoneError';
      if (gone || (err as Error).name === 'MirrorTooLargeError') {
        Object.assign(err as Error, { environmentId: env.environmentId, remotePath: remoteRoot });
        // A folder that no longer exists on the server never stays in the project list.
        if (gone) store.forgetRecent(localPath);
        if (mirror === m) stopMirror();
        // A partial copy from older versions (can be gigabytes): removed in the background.
        for (const f of [localPath, `${localPath}.wb-mirror-state.json`, remoteSidecar(localPath)]) void fs.rm(f, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
      // Keeps reconnecting in the background; an older copy of the files may already be there.
      if (!existsSync(localPath)) throw err;
    }
    return localPath;
  };

  /** A folder below remote-mirrors/ that belongs to a remote project → (re)start its mirror. */
  const resumeMirrorFor = async (localPath: string): Promise<boolean> => {
    if (!path.resolve(localPath).toLowerCase().startsWith(path.resolve(mirrorBase).toLowerCase() + path.sep)) return false;
    try {
      const meta = JSON.parse(readFileSync(remoteSidecar(path.resolve(localPath)), 'utf8')) as { environmentId?: string; remoteRoot?: string };
      if (!meta.environmentId || !meta.remoteRoot) return false;
      const env = await findSshEnvironment(meta.environmentId);
      if (!env) return false;
      await ensureMirror(env, meta.remoteRoot);
      return true;
    } catch (err) {
      log('remote mirror resume failed:', (err as Error).message);
      if ((err as Error).name === 'MirrorTooLargeError' || (err as Error).name === 'MirrorGoneError') throw err;
      return false;
    }
  };

  // --------------------------------------------- project follows the open chat
  type FollowTarget =
    | { kind: 'local'; folder: string; threadId: string; environmentId: string; title: string }
    | { kind: 'remote'; env: SshEnvironment; info: RemoteThreadInfo; threadId: string; title: string };
  let followSeq = 0;
  let pendingFollow: FollowTarget | null = null;

  const applyFollowTarget = async (target: FollowTarget, keepDevRunning = false): Promise<void> => {
    followingT3 = true;
    try {
      if (target.kind === 'local') {
        await openProject(target.folder);
        t3sync.focusThread(target.threadId);
      } else {
        const localPath = await ensureMirror(target.env, target.info.root);
        // The first sync can take a while – if the dev server was started in between, bring it
        // back up for the new project instead of leaving it stopped.
        const restartDev = keepDevRunning && dev.isRunning();
        await openProject(localPath, { remote: true, noAutoStart: restartDev });
        if (restartDev) void startDevServer().catch((err) => log('dev restart after follow failed:', (err as Error).message));
      }
      store.setProjectFollowHint(null);
      pendingFollow = null;
    } finally {
      followingT3 = false;
    }
  };

  const followT3Thread = async (threadId: string | null, environmentId: string | null = null, initial = false): Promise<void> => {
    const seq = ++followSeq;
    // Only the T3 chat picks the project. With Claude Code, Codex & co. the user chooses it in the
    // project switcher, so a T3 thread in the background (e.g. on a server) never takes over.
    if (core.isTerminalChatTool(store.getConfig().chatTool)) {
      pendingFollow = null;
      store.setProjectFollowHint(null);
      return;
    }
    if (!threadId) {
      if (t3sync.isAvailable()) t3sync.focusThread(null);
      return;
    }
    const localEnv = t3embed.localEnvironmentId();
    const isRemote = Boolean(environmentId && localEnv && environmentId !== localEnv);
    let target: FollowTarget | null = null;
    if (!isRemote) {
      if (!t3sync.isAvailable()) return;
      const loc = t3sync.threadLocation(threadId);
      if (!loc) return;
      if (loc.projectId === t3sync.currentProjectId() && !store.getRemoteProject()) {
        store.setProjectFollowHint(null);
        pendingFollow = null;
        t3sync.focusThread(threadId);
        return;
      }
      if (!loc.folder) return;
      const curPath = store.getConfig().projectPath;
      if (curPath && !store.getRemoteProject() && groupRoot(normWbPath(curPath)) === groupRoot(normWbPath(loc.folder))) {
        store.setProjectFollowHint(null);
        pendingFollow = null;
        t3sync.focusThread(threadId);
        return;
      }
      target = { kind: 'local', folder: loc.folder, threadId, environmentId: environmentId ?? localEnv, title: path.basename(loc.folder) };
    } else {
      const env = await findSshEnvironment(environmentId!);
      if (!env || seq !== followSeq) return;
      let info = remoteThreadCache.get(`${env.environmentId}/${threadId}`) ?? null;
      if (!info) {
        info = await lookupRemoteThread(env, threadId).catch((err) => {
          log('remote thread lookup failed:', (err as Error).message);
          return null;
        });
        if (info) remoteThreadCache.set(`${env.environmentId}/${threadId}`, info);
      }
      if (!info || !info.root || seq !== followSeq) return;
      // A workspace folder that holds other server projects (e.g. /home/dev/projects) is no app to preview:
      // following it would mirror everything onto this device.
      const root = info.root.replace(/\/+$/, '');
      if (remoteEntries.some((e) => e.remoteEnvironmentId === env.environmentId && e.remotePath && e.remotePath.startsWith(`${root}/`))) {
        log(`follow skipped: ${root} is a workspace folder with several projects`);
        return;
      }
      const current = store.getRemoteProject();
      const sameRemoteProject =
        current &&
        current.environmentId === env.environmentId &&
        store.getConfig().projectPath === current.localPath &&
        (current.remotePath === info.root || groupRoot(normWbPath(current.remotePath)) === groupRoot(normWbPath(info.root)));
      if (sameRemoteProject) {
        store.setProjectFollowHint(null);
        pendingFollow = null;
        if (!initial) profileSync?.schedulePush({ activeSession: true });
        return;
      }
      target = { kind: 'remote', env, info, threadId, title: info.projectTitle || path.posix.basename(info.root) };
    }
    // Keep the restored lastProject on startup (never let the embedded T3's initial restored URL
    // clobber the project the user worked on last) and respect „Angepinnt".
    if (store.getConfig().projectFollowMode === 'pinned' || (initial && Boolean(store.getConfig().projectPath))) {
      pendingFollow = target;
      store.setProjectFollowHint({ title: target.title, environmentId: environmentId ?? localEnv, threadId, remote: isRemote });
      return;
    }
    try {
      await applyFollowTarget(target, true);
    } catch (err) {
      // Stay with the chat's project: show why instead of silently keeping the old one.
      log('follow T3 project failed:', (err as Error).message);
      pendingFollow = target;
      store.setProjectFollowHint({ title: target.title, environmentId: environmentId ?? localEnv, threadId, remote: isRemote });
    }
  };

  /** Project roots (local folder / server path) of the chat that is open in the embedded T3 UI. */
  const shownChatRoots = (): string[] | null => {
    const shown = t3embed.shownThread();
    if (!shown) return null;
    const localEnv = t3embed.localEnvironmentId();
    if (!localEnv || shown.environmentId === localEnv) {
      const folder = t3sync.isAvailable() ? t3sync.threadLocation(shown.threadId)?.folder : null;
      return folder ? [folder] : null;
    }
    const info = remoteThreadCache.get(`${shown.environmentId}/${shown.threadId}`);
    return info?.root ? [info.root] : null;
  };

  /** After the Workbench switched projects itself: let the embedded T3 UI follow. */
  const showProjectInT3 = (): void => {
    if (followingT3) return;
    const shown = t3embed.getState().threadId;
    const projectId = t3sync.currentProjectId();
    if (!projectId) return;
    if (shown && t3sync.threadLocation(shown)?.projectId === projectId) return;
    const latest = t3sync.latestThreadId();
    if (latest) t3embed.showThread(latest);
    else t3embed.showHome();
  };

  const startRpc = async (): Promise<void> => {
    await supervisor.start('rpc');
  };

  // ------------------------------------------------------------- actions

  const refreshCatalog = async () => {
    if (t3sync.isAvailable()) {
      try {
        return applyKnownProjects(t3sync.refreshProjects());
      } catch (err) {
        log('t3 project read failed, using local catalog:', (err as Error).message);
      }
    }
    const localEntries = await catalog.listAll(store.getRecentProjects());
    return applyKnownProjects(localEntries);
  };

  // Each openProject call takes a ticket; a later call makes the earlier one stop at its next await,
  // so two fast clicks never leave the store on project A while the dev server runs for project B.
  let openEpoch = 0;
  const openProject = async (
    projectPath: string,
    opts: { ensureInT3?: boolean; t3Title?: string; remote?: boolean; noAutoStart?: boolean } = {},
  ): Promise<void> => {
    if (typeof projectPath !== 'string' || !projectPath.trim()) throw new Error('Projektpfad fehlt');
    const epoch = ++openEpoch;
    const superseded = (): boolean => epoch !== openEpoch;
    let resolved = path.resolve(projectPath);
    // A server project from the list: mirror it first (its local folder may not exist yet).
    const remoteEntry = opts.remote ? null : remoteEntryFor(resolved);
    if (remoteEntry?.remoteEnvironmentId && remoteEntry.remotePath) {
      const env = await findSshEnvironment(remoteEntry.remoteEnvironmentId);
      if (!env) throw new Error(`Server ${remoteEntry.remoteLabel ?? ''} ist nicht per SSH erreichbar`);
      resolved = await ensureMirror(env, remoteEntry.remotePath);
      if (superseded()) return;
      opts = { ...opts, remote: true, ensureInT3: false };
    }
    let isDir = false;
    try {
      isDir = statSync(resolved).isDirectory();
    } catch {
      /* missing */
    }
    if (!isDir) throw new Error(`Ordner existiert nicht: ${resolved}`);
    // A mirror folder opened from the project list / on start: bring its mirror back to life.
    const isRemote = opts.remote === true || (await resumeMirrorFor(resolved));
    if (superseded()) return;
    if (!isRemote) stopMirror();
    if (opts.ensureInT3 && isRemote) opts = { ...opts, ensureInT3: false };
    await dev.stop();
    dev.clearLogs();
    if (projectErrors.getProject() !== resolved) projectErrors.reset(resolved);
    const detection = await adapters.detectProject(resolved);
    if (superseded()) return;
    const matchedRemote = remoteEntryFor(resolved);
    const preferredTitle =
      opts.t3Title?.trim() ||
      matchedRemote?.title ||
      (store.getRemoteProject()?.localPath === resolved ? path.posix.basename(store.getRemoteProject()!.remotePath) : undefined);
    store.openProject(resolved, { ...detection, ...(preferredTitle ? { title: preferredTitle } : {}) });
    liveAlias = false;
    syncLiveAlias();
    void previewOrigin.usesGoogleSignIn(resolved).then((google) => {
      if (!google || store.getSnapshot().config.projectPath !== resolved || !previewOrigin.previewOriginStatus().active) return;
      liveAlias = true;
      syncLiveAlias();
      log('Google-Anmeldung erkannt – Live-Vorschau läuft unter der registrierten https-Adresse');
      preview.reloadAll();
    });
    // An explicit `.workbench.json` beats a framework remembered from an earlier detection.
    if (detection.reason === '.workbench.json' && store.getConfig().framework !== detection.framework) {
      store.updateConfig({ framework: detection.framework });
    }
    if (opts.ensureInT3) {
      await t3sync.ensureProject(resolved, opts.t3Title).catch((err) => log('t3 project add failed:', (err as Error).message));
      if (superseded()) return;
    }
    t3sync.projectChanged();
    activity.reset();
    editShow.reset();
    aiThumbs.clear();
    if (!isRemote) showProjectInT3();
    void refreshCatalog().catch(() => undefined);
    scheduleVersionPrewarm();
    nativeDock?.refresh();
    log(`project opened: ${resolved} (${detection.framework}, targets=${detection.targets?.length ?? 0} – ${detection.reason})`);
    // Ready to look at right away: start the dev server without waiting for a chat message.
    const cfg = store.getConfig();
    if (!opts.noAutoStart && cfg.autoStartDevServer !== false && (cfg.devCommand || detection.devCommand)) {
      void startDevServer().catch((err) => log('dev autostart failed:', (err as Error).message));
    }
    if (isRemote && !startupRestoreInProgress && !profileSync?.isApplyingRemote()) {
      profileSync?.schedulePush({ activeSession: true, urgent: true });
    }
  };

  const startDevServer = async (): Promise<DevServerState> => {
    const c = store.getConfig();
    if (!c.projectPath) throw new Error('Kein Projekt geöffnet');
    const target = store.getActiveTarget();
    return dev.start({
      projectPath: c.projectPath,
      ...(target?.cwd ? { cwd: target.cwd } : {}),
      framework: c.framework,
      ...(c.devCommand ? { command: c.devCommand } : {}),
      ...(c.desktopUrl ? { desktopUrl: c.desktopUrl } : {}),
      ...(c.mobileUrl ? { mobileUrl: c.mobileUrl } : {}),
    });
  };

  let syncAdbWatch: () => void = () => undefined;
  const refreshAdb = async () => {
    try {
      const devices = await adb.listDevices();
      store.setAdbDevices(devices);
      return devices;
    } catch (err) {
      store.setAdbDevices([]);
      throw err;
    }
  };

  const adbCommand = async (action: AdbCommandAction): Promise<{ ok: boolean; detail?: string }> => {
    const serial = store.getSnapshot().activeAdbSerial;
    if (!serial) return { ok: false, detail: 'Kein ADB-Gerät ausgewählt' };
    const keys: Partial<Record<AdbCommandAction, string>> = {
      back: 'KEYCODE_BACK',
      home: 'KEYCODE_HOME',
      recents: 'KEYCODE_APP_SWITCH',
      power: 'KEYCODE_POWER',
    };
    const key = keys[action];
    if (key) {
      await adb.sendKeyEvent(serial, key);
      return { ok: true, detail: key };
    }
    const config = store.getConfig();
    switch (action) {
      case 'rotate':
      case 'portrait':
      case 'landscape': {
        const next = action === 'rotate' ? (config.mobileOrientation === 'portrait' ? 'landscape' : 'portrait') : action;
        await adb.setOrientation(serial, next);
        store.updateConfig({ mobileOrientation: next });
        return { ok: true, detail: `Ausrichtung: ${next}` };
      }
      case 'dark_mode':
      case 'light_mode':
      case 'toggle_dark_mode': {
        const dark = action === 'toggle_dark_mode' ? !config.darkModePreview : action === 'dark_mode';
        await adb.setDarkMode(serial, dark);
        store.updateConfig({ darkModePreview: dark });
        return { ok: true, detail: dark ? 'Dark Mode' : 'Light Mode' };
      }
      default:
        return { ok: false, detail: `Unbekannte ADB-Aktion: ${String(action)}` };
    }
  };

  /** „Alle an die KI senden": markings + crops + screenshots into the chat that is open in the T3 panel. */
  // Sent markings → "Erledigt" once the chat's AI run is over (see annotationRunTracker.ts).
  const T3_RUNNING = new Set(['preparing', 'queued', 'starting', 'running']);
  const threadStatus = (threadId: string | null): string | null =>
    threadId ? (t3sync.getState().threads.find((t) => t.threadId === threadId)?.status ?? null) : null;
  const runTracker = new AnnotationRunTracker({
    isBusy: async (threadId) => {
      const ui = await t3embed.isChatBusy(threadId ?? undefined);
      if (ui !== null) return ui;
      const st = threadStatus(threadId);
      return st && st !== 'unknown' ? T3_RUNNING.has(st) : null;
    },
    lastRunStatus: (threadId) => threadStatus(threadId),
    getStatus: (id) => store.getSnapshot().annotations.find((a) => a.id === id)?.status ?? null,
    setStatus: (id, status, note) => {
      if (store.updateAnnotation(id, { status, ...(note ? { resolutionNote: note } : {}) })) profileSync?.schedulePush();
    },
    log,
  });

  // Terminal chat tools (Claude Code, Codex, … as CLI in the chat panel).
  const { ChatTerminals, uploadRemoteFile } = await import('./chatTerminal.js');
  const chatTerms = new ChatTerminals({
    emit: (ev) => send(IPC_CHANNELS.CHAT_TERM_EVENT, ev),
    log,
    findSshEnvironment,
  });
  const chatProject = () => ({ localPath: store.getConfig().projectPath, remote: store.getRemoteProject() });

  /** Terminal tools get the images as files they can open (on the server for server projects). */
  const handoffImageFiles = async (images: HandoffImage[]): Promise<string[] | null> => {
    if (!images.length) return [];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const remote = store.getRemoteProject();
    if (remote) {
      const env = await findSshEnvironment(remote.environmentId);
      if (!env) return null;
      const dir = `/tmp/visual-workbench/${stamp}`;
      const out: string[] = [];
      for (const img of images) {
        const target = `${dir}/${img.name}`;
        await uploadRemoteFile(env, target, Buffer.from(img.base64, 'base64'));
        out.push(target);
      }
      return out;
    }
    const dir = path.join(app.getPath('temp'), 'visual-workbench', stamp);
    await fs.mkdir(dir, { recursive: true });
    const out: string[] = [];
    for (const img of images) {
      const target = path.join(dir, img.name);
      await fs.writeFile(target, Buffer.from(img.base64, 'base64'));
      out.push(target);
    }
    return out;
  };

  const sendAnnotationsToOpenChat = async (input: { annotationIds?: string[]; extraText?: string; submit?: boolean }): Promise<{ ok: boolean; sent: number; detail: string }> => {
    try {
      const all = store.getAnnotations('all');
      const ids = Array.isArray(input.annotationIds) && input.annotationIds.length ? new Set(input.annotationIds) : null;
      const picked: UIAnnotation[] = all.filter((a) => (ids ? ids.has(a.id) : a.selectedForPrompt && a.status !== 'resolved' && a.author !== 'ai'));
      const extraText = typeof input.extraText === 'string' ? input.extraText : '';
      if (!picked.length && !extraText.trim()) return { ok: false, sent: 0, detail: 'Keine Markierungen ausgewählt.' };
      const chatTool = store.getConfig().chatTool;
      const termTool = core.isTerminalChatTool(chatTool) ? chatTool! : null;
      const term = termTool ? chatTerms.active(termTool, chatProject()) : null;
      if (!chatTool) return { ok: false, sent: 0, detail: tr('Bitte zuerst links ein Chat-Werkzeug wählen.') };
      if (termTool && !term?.alive) {
        return { ok: false, sent: 0, detail: tr('{0} läuft links gerade nicht – bitte zuerst starten.', core.chatToolById(termTool)?.name ?? termTool) };
      }
      if (!termTool && !t3embed.shownThread()) {
        return { ok: false, sent: 0, detail: 'Links ist kein Chat geöffnet – bitte zuerst den Chat auswählen, an den gesendet werden soll.' };
      }
      log(`sendAnnotationsToOpenChat: picked=${picked.map((a) => a.id).join(',') || 'none'} extra=${extraText.trim().length}`);
      const images: HandoffImage[] = [];
      const imageIndex = new Map<string, number>();
      const stamp = Date.now().toString(36);
      for (const a of picked) {
        const img = handoff.dataUrlImage(a.thumbnailDataUrl);
        if (!img || images.length >= 8) continue;
        images.push({ name: `wb-${a.id}-${stamp}.${img.ext}`, mime: img.mime, base64: img.base64, caption: tr('Ausschnitt {0}', a.id) });
        imageIndex.set(a.id, images.length);
      }
      // One full screenshot per surface (markers drawn in) for the overall context, in parallel and bounded.
      const surfaces = [...new Set(picked.map((a) => a.surface))].slice(0, Math.max(0, 10 - images.length));
      const surfaceCaps = await Promise.all(
        surfaces.map(async (surface) => {
          try {
            const cap = await Promise.race([
              preview.capture(surface, true, 1280),
              new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Screenshot-Zeitüberschreitung')), 6_000)),
            ]);
            return { surface, cap };
          } catch (err) {
            log(`capture ${surface} for chat failed:`, (err as Error).message);
            return null;
          }
        }),
      );
      for (const item of surfaceCaps) {
        if (!item || images.length >= 10) continue;
        images.push({
          name: `wb-${item.surface}-gesamt-${stamp}.png`,
          mime: 'image/png',
          base64: item.cap.pngBase64,
          caption: item.surface === 'desktop' ? tr('Desktop gesamt mit allen Markierungen') : tr('Handy gesamt mit allen Markierungen'),
        });
      }
      const snap = store.getSnapshot();
      const config = snap.config;
      const profile = core.BUILTIN_MOBILE_PRESETS.find((p) => p.id === config.activeMobileProfileId);
      const remote = store.getRemoteProject();
      const text = handoff.buildHandoffText({
        ctx: {
          projectPath: config.projectPath,
          framework: config.framework,
          devStatus: snap.devServer.status,
          devCommand: snap.devServer.command,
          desktopUrl: snap.desktopCurrentUrl || snap.devServer.desktopUrl,
          mobileUrl: snap.mobileCurrentUrl || snap.devServer.mobileUrl,
          mobileDevice: `${profile?.name ?? config.activeMobileProfileId} ${config.mobileOrientation}`,
          remote,
          // Remote agents cannot reach the MCP server on this PC.
          mcpPort: !remote && rpc.isListening() ? rpc.getPort() : null,
        },
        annotations: picked,
        images,
        imageIndex,
        extraText,
        ...(termTool ? { imagePaths: (await handoffImageFiles(images).catch((err) => { log('handoff images for terminal failed:', err); return null; })) ?? [] } : {}),
      });
      if (termTool && term) {
        const pasted = await chatTerms.paste(term.id, text, input.submit !== false);
        log(`sendAnnotationsToOpenChat (terminal ${termTool}): ok=${pasted} images=${images.length}`);
        if (pasted) {
          for (const a of picked) if (a.status === 'open') store.updateAnnotation(a.id, { status: 'queued' });
          profileSync?.schedulePush({ urgent: true });
        }
        return pasted ? { ok: true, sent: picked.length, detail: tr('An {0} gesendet.', core.chatToolById(termTool)?.name ?? termTool) } : { ok: false, sent: 0, detail: tr('Das Terminal ist beendet.') };
      }
      const res = await t3embed.sendToComposer({ text, images: images.map(({ name, mime, base64 }) => ({ name, mime, base64 })), submit: input.submit !== false });
      log(`sendAnnotationsToOpenChat result: ok=${res.ok} submitted=${res.submitted} images=${images.length} detail=${res.detail}`);
      if (res.ok && res.submitted) {
        for (const a of picked) if (a.status === 'open') store.updateAnnotation(a.id, { status: 'queued' });
        profileSync?.schedulePush({ urgent: true });
        // When the AI has worked through them they move to "Erledigt" by themselves.
        runTracker.track(picked.map((a) => a.id), t3embed.shownThread()?.threadId ?? null);
      }
      return { ok: res.ok, sent: res.ok ? picked.length : 0, detail: res.detail };
    } catch (err) {
      log('sendAnnotationsToOpenChat crashed:', err);
      return { ok: false, sent: 0, detail: (err as Error).message || 'Fehler beim Senden.' };
    }
  };

  // ----------------------------------------------------------------- IPC

  /** Registers an IPC handler that only answers the workbench window. */
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isWorkbenchHost(event.sender)) throw new Error('Unauthorized IPC sender');
      return fn(...(args as A));
    });
  };

  /** Like handle(), but the handler also gets the sending WebContents. */
  const handleWithSender = <A extends unknown[], R>(channel: string, fn: (sender: Electron.WebContents, ...args: A) => R | Promise<R>): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isWorkbenchHost(event.sender)) throw new Error('Unauthorized IPC sender');
      return fn(event.sender, ...(args as A));
    });
  };

  nativeDock = new NativeDockService({
    electron: e,
    handle,
    handleWithSender,
    channels: { get: IPC_CHANNELS.NATIVE_DOCK_GET, event: IPC_CHANNELS.NATIVE_DOCK_EVENT, bounds: IPC_CHANNELS.NATIVE_DOCK_BOUNDS, action: IPC_CHANNELS.NATIVE_DOCK_ACTION },
    getConfig: () => store.getConfig(),
    getDevState: () => dev.getState(),
    getDevPid: () => dev.getPid(),
    getActiveTarget: () => store.getActiveTarget(),
    isRemote: () => Boolean(store.getRemoteProject()),
    scaleFile: nativeScaleFile,
    dockFile: nativeDockFile,
    defaultHost: () => mainWindow,
    send,
    log,
  });

  handle(IPC_CHANNELS.STATE_GET, () => store.getSnapshot());
  handle(IPC_CHANNELS.CONFIG_UPDATE, async (patch: WorkbenchConfigPatch) => {
    if (!patch || typeof patch !== 'object') throw new Error('Ungültiges Config-Patch');
    const before = store.getConfig();
    store.updateConfig(patch);
    const after = store.getConfig();
    if (after.desktopPreviewMode !== before.desktopPreviewMode || after.framework !== before.framework) nativeDock?.refresh();
    if (patch.desktopUrl !== undefined && after.desktopUrl !== before.desktopUrl) {
      store.setCurrentUrl('desktop', after.desktopUrl ?? '');
    }
    if (patch.mobileUrl !== undefined && after.mobileUrl !== before.mobileUrl) {
      store.setCurrentUrl('mobile', after.mobileUrl ?? '');
    }
    if (
      after.darkModePreview !== before.darkModePreview ||
      after.activeMobileProfileId !== before.activeMobileProfileId ||
      after.mobileOrientation !== before.mobileOrientation
    ) {
      void preview.syncEmulation();
    }
    if (after.mobileBridgeMode !== before.mobileBridgeMode) syncAdbWatch();
    // Switched to Claude Code, Codex & co.: a pending "follow the T3 chat" hint no longer applies.
    if (after.chatTool !== before.chatTool && core.isTerminalChatTool(after.chatTool)) {
      pendingFollow = null;
      store.setProjectFollowHint(null);
    }
    if (store.getRemoteProject() && !profileSync?.isApplyingRemote()) profileSync?.schedulePush({ urgent: true });
    if (
      after.t3Code.mcpPort !== before.t3Code.mcpPort &&
      Number.isInteger(after.t3Code.mcpPort) &&
      after.t3Code.mcpPort >= 1 &&
      after.t3Code.mcpPort <= 65535
    ) {
      const nextPort = after.t3Code.mcpPort;
      await rpc.stop();
      const nextRpc = new WorkbenchRpcServer(rpcApi, { port: nextPort, onRequest: markMcpActivity, log, tokens: () => rpcTokens.all() });
      try {
        await nextRpc.start();
        rpc = nextRpc;
        mcpConnector.setRpcPort(nextPort);
      } catch (err) {
        log('RPC port switch failed:', (err as Error).message);
        await rpc.start().catch(() => undefined);
        // Keep the setting in line with the port that is really listening.
        store.updateConfig({ t3Code: { ...after.t3Code, mcpPort: before.t3Code.mcpPort } });
      }
    }
    return store.getSnapshot();
  });
  handle(IPC_CHANNELS.PROJECT_PICK_FOLDER, async () => {
    const options: Electron.OpenDialogOptions = { title: 'Projektordner öffnen', properties: ['openDirectory'] };
    const res = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
  });
  handle(IPC_CHANNELS.PROJECT_OPEN, async (projectPath: string) => {
    try {
      await openProject(projectPath, { ensureInT3: true });
    } catch (err) {
      // A workspace root (many repos) on a server is not one project: let the user pick the project
      // inside it instead of showing an error. The open project stays as it was.
      const e = err as Error & { environmentId?: string; remotePath?: string };
      if (e.name !== 'MirrorTooLargeError' || !e.environmentId || !e.remotePath) throw err;
      send(IPC_CHANNELS.SERVERS_PICK_FOLDER, { serverId: e.environmentId, path: e.remotePath, note: e.message });
    }
    return store.getSnapshot();
  });
  handle(IPC_CHANNELS.PROJECT_CREATE, async (input: { name: string; parentDir?: string; template?: 'web-html' | 'vite-react' | 'empty' }) => {
    const createdPath = await catalog.createProject(input);
    await openProject(createdPath, { ensureInT3: true, t3Title: input.name });
    return store.getSnapshot();
  });
  handle(IPC_CHANNELS.PROJECT_REFRESH_CATALOG, () => refreshCatalog());
  handle(IPC_CHANNELS.TARGET_SELECT, async (targetId: string) => {
    const wasRunning = dev.isRunning();
    if (wasRunning) await dev.stop();
    const target = store.selectTarget(targetId);
    if (!target) throw new Error(`Unbekanntes App-Target: ${targetId}`);
    if (wasRunning) await startDevServer();
    return store.getSnapshot();
  });

  handle(IPC_CHANNELS.DEV_START, () => startDevServer());
  handle(IPC_CHANNELS.DEV_STOP, () => dev.stop());
  handle(IPC_CHANNELS.DEV_RESTART, async () => {
    reloadWhenRunning = true;
    await dev.stop();
    return startDevServer();
  });
  handle(IPC_CHANNELS.DEV_LOGS_GET, () => dev.getLogs());

  handle(IPC_CHANNELS.PREVIEW_CAPTURE, (surface: SurfaceType, includeAnnotations?: boolean) => preview.capture(surface, Boolean(includeAnnotations)));
  handle(IPC_CHANNELS.PREVIEW_INSPECT, (surface: SurfaceType) => preview.inspect(surface));
  handle(IPC_CHANNELS.PREVIEW_INTERACT, (payload: InteractPayload) => preview.interact(payload));
  handle(IPC_CHANNELS.PREVIEW_NAVIGATE, (surface: SurfaceType, url: string) => preview.navigate(surface, url));

  handle(IPC_CHANNELS.ANNOTATION_ADD, (input: AddAnnotationInput) => {
    const added = store.addAnnotation(input);
    profileSync?.schedulePush({ urgent: true });
    return added;
  });
  handle(IPC_CHANNELS.ANNOTATION_UPDATE, (id: string, patch: AnnotationPatch) => {
    const updated = store.updateAnnotation(id, patch ?? {});
    if (updated) profileSync?.schedulePush({ urgent: true });
    return updated;
  });
  handle(IPC_CHANNELS.ANNOTATION_DELETE, (id: string) => {
    const ok = store.deleteAnnotation(id);
    if (ok) profileSync?.schedulePush({ urgent: true });
    return ok;
  });
  handle(IPC_CHANNELS.ANNOTATION_CLEAR_RESOLVED, () => {
    const n = store.clearResolvedAnnotations();
    if (n > 0) profileSync?.schedulePush({ urgent: true });
    return n;
  });

  handle(IPC_CHANNELS.ADB_REFRESH, () => refreshAdb());
  handle(IPC_CHANNELS.ADB_SELECT, (serial: string | null) => {
    store.setActiveAdbSerial(typeof serial === 'string' && serial ? serial : null);
    return store.getSnapshot();
  });
  handle(IPC_CHANNELS.ADB_COMMAND, (action: AdbCommandAction) => adbCommand(action));

  /* ---- "Aufs Handy laden": everything runs on this PC; the phone only receives. ---- */
  type DeployResult = {
    ok: boolean;
    detail: string;
    serial?: string;
    address?: string;
    model?: string;
    pending?: boolean;
    apkPath?: string;
    apks?: string[];
    url?: string;
  };
  const lastAdbFile = path.join(app.getPath('userData'), 'adb-last-device.json');
  interface SavedAdbDevice {
    address: string;
    serial?: string;
    model?: string;
    updatedAt: string;
  }
  const readLastAdb = (): SavedAdbDevice | null => {
    try {
      const raw = JSON.parse(readFileSync(lastAdbFile, 'utf8')) as Partial<SavedAdbDevice>;
      return typeof raw.address === 'string' && adbDeploy.isAdbAddress(raw.address)
        ? { address: raw.address, serial: raw.serial, model: raw.model, updatedAt: raw.updatedAt ?? '' }
        : null;
    } catch {
      return null;
    }
  };
  const saveLastAdb = (address: string, serial?: string, model?: string): void => {
    if (!adbDeploy.isAdbAddress(address)) return;
    try {
      writeFileSync(
        lastAdbFile,
        JSON.stringify({ address, serial, model, updatedAt: new Date().toISOString() }, null, 2),
      );
    } catch {
      /* non-fatal */
    }
  };
  const connector = new adbConnect.PhoneConnector({
    adb,
    refresh: () => refreshAdb(),
    saved: readLastAdb,
    save: (p) => saveLastAdb(p.address, p.serial, p.model),
    select: (serial) => store.setActiveAdbSerial(serial),
  });
  // ---- Live phone watch: USB plug/unplug and WLAN drops show up at once; a lost WLAN phone is
  // reconnected automatically (saved address, then mDNS when Android changed the port).
  let stopAdbTrack: (() => void) | null = null;
  let adbReconnecting = false;
  let lastAdbReconnectAt = 0;
  let adbReconnectTimer: NodeJS.Timeout | null = null;
  const autoReconnectAdb = async (): Promise<void> => {
    const saved = readLastAdb();
    if (!saved || adbReconnecting || store.getConfig().mobileBridgeMode !== 'adb') return;
    const devices = store.getSnapshot().adbDevices;
    if (devices.some((d) => d.state === 'device')) return;
    if (Date.now() - lastAdbReconnectAt < 15_000) return;
    adbReconnecting = true;
    lastAdbReconnectAt = Date.now();
    try {
      const res = await connector.reconnect(0);
      if (res.ok) log(`adb: Handy automatisch wieder verbunden (${res.address})`);
    } catch {
      /* phone off / out of WLAN: try again later */
    } finally {
      adbReconnecting = false;
    }
  };
  const onAdbDevicesChanged = (): void => {
    void refreshAdb()
      .catch(() => [])
      .then(() => autoReconnectAdb());
  };
  syncAdbWatch = (): void => {
    const want = store.getConfig().mobileBridgeMode === 'adb';
    if (want && !stopAdbTrack) {
      stopAdbTrack = adb.trackDevices(onAdbDevicesChanged, log);
      // Phone came back into WLAN range without any adb event: retry every 30 s while none is connected.
      adbReconnectTimer = setInterval(() => void autoReconnectAdb(), 30_000);
      adbReconnectTimer.unref?.();
      void autoReconnectAdb().then(() => refreshAdb()).catch((err) => log('adb refresh failed:', (err as Error).message));
    } else if (!want && stopAdbTrack) {
      stopAdbTrack();
      stopAdbTrack = null;
      if (adbReconnectTimer) clearInterval(adbReconnectTimer);
      adbReconnectTimer = null;
    }
  };
  supervisor.register({ name: 'adb-track', stop: () => stopAdbTrack?.() });

  const NO_PHONE =
    'Kein Handy verbunden. USB: Entwickleroptionen → USB-Debugging an, Kabel einstecken und am Handy „Zulassen“ tippen. ' +
    'Oder per WLAN verbinden (Entwickleroptionen → Drahtloses Debugging).';
  /** Why no phone can be used: one still waits for the "Allow" tap, or none is there. */
  const noPhone = (): string => {
    const waiting = store.getSnapshot().adbDevices.find((d) => d.state === 'unauthorized');
    return waiting ? adbConnect.confirmHint(waiting) : NO_PHONE;
  };
  /** Selected phone, else the first ready one (selected automatically). */
  const deploySerial = async (): Promise<{ serial: string; label: string } | null> => {
    const devices = await refreshAdb().catch(() => []);
    const ready = devices.filter((d) => d.state === 'device');
    const active = store.getSnapshot().activeAdbSerial;
    const pick = ready.find((d) => d.serial === active) ?? ready[0];
    if (!pick) return null;
    if (pick.serial !== active) store.setActiveAdbSerial(pick.serial);
    return { serial: pick.serial, label: pick.model || pick.serial };
  };
  const deployError = (err: unknown): DeployResult => ({ ok: false, detail: (err as Error).message || String(err) });

  handle(IPC_CHANNELS.ADB_OPEN_ON_DEVICE, async (input?: { url?: string }): Promise<DeployResult> => {
    try {
      const snap = store.getSnapshot();
      const url = (typeof input?.url === 'string' && input.url) || snap.devServer.mobileUrl || snap.devServer.desktopUrl || '';
      if (!url) return { ok: false, detail: 'Keine Vorschau-URL – zuerst den Dev-Server starten.' };
      const device = await deploySerial();
      if (!device) return { ok: false, detail: noPhone() };
      const port = adbDeploy.localPortOf(url);
      if (port) await adb.reverse(device.serial, port);
      const target = port ? adbDeploy.deviceUrlFor(url) : url;
      await adb.openUrl(device.serial, target);
      log(`adb: opened ${target} on ${device.serial}${port ? ` (reverse tcp:${port})` : ''}`);
      return {
        ok: true,
        serial: device.serial,
        url: target,
        detail: port
          ? `Auf ${device.label} geöffnet: ${target} – Port ${port} läuft über das Kabel/WLAN-Debugging vom PC, Live-Reload ist aktiv.`
          : `Auf ${device.label} geöffnet: ${target}`,
      };
    } catch (err) {
      return deployError(err);
    }
  });

  handle(IPC_CHANNELS.ADB_INSTALL_APK, async (input?: { apkPath?: string }): Promise<DeployResult> => {
    try {
      const projectPath = store.getConfig().projectPath;
      let apkPath = typeof input?.apkPath === 'string' && input.apkPath ? input.apkPath : '';
      let apks: string[] = [];
      if (apkPath) {
        if (!apkPath.toLowerCase().endsWith('.apk') || !existsSync(apkPath)) return { ok: false, detail: `APK nicht gefunden: ${apkPath}` };
      } else {
        apks = projectPath ? adbDeploy.findApks(projectPath).map((a) => a.path) : [];
        apkPath = apks[0] ?? '';
        if (!apkPath) {
          return {
            ok: false,
            apks,
            detail:
              'Im Projekt liegt noch keine gebaute APK. Erst eine Android-Version bauen (z. B. Flutter: „flutter build apk --debug“ auf diesem PC) – dann hier installieren.',
          };
        }
      }
      const device = await deploySerial();
      if (!device) return { ok: false, apks, apkPath, detail: noPhone() };
      log(`adb: installing ${apkPath} on ${device.serial}`);
      await adb.install(device.serial, apkPath).catch((err: Error) => {
        throw new Error(adbDeploy.installRefusal(err.message) ?? err.message);
      });
      const pkg = await adb.apkPackageName(apkPath);
      let started = false;
      if (pkg) {
        try {
          await adb.launchPackage(device.serial, pkg);
          started = true;
        } catch (err) {
          log('adb: launch failed:', (err as Error).message);
        }
      }
      return {
        ok: true,
        serial: device.serial,
        apkPath,
        apks,
        detail: `${path.basename(apkPath)} auf ${device.label} installiert${started ? ` und gestartet (${pkg})` : pkg ? ` (${pkg})` : ''}.`,
      };
    } catch (err) {
      return deployError(err);
    }
  });

  /* ---- "Auf mein Handy laden": build (server/PC) → APK → wait for phone → install + start ---- */
  /** Runs a command, line by line, until exit 0; the abort signal kills it. */
  const streamCommand = (cmd: string, args: string[], opts: { cwd?: string; shell?: boolean; env?: NodeJS.ProcessEnv }, onLine: (l: string) => void, signal: AbortSignal, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      // Own process group on macOS/Linux, so that stopping also reaches what the shell started.
      const child = spawn(cmd, args, { cwd: opts.cwd, shell: opts.shell ?? false, ...(opts.env ? { env: opts.env } : {}), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '';
      let timedOut = false;
      const feed = (d: string) => {
        buf += d;
        const lines = buf.split(/\r?\n|\r/);
        buf = lines.pop() ?? '';
        lines.forEach(onLine);
      };
      child.stdout.setEncoding('utf8').on('data', feed);
      child.stderr.setEncoding('utf8').on('data', feed);
      const kill = () => {
        if (child.pid) void adapters.killProcessTree(child.pid);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', kill);
      };
      signal.addEventListener('abort', kill);
      child.once('error', (e) => {
        done();
        reject(e);
      });
      // "exit", not "close": Gradle's background process keeps the pipes open.
      child.once('exit', (code) => {
        done();
        if (buf) onLine(buf);
        if (code === 0) resolve();
        else reject(new Error(signal.aborted ? 'abgebrochen' : timedOut ? 'Zeitlimit überschritten' : `Code ${code ?? '?'}`));
      });
    });
  const BUILD_TIMEOUT = 30 * 60_000;
  const needsOf = (scan: { kind: string | null; dir: string | null }) => {
    const kind = scan.kind === 'tauri' || scan.kind === 'flutter' || scan.kind === 'gradle' ? scan.kind : null;
    return buildToolsMod.readNeeds(kind, kind ? scan.dir : null);
  };
  const installTools = async (needs?: ReturnType<typeof needsOf>) => {
    const s = await buildTools.install(needs);
    useOwnSdk();
    adb.refreshBinary();
    return s;
  };
  const mirrorDir = (): string | null => {
    const local = mirror && mirrorEnv ? mirrorPathFor(mirrorBase, mirrorEnv, mirror.remoteRoot) : null;
    return local && existsSync(local) ? local : null;
  };
  /** Tauri: a mirrored project is built in a copy, a local one in place. */
  const tauriBuildDir = (dir: string): string => {
    const m = mirrorDir();
    return m && (dir === m || dir.startsWith(m + path.sep)) ? tauriMod.copyDirFor(buildTools.dir, dir) : dir;
  };
  const scanLocalApp = (root: string) => {
    const scan = phoneMod.scanLocal(root, (r) => adbDeploy.findApks(r, 8, 50));
    // Tauri's output lies deeper than the search goes, and maybe in the copy.
    if (scan.kind === 'tauri' && scan.dir) {
      for (const a of adbDeploy.findApks(path.join(tauriBuildDir(scan.dir), tauriMod.TAURI_APK_DIR), 3, 20)) {
        if (!scan.apks.some((x) => x.path === a.path)) scan.apks.push({ path: a.path, size: a.size, mtime: Math.round(a.mtimeMs) });
      }
    }
    return scan;
  };
  const phone = new phoneMod.PhoneInstaller({
    remote: () => {
      const env = mirrorEnv;
      const root = mirror?.remoteRoot;
      if (!env || !root) return null;
      return {
        key: `${env.environmentId}:${root}`,
        scan: async () => phoneMod.parseScan(await runRemotePython(env, phoneMod.SCAN_PY, [root], 60_000)),
        build: (dir, cmd, onLine, signal) =>
          streamCommand(sshExecutable(), [...sshBaseArgs(env), `cd ${shQuote(dir)} && nice -n 19 bash -lc ${shQuote(cmd)}`], {}, onLine, signal, BUILD_TIMEOUT),
        fetch: (apk, onBytes) => fetchRemoteFile(env, shQuote(apk.path), apk.size, 15 * 60_000, onBytes),
      };
    },
    localMirror: mirrorDir,
    localProject: () => store.getConfig().projectPath ?? null,
    scanLocal: scanLocalApp,
    prepareLocal: async (scan, detail, onLine, signal) => {
      const src = scan.dir!;
      if (scan.kind !== 'tauri') return src;
      const dir = tauriBuildDir(src);
      await tauriMod.prepareTauri(src, dir, detail, (cmd, env) => streamCommand(cmd, [], { cwd: dir, shell: true, env: tauriMod.withBin(dir, { ...buildTools.buildEnv(needsOf(scan)), ...env }) }, onLine, signal, BUILD_TIMEOUT), signal);
      return dir;
    },
    buildLocal: (dir, cmd, onLine, signal, scan) =>
      streamCommand(cmd, [], { cwd: dir, shell: true, env: scan.kind === 'tauri' ? tauriMod.withBin(dir, { ...buildTools.buildEnv(needsOf(scan)), CI: 'true', ...tauriMod.readAndroidOptions(dir).env }) : buildTools.buildEnv(needsOf(scan)) }, onLine, signal, scan.kind === 'tauri' ? 90 * 60_000 : BUILD_TIMEOUT),
    tools: {
      missing: (scan) => buildTools.missingFor(needsOf(scan)),
      install: async (scan, detail, signal) => {
        const show = setInterval(() => {
          const s = buildTools.getStatus();
          if (s.detail) detail(s.detail);
        }, 400);
        const stop = () => buildTools.cancel();
        signal.addEventListener('abort', stop);
        try {
          const s = await installTools(needsOf(scan));
          if (s.error) throw new Error(s.error);
        } finally {
          clearInterval(show);
          signal.removeEventListener('abort', stop);
        }
      },
    },
    cacheDir: path.join(app.getPath('userData'), 'phone-apks'),
    pickDevice: () => deploySerial(),
    reconnect: async () => {
      if (readLastAdb()) await connector.reconnect(0);
    },
    phoneHint: () => {
      const waiting = store.getSnapshot().adbDevices.find((d) => d.state === 'unauthorized');
      return waiting ? adbConnect.confirmHint(waiting) : null;
    },
    install: async (serial, apkPath) => {
      await adb.install(serial, apkPath);
    },
    packageName: (apkPath) => adb.apkPackageName(apkPath),
    launch: (serial, pkg) => adb.launchPackage(serial, pkg),
    log: (msg) => log(msg),
    onStatus: (s) => send(IPC_CHANNELS.PHONE_INSTALL_EVENT, s),
    platform: process.platform === 'win32' ? 'win32' : 'posix',
  });
  supervisor.register({ name: 'phone-install', stop: () => void phone.cancel() });
  const phoneInstall = async (input?: { build?: boolean; waitMs?: number; cancel?: boolean; status?: boolean; installTools?: boolean }) => {
    if (input?.cancel) {
      phone.cancel();
      return phone.getStatus();
    }
    if (input?.status) return phone.getStatus();
    const waitMs = Number(input?.waitMs);
    return phone.start({
      build: input?.build !== false,
      installTools: input?.installTools === true,
      ...(Number.isFinite(waitMs) && waitMs >= 0 ? { waitMs: Math.min(waitMs, 60 * 60_000) } : {}),
    });
  };
  handle(IPC_CHANNELS.PHONE_INSTALL, (input?: { build?: boolean; waitMs?: number; cancel?: boolean; status?: boolean; installTools?: boolean }) => phoneInstall(input));
  /** For the open project: its needs; without an app: the basics. */
  const currentNeeds = () => {
    const root = mirrorDir() ?? store.getConfig().projectPath ?? null;
    const scan = root && existsSync(root) ? phoneMod.scanLocal(root, () => []) : null;
    return needsOf(scan ?? { kind: null, dir: null });
  };
  handle(IPC_CHANNELS.BUILD_TOOLS, (action?: 'status' | 'install' | 'cancel') => {
    if (action === 'cancel') {
      buildTools.cancel();
      return buildTools.getStatus();
    }
    if (buildTools.getStatus().running) return buildTools.getStatus();
    if (action === 'install') {
      void installTools(currentNeeds());
      return buildTools.getStatus();
    }
    return buildTools.check(currentNeeds());
  });
  supervisor.register({ name: 'build-tools', stop: () => buildTools.cancel() });

  // ------------------------------------------- live ADB screen stream (scrcpy)
  let adbStream: InstanceType<typeof adbStreamMod.AdbScreenStream> | null = null;
  const stopAdbStream = async (): Promise<void> => {
    const s = adbStream;
    adbStream = null;
    await s?.stop();
  };
  handle(IPC_CHANNELS.ADB_STREAM_START, async (serial: string): Promise<{ ok: boolean; error?: string }> => {
    await stopAdbStream();
    const jar = adbStreamMod.findScrcpyServer(appRoot);
    if (!jar) return { ok: false, error: 'scrcpy-server fehlt im App-Paket' };
    const send = (event: unknown): void => {
      // Video packets only go to the window that shows the phone.
      const wc = (detachedWindows.get('mobile') ?? mainWindow)?.webContents;
      if (wc && !wc.isDestroyed()) wc.send(IPC_CHANNELS.ADB_STREAM_EVENT, event);
    };
    const stream: InstanceType<typeof adbStreamMod.AdbScreenStream> = new adbStreamMod.AdbScreenStream(adb.binaryPath, String(serial), jar, {
      onSize: (size) => send({ type: 'size', serial, ...size }),
      onPacket: (p) => send({ type: 'packet', serial, data: p.data, key: p.key, pts: p.pts }),
      onEnd: (error) => {
        if (adbStream === stream) adbStream = null;
        if (error) log('adb stream ended:', error);
        send({ type: 'end', serial, error });
      },
    });
    adbStream = stream;
    try {
      await stream.start();
      return { ok: true };
    } catch (err) {
      if (adbStream === stream) await stopAdbStream();
      return { ok: false, error: (err as Error).message };
    }
  });
  handle(IPC_CHANNELS.ADB_STREAM_STOP, () => stopAdbStream());

  // ------------------------------------------------- project versions + panel windows
  const versions = new versionsMod.VersionManager(path.join(app.getPath('userData'), 'version-cache'), log);
  const whiteboards = new WhiteboardStore(path.join(app.getPath('userData'), 'whiteboards'), log);
  profileSync = new ProfileSync({
    userDataDir: app.getPath('userData'),
    whiteboardKeyFor: (remotePath) => projectSyncKey(groupRoot(remotePath)),
    syncWhiteboard: (key, remote) => {
      if (!remote && whiteboards.isEmpty(key)) return null;
      if (remote) whiteboards.mergeRemote(key, remote);
      const local = whiteboards.get(key);
      const { changedB } = core.mergeWhiteboards(local, remote ? core.normalizeWhiteboard(remote) : null);
      return changedB ? local : null;
    },
    listEnvironments: () => listSshEnvironments(),
    getActiveEnv: () => mirrorEnv,
    getRemoteProject: () => {
      const r = store.getRemoteProject();
      return r ? { environmentId: r.environmentId, remotePath: r.remotePath } : null;
    },
    getLocalProjectDoc: () => {
      const snap = store.getSnapshot();
      if (!snap.remoteProject) return null;
      return {
        config: snap.config,
        configUpdatedAt: store.getConfigUpdatedAt(),
        annotations: snap.annotations,
        deleted: store.getDeletedAnnotations(),
        counters: store.getCounters(),
      };
    },
    getShownThread: () => t3embed.shownThread(),
    getVersionMeta: () => versions.getMeta(),
    applyProjectDoc: (doc) => {
      const res = store.applySyncedProject({
        annotations: doc.annotations,
        deleted: doc.deleted,
        counters: doc.counters,
        config: extractSyncConfig(doc.config),
        configUpdatedAt: doc.configUpdatedAt,
      });
      if (res.emulationChanged) void preview.syncEmulation();
      if (res.dockChanged) nativeDock?.refresh();
    },
    applyVersionMeta: (meta) => {
      versions.mergeRemoteMeta(meta);
    },
    switchToRemoteProject: async (environmentId, remotePath, syncEnvironmentId) => {
      // Unknown here (e.g. a server another device added itself): the project lives on the server the
      // sync data came from – never guess another server.
      const env = (await findSshEnvironment(environmentId)) ?? (await findSshEnvironment(syncEnvironmentId));
      if (!env) {
        log(`profile sync: server ${environmentId} unknown here – not switching`);
        return;
      }
      const localPath = await ensureMirror(env, remotePath);
      await openProject(localPath, { remote: true });
    },
    switchToThread: (threadId, environmentId) => {
      t3embed.showThread(threadId, environmentId);
    },
    log,
  });
  const versionContext = () => {
    const snap = store.getSnapshot();
    const remoteRoot = mirror?.remoteRoot;
    return {
      projectPath: snap.config.projectPath ?? null,
      remote: mirror && mirrorEnv && remoteRoot ? { env: mirrorEnv, remoteRoot } : null,
    };
  };
  handle(IPC_CHANNELS.VERSIONS_LIST, (refresh: boolean): Promise<ProjectVersionList> => versions.list(versionContext(), refresh === true));
  const openVersionById = async (id: string, asLive = false): Promise<OpenVersionResult> => {
    const v = versions.find(String(id));
    if (!v) return { ok: false, error: 'Version nicht mehr gefunden – Liste neu laden' };
    const ctx = versionContext();
    try {
      if (asLive && !v.projectPath) return { ok: false, error: 'Kein Projektordner – nur als gebaute Version anzeigbar' };
      if (v.kind === 'static' && !asLive) return await versions.openStatic(v, ctx);
      // Needs its own dev server: open it as the project (the mirror follows for remote ones).
      const target = v.projectPath ?? v.location;
      versions.rememberLive(ctx);
      profileSync?.schedulePush({ versionMeta: true });
      if (v.remote) {
        if (!ctx.remote) return { ok: false, error: 'Server-Verbindung fehlt' };
        const local = await ensureMirror(ctx.remote.env, target);
        await openProject(local, { remote: true, noAutoStart: true });
      } else {
        await openProject(target, { noAutoStart: true });
      }
      void startDevServer().catch((err) => log('dev start after version switch failed:', (err as Error).message));
      return { ok: true, kind: 'project', name: v.name };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  };
  handle(IPC_CHANNELS.VERSIONS_OPEN, (id: string) => perf.time('versionOpen', () => openVersionById(id)));
  handle(IPC_CHANNELS.VERSIONS_MAKE_LIVE, (id: string) => perf.time('versionOpen', () => openVersionById(id, true)));
  // One preview only (the phone's own version switcher): built versions, plain localhost URL.
  handle(IPC_CHANNELS.VERSIONS_OPEN_DIRECT, async (id: string): Promise<OpenVersionResult> => {
    const v = versions.find(String(id));
    if (!v) return { ok: false, error: 'Version nicht mehr gefunden – Liste neu laden' };
    if (v.kind !== 'static') return { ok: false, error: 'Nur fertige Builds lassen sich einzeln anzeigen – oben „für beide“ als Projekt öffnen' };
    return perf.time('versionOpen', () => versions.openStatic(v, versionContext(), { direct: true }).catch((err: Error) => ({ ok: false as const, error: err.message })));
  });
  handle(IPC_CHANNELS.VERSIONS_RENAME, (id: string, name: string) => {
    const ok = versions.rename(versionContext(), String(id), String(name ?? ''));
    if (ok) profileSync?.schedulePush({ versionMeta: true });
    return ok;
  });

  const isRef = (r: unknown): r is VersionViewState['active'] =>
    !!r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string' && typeof (r as { url?: unknown }).url === 'string';
  const setVersionView = (next: VersionViewState, fromRenderer = false): void => {
    const prevActive = versionView.active;
    versionView = { active: isRef(next.active) ? next.active : null, compare: isRef(next.compare) ? next.compare : null };
    // Back to live: a preview still parked on the old version's server must not stay there –
    // without a running dev server it falls back to the empty state, and shows the live app as
    // soon as the dev server is up.
    if (prevActive && !versionView.active) {
      const origin = (u: string): string => {
        try {
          return new URL(u).origin;
        } catch {
          return '';
        }
      };
      const old = origin(prevActive.url);
      for (const surface of ['desktop', 'mobile'] as const) {
        if (old && origin(store.getCurrentUrl(surface)) === old) store.setCurrentUrl(surface, '');
      }
    }
    if (!fromRenderer) send(IPC_CHANNELS.VERSIONS_VIEW_EVENT, versionView);
  };
  handle(IPC_CHANNELS.UI_CONTEXT_SET, (ctx: WorkbenchUiContext) => {
    if (!ctx || typeof ctx !== 'object') return;
    const str = (v: unknown, d: string): string => (typeof v === 'string' ? v.slice(0, 60) : d);
    uiContext = {
      layout: str(ctx.layout, uiContext.layout),
      view: str(ctx.view, uiContext.view),
      hiddenPanels: Array.isArray(ctx.hiddenPanels) ? ctx.hiddenPanels.filter((x): x is string => typeof x === 'string').slice(0, 8) : [],
      interactionMode: str(ctx.interactionMode, uiContext.interactionMode),
    };
  });
  handle(IPC_CHANNELS.VERSIONS_VIEW_SET, (view: VersionViewState) => setVersionView(view ?? { active: null, compare: null }, true));

  // The AI (MCP) sees and switches versions exactly like the URL-bar menu does.
  const findVersion = async (id: string) => versions.find(id) ?? (await versions.list(versionContext(), true), versions.find(id));
  rpcApi.listVersions = async (refresh) => {
    const list = await versions.list(versionContext(), refresh === true);
    return {
      current: list.current,
      versions: list.versions.map(({ id, name, kind, location, remote, modifiedAt, detail }) => ({
        id, name, kind, location, remote, modifiedAt, ...(detail ? { detail } : {}),
      })),
      view: versionView,
      ...(list.error ? { error: list.error } : {}),
    };
  };
  // ------------------------------------------------ previews: remember + restore what is shown
  // Per project (and synced PC ↔ Laptop via the project doc): which page each preview shows and
  // whether it is the live app or a built version. Opening the project brings exactly that back.
  type Surface = 'desktop' | 'mobile';
  const SURFACES: Surface[] = ['desktop', 'mobile'];
  let restoreProject = '';
  let restoreSource = '';
  let restoreUntil = 0;
  const pendingRestore: Record<Surface, PreviewSurfaceState | null> = { desktop: null, mobile: null };
  const seenPreviewUrl: Record<Surface, string> = { desktop: '', mobile: '' };
  const originOf = (u: string | null | undefined): string => {
    try {
      return u ? new URL(u).origin : '';
    } catch {
      return '';
    }
  };
  const surfaceStateFor = (snap: WorkbenchStateSnapshot, url: string): PreviewSurfaceState | null => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;
    const route = `${u.pathname}${u.search}${u.hash}` || '/';
    const ver = versions.describeUrl(url);
    if (ver) return { kind: 'version', versionId: ver.id, route };
    const live = [snap.devServer.desktopUrl, snap.devServer.mobileUrl, snap.config.desktopUrl, snap.config.mobileUrl].map(originOf).filter(Boolean);
    if (live.includes(u.origin) || previewOrigin.isAliasHost(u.hostname)) return { kind: 'live', route };
    return null;
  };
  const restoreVersions = (project: string): void => {
    for (const surface of SURFACES) {
      const want = pendingRestore[surface];
      if (want?.kind !== 'version' || !want.versionId) continue;
      void (async () => {
        const v = await findVersion(want.versionId!).catch(() => null);
        if (store.getConfig().projectPath !== project || pendingRestore[surface] !== want) return;
        if (!v || v.kind !== 'static') {
          pendingRestore[surface] = { kind: 'live', route: '/' };
          return;
        }
        const res = await versions.openStatic(v, versionContext(), { direct: true }).catch(() => null);
        if (store.getConfig().projectPath !== project || pendingRestore[surface] !== want) return;
        pendingRestore[surface] = null;
        if (!res?.ok || res.kind !== 'static') return;
        await preview.navigate(surface, new URL(want.route || '/', res.url).toString()).catch(() => undefined);
        log(`preview restored: ${surface} → ${v.name} ${want.route}`);
      })();
    }
  };
  const restoreLive = (snap: WorkbenchStateSnapshot): void => {
    if (snap.devServer.status !== 'running' && snap.devServer.status !== 'reloading') return;
    for (const surface of SURFACES) {
      const want = pendingRestore[surface];
      if (want?.kind !== 'live') continue;
      const base = surface === 'mobile' ? snap.devServer.mobileUrl || snap.devServer.desktopUrl : snap.devServer.desktopUrl;
      if (!base) continue;
      pendingRestore[surface] = null;
      const cur = surface === 'desktop' ? snap.desktopCurrentUrl : snap.mobileCurrentUrl;
      // Only from the start page – never pull the user away from a page they already opened.
      const curRoute = (() => {
        try {
          const u = new URL(cur);
          return u.pathname + u.search + u.hash;
        } catch {
          return '';
        }
      })();
      const baseRoute = new URL(base).pathname;
      if (cur && curRoute !== baseRoute && curRoute !== '/') continue;
      if (!want.route || want.route === '/' || want.route === baseRoute) continue;
      const target = new URL(want.route, base).toString();
      queueMicrotask(() => void preview.navigate(surface, target).catch(() => undefined));
      log(`preview restored: ${surface} → ${want.route}`);
    }
  };
  store.on('changed', (snap) => {
    const project = snap.config.projectPath;
    if (!project) return;
    const saved = snap.config.previewState ?? {};
    const savedJson = JSON.stringify({ d: saved.desktop ?? null, m: saved.mobile ?? null });
    const fresh = project !== restoreProject;
    // New project – or the synced project doc (other PC) arrived before anything was restored.
    if (fresh || (savedJson !== restoreSource && Date.now() < restoreUntil && (pendingRestore.desktop || pendingRestore.mobile))) {
      restoreProject = project;
      restoreSource = savedJson;
      restoreUntil = Date.now() + 60_000;
      pendingRestore.desktop = saved.desktop ?? null;
      pendingRestore.mobile = saved.mobile ?? null;
      if (fresh) {
        seenPreviewUrl.desktop = snap.desktopCurrentUrl;
        seenPreviewUrl.mobile = snap.mobileCurrentUrl;
      }
      restoreVersions(project);
    }
    if (Date.now() > restoreUntil) {
      pendingRestore.desktop = null;
      pendingRestore.mobile = null;
    }
    restoreLive(snap);
    let changed = false;
    for (const surface of SURFACES) {
      const url = surface === 'desktop' ? snap.desktopCurrentUrl : snap.mobileCurrentUrl;
      if (!url || url === seenPreviewUrl[surface]) continue;
      seenPreviewUrl[surface] = url;
      if (pendingRestore[surface]) continue; // the start page while restoring must not overwrite the saved one
      const st = surfaceStateFor(snap, url);
      if (st && store.setPreviewState({ [surface]: st })) changed = true;
    }
    if (changed) {
      restoreSource = JSON.stringify({ d: store.getConfig().previewState?.desktop ?? null, m: store.getConfig().previewState?.mobile ?? null });
      if (snap.remoteProject && !profileSync?.isApplyingRemote()) profileSync?.schedulePush();
    }
  });

  /**
   * A folder inside a T3 project (e.g. /home/dev/projects/my-site inside the T3 project /home/dev/projects)
   * is its own app when it (or a parent below the T3 root) has a package.json / index.html:
   * mirror that app, not the whole container project with thousands of files.
   */
  const remoteAppRoot = async (env: SshEnvironment, root: string, want: string): Promise<string> => {
    const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const r = norm(root);
    const w = norm(want);
    if (w === r || !w.startsWith(r + '/')) return root;
    const py = [
      'import os, sys',
      'r, w = sys.argv[1], sys.argv[2]',
      'd = w',
      'while d.startswith(r + "/"):',
      '    if any(os.path.isfile(os.path.join(d, m)) for m in ("package.json", "index.html", "pyproject.toml", "Cargo.toml")):',
      '        print(d); break',
      '    d = os.path.dirname(d)',
    ].join('\n');
    const out = await runRemotePython(env, py, [r, w], 15_000).catch(() => '');
    return out.trim() || root;
  };
  /** Server path / local path → local project folder (mirroring a server project if needed). */
  const resolveProjectArg = async (project: string): Promise<string> => {
    const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const want = norm(project);
    // Server project known from T3 (exact folder, or the closest parent – the chat may sit in a subfolder).
    const hit = remoteEntries
      .filter((e) => e.remotePath && (want === norm(e.remotePath) || want.startsWith(norm(e.remotePath) + '/')))
      .sort((a, b) => (b.remotePath?.length ?? 0) - (a.remotePath?.length ?? 0))[0];
    if (hit?.remotePath && hit.remoteEnvironmentId) {
      const env = await findSshEnvironment(hit.remoteEnvironmentId);
      if (!env) throw new Error(`Server ${hit.remoteLabel ?? ''} ist nicht per SSH erreichbar`);
      return ensureMirror(env, await remoteAppRoot(env, hit.remotePath, project));
    }
    if (existsSync(project)) return path.resolve(project);
    // Unknown server folder (not a T3 project): mirror it only when exactly one server is known –
    // with several servers the folder could be on any of them, so never guess.
    if (want.startsWith('/')) {
      const envs = sshEnvCache.length ? sshEnvCache : await listSshEnvironments().catch(() => []);
      if (envs.length === 1) return ensureMirror(envs[0]!, want);
    }
    throw new Error(`Projekt nicht gefunden: ${project}`);
  };
  rpcApi.installOnPhone = async (payload) => {
    if (payload.cancel || payload.status) return phoneInstall(payload.cancel ? { cancel: true } : { status: true });
    const run = phoneInstall({ ...(payload.build === false ? { build: false } : {}), ...(payload.waitMs !== undefined ? { waitMs: payload.waitMs } : {}) });
    const timeoutMs = Math.max(0, Math.min(payload.timeoutMs ?? 600_000, 900_000));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)));
    const done = await Promise.race([run, timeout]);
    clearTimeout(timer);
    return done ?? phone.getStatus();
  };

  rpcApi.getErrors = async (payload) => {
    const open = store.getConfig().projectPath ?? null;
    let matches = true;
    if (payload.project) {
      const norm = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const want = norm(payload.project);
      const remote = store.getRemoteProject();
      matches = [open, remote?.remotePath]
        .filter((x): x is string => !!x)
        .map(norm)
        .some((c) => c === want || want.startsWith(c + '/'));
    }
    const { status: devStatus, errorMessage } = dev.getState();
    if (!matches) return { project: open, matches: false, devStatus, errors: [], total: 0 };
    return { project: open, matches: true, devStatus, ...(devStatus === 'error' && errorMessage ? { devError: errorMessage } : {}), ...projectErrors.take(payload.keep ? { keep: true } : {}) };
  };
  // ------------------------------------------------- whiteboard (one per project; AI adds overviews + flowcharts via MCP)
  const normWbPath = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '');
  const currentWhiteboard = (): { key: string; project: string; name: string } | null => {
    const remote = store.getRemoteProject();
    const local = store.getConfig().projectPath ?? null;
    if (remote?.remotePath) {
      // A project group shares one board: the primary folder's.
      const p = groupRoot(normWbPath(remote.remotePath));
      const title = remoteEntries.find((e) => e.remotePath && normWbPath(e.remotePath) === p)?.title;
      return { key: projectSyncKey(p), project: p, name: title || p.split('/').pop() || p };
    }
    if (local) return { key: localWhiteboardKey(local), project: local, name: path.basename(local) };
    return null;
  };
  /** Board of `project` (the AI's cwd may be a subfolder); omitted = the project open now. */
  const whiteboardFor = (project?: string): { key: string; project: string; matches: boolean } | null => {
    const cur = currentWhiteboard();
    if (!project?.trim()) return cur ? { key: cur.key, project: cur.project, matches: true } : null;
    const want = groupRoot(normWbPath(project.trim()));
    const lower = want.toLowerCase();
    const remote = store.getRemoteProject();
    const local = store.getConfig().projectPath ?? null;
    const isIn = (c: string | null | undefined): boolean => {
      if (!c) return false;
      const n = groupRoot(normWbPath(c)).toLowerCase();
      return lower === n || lower.startsWith(n + '/');
    };
    if (cur && (isIn(remote?.remotePath) || isIn(local))) return { key: cur.key, project: cur.project, matches: true };
    const hit = remoteEntries
      .filter((e) => e.remotePath && isIn(e.remotePath))
      .sort((a, b) => (b.remotePath?.length ?? 0) - (a.remotePath?.length ?? 0))[0];
    if (hit?.remotePath) {
      const p = normWbPath(hit.remotePath);
      return { key: projectSyncKey(p), project: p, matches: false };
    }
    if (want.startsWith('/')) return { key: projectSyncKey(want), project: want, matches: false };
    return { key: localWhiteboardKey(want), project: want, matches: false };
  };
  /** Boards of a group's member folders flow into the primary's board (idempotent merge, nothing lost). */
  const absorbGroupBoards = (primaryKey: string, primary: string): void => {
    for (const [member, root] of groupOf) {
      if (root !== primary) continue;
      const memberKey = projectSyncKey(member);
      if (memberKey === primaryKey || whiteboards.isEmpty(memberKey)) continue;
      try {
        whiteboards.mergeRemote(primaryKey, whiteboards.get(memberKey));
      } catch (err) {
        log('whiteboard group merge failed:', (err as Error).message);
      }
    }
  };
  whiteboards.onChange((change) => {
    const cur = currentWhiteboard();
    if (cur && (change.key === cur.key || change.key === whiteboardSlotKey(cur.key, 'ai'))) {
      send(IPC_CHANNELS.WHITEBOARD_EVENT, change);
    }
    if (change.origin !== 'sync' && store.getRemoteProject()) profileSync?.schedulePush();
  });
  const whiteboardsLogged = new Set<string>();
  handle(IPC_CHANNELS.CHAT_TOOLS_DETECT, (refresh?: unknown) => chatTerms.detect(chatProject(), refresh === true));
  handle(IPC_CHANNELS.CHAT_TERM_OPEN, (raw: unknown) => {
    const input = (raw ?? {}) as { toolId?: unknown; cols?: unknown; rows?: unknown; restart?: unknown };
    return chatTerms.open({
      toolId: String(input.toolId ?? ''),
      project: chatProject(),
      customCommand: store.getConfig().chatCustomCommand ?? '',
      cols: Number(input.cols),
      rows: Number(input.rows),
      restart: input.restart === true,
    });
  });
  handle(IPC_CHANNELS.CHAT_TERM_WRITE, (id: unknown, data: unknown) => {
    if (typeof id === 'string' && typeof data === 'string') chatTerms.write(id, data);
  });
  handle(IPC_CHANNELS.CHAT_TERM_RESIZE, (id: unknown, cols: unknown, rows: unknown) => {
    if (typeof id === 'string') chatTerms.resize(id, Number(cols), Number(rows));
  });
  handle(IPC_CHANNELS.CHAT_TERM_FOCUS, (id: unknown) => chatTerms.focus(typeof id === 'string' ? id : null));
  handle(IPC_CHANNELS.CHAT_TERM_KILL, (id: unknown) => {
    if (typeof id === 'string') chatTerms.dispose(id);
  });

  // ------------------------------------------- servers (SSH), independent of T3 Code
  const serverEnv = async (raw: unknown): Promise<SshEnvironment> => {
    if (typeof raw === 'string') {
      const env = await findSshEnvironment(raw);
      if (!env) throw new Error('Diesen Server gibt es nicht mehr.');
      return env;
    }
    const clean = serverReg.normalizeServerInput((raw ?? {}) as WorkbenchServerInput);
    return { environmentId: 'test', ...clean };
  };
  const afterServersChanged = async (): Promise<void> => {
    await refreshRemoteProjects().catch(() => false);
    await refreshCatalog().catch(() => undefined);
  };
  handle(IPC_CHANNELS.SERVERS_LIST, () => servers.list());
  handle(IPC_CHANNELS.SERVERS_SAVE, async (raw: unknown) => {
    const saved = servers.save((raw ?? {}) as WorkbenchServerInput);
    log(`server saved: ${saved.label}`);
    void afterServersChanged();
    return saved;
  });
  handle(IPC_CHANNELS.SERVERS_REMOVE, async (id: unknown) => {
    if (typeof id !== 'string') return;
    servers.remove(id);
    void afterServersChanged();
  });
  handle(IPC_CHANNELS.SERVERS_TEST, async (raw: unknown) => {
    let env: SshEnvironment;
    try {
      env = await serverEnv(raw);
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
    return serverReg.testServer(env);
  });
  handle(IPC_CHANNELS.SERVERS_LIST_DIRS, async (id: unknown, dir: unknown) => {
    if (typeof id !== 'string') return { ok: false, path: '', dirs: [], detail: 'Kein Server gewählt.' };
    const env = await findSshEnvironment(id);
    if (!env) return { ok: false, path: String(dir ?? ''), dirs: [], detail: 'Diesen Server gibt es nicht mehr.' };
    return serverReg.listServerDirs(env, typeof dir === 'string' ? dir : '');
  });
  handle(IPC_CHANNELS.SERVERS_OPEN, async (id: unknown, dir: unknown) => {
    try {
      if (typeof id !== 'string' || typeof dir !== 'string' || !dir.startsWith('/')) throw new Error('Bitte einen Ordner auf dem Server wählen.');
      const remotePath = dir.replace(/\/+$/, '') || '/';
      if (remotePath === '/') throw new Error('Das ganze Dateisystem lässt sich nicht öffnen – bitte einen Projektordner wählen.');
      const env = await findSshEnvironment(id);
      if (!env) throw new Error('Diesen Server gibt es nicht mehr.');
      const localPath = await ensureMirror(env, remotePath);
      await openProject(localPath, { remote: true });
      servers.rememberFolder(id, remotePath);
      void afterServersChanged();
      return { ok: true };
    } catch (err) {
      log('open server folder failed:', (err as Error).message);
      return { ok: false, detail: (err as Error).message };
    }
  });

  handle(IPC_CHANNELS.WHITEBOARD_GET, (rawSlot?: unknown) => {
    const cur = currentWhiteboard();
    const slot = core.normalizeBoardSlot(rawSlot);
    if (cur && slot === 'collab') absorbGroupBoards(cur.key, cur.project);
    const slotKey = cur ? whiteboardSlotKey(cur.key, slot) : '';
    if (cur && !whiteboardsLogged.has(slotKey)) {
      whiteboardsLogged.add(slotKey);
      const b = whiteboards.get(slotKey);
      log(`whiteboard opened: ${cur.name} [${slot}] (${b.nodes.length} items, ${b.edges.length} connectors)`);
    }
    return cur ? { key: slotKey, slot, project: cur.project, name: cur.name, board: whiteboards.get(slotKey) } : null;
  });
  handle(IPC_CHANNELS.WHITEBOARD_SAVE, (key: string, board: unknown) => {
    if (typeof key !== 'string' || !key) throw new Error('Whiteboard fehlt');
    return whiteboards.save(key, board);
  });
  rpcApi.getWhiteboard = async (payload) => {
    const slot = core.normalizeBoardSlot(payload?.board);
    const target = whiteboardFor(payload?.project);
    if (!target) return { ...core.summarizeWhiteboard(core.emptyWhiteboard(), null), board: slot, matches: false };
    if (slot === 'collab') absorbGroupBoards(target.key, target.project);
    return { ...core.summarizeWhiteboard(whiteboards.get(whiteboardSlotKey(target.key, slot)), target.project), board: slot, matches: target.matches };
  };
  rpcApi.applyWhiteboard = async (payload) => {
    const slot = core.normalizeBoardSlot(payload.board);
    const target = whiteboardFor(payload.project);
    if (!target) {
      return { ok: false, detail: 'Kein Projekt offen – project (Ordner) angeben', refs: {}, addedNodes: [], addedEdges: [], updated: [], deleted: [], bounds: null, counts: { nodes: 0, edges: 0 }, project: null };
    }
    if (slot === 'collab') absorbGroupBoards(target.key, target.project);
    // Keep the user focused on the live preview when the AI writes step logs to 'ai' (unless reveal: true).
    const reveal = target.matches ? (slot === 'ai' ? payload.reveal === true : payload.reveal) : false;
    const key = whiteboardSlotKey(target.key, slot);
    const result = whiteboards.apply(key, { ...payload, reveal }, 'ai');
    // The AI wrote: its "working here" frame has done its job.
    if (wbClaims.has(key)) endClaim(key);
    return { ...result, project: target.project };
  };
  // "KI arbeitet hier": a live frame the AI puts on the board before bigger changes (no tokens, no storage).
  const wbClaims = new Map<string, NodeJS.Timeout>();
  const endClaim = (key: string): void => {
    const t = wbClaims.get(key);
    if (t) clearTimeout(t);
    wbClaims.delete(key);
    send(IPC_CHANNELS.WHITEBOARD_EVENT, { key, board: whiteboards.get(key), origin: 'ai', claim: null });
  };
  rpcApi.claimWhiteboard = async (payload) => {
    const slot = core.normalizeBoardSlot(payload.board);
    const target = whiteboardFor(payload.project);
    if (!target) return { ok: false, shown: false, detail: 'Kein Projekt offen' };
    const key = whiteboardSlotKey(target.key, slot);
    if (!payload.claim) {
      if (wbClaims.has(key)) endClaim(key);
      return { ok: true, shown: false };
    }
    const c = payload.claim;
    const board = whiteboards.get(key);
    let area: { x: number; y: number; w: number; h: number } | null = null;
    if (c.ids?.length) area = core.boardBounds(board.nodes.filter((n) => c.ids!.includes(n.id)));
    if (!area && typeof c.x === 'number' && typeof c.y === 'number') area = { x: c.x, y: c.y, w: Math.max(80, c.w ?? 640), h: Math.max(60, c.h ?? 420) };
    if (!area) {
      const b = core.boardBounds(board.nodes);
      area = b ? { x: b.x + b.w + 120, y: b.y, w: c.w ?? 640, h: c.h ?? 420 } : { x: 0, y: 0, w: c.w ?? 640, h: c.h ?? 420 };
    }
    const pad = c.ids?.length ? 16 : 0;
    const shown = { x: area.x - pad, y: area.y - pad, w: area.w + pad * 2, h: area.h + pad * 2, ...(c.label ? { label: c.label } : {}) };
    const old = wbClaims.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => endClaim(key), 120_000);
    timer.unref?.();
    wbClaims.set(key, timer);
    send(IPC_CHANNELS.WHITEBOARD_EVENT, { key, board, origin: 'ai', claim: shown });
    return { ok: true, shown: target.matches, area };
  };

  rpcApi.ensureDev = async (payload) => {
    const t0 = Date.now();
    const timeout = payload.timeoutMs ?? 180000;
    const result = (ok: boolean, detail?: string): EnsureDevResult => {
      const s = dev.getState();
      const errors = ok
        ? undefined
        : dev
            .getLogs()
            .filter((l) => l.isError)
            .slice(-6)
            .map((l) => (l.text ?? '').slice(0, 300));
      return {
        ok,
        project: store.getConfig().projectPath ?? null,
        status: s.status,
        url: s.desktopUrl ?? null,
        waitedMs: Date.now() - t0,
        ...(detail ? { detail } : {}),
        ...(!ok && s.phase ? { phase: s.phase } : {}),
        ...(errors?.length ? { errors } : {}),
        ...(!ok && !errors?.length ? { log: dev.getLogs().slice(-5).map((l) => (l.text ?? '').slice(0, 200)) } : {}),
      };
    };
    try {
      if (payload.project) {
        const norm = (x: string): string => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const want = norm(payload.project);
        const cur = store.getConfig().projectPath;
        const remote = store.getRemoteProject();
        const isOpen = [cur, remote?.localPath === cur ? remote?.remotePath : null]
          .filter((x): x is string => !!x)
          .map(norm)
          // Server projects: a subfolder may be its own app (see remoteAppRoot) – only an exact match is "open".
          .some((c) => c === want || (!(remote?.localPath === cur) && want.startsWith(c + '/')));
        // Never pull the user's view away from the chat they are looking at: a chat in another
        // project only gets its dev server when its chat is the one open.
        const roots = shownChatRoots();
        if (!isOpen && cur && roots && !roots.map(norm).some((c) => c === want || want.startsWith(c + '/'))) {
          return result(false, 'Nutzer sieht gerade ein anderes Projekt – nicht umgeschaltet. Dev-Server startet, sobald dieser Chat offen ist.');
        }
        const local = isOpen && cur ? cur : await resolveProjectArg(payload.project);
        if (!cur || path.resolve(cur).toLowerCase() !== path.resolve(local).toLowerCase()) {
          await openProject(local, { remote: remoteEntryFor(local) !== null || local.toLowerCase().startsWith(path.resolve(mirrorBase).toLowerCase()), noAutoStart: true });
        }
      }
      if (!store.getConfig().projectPath) return result(false, 'Kein Projekt geöffnet – project angeben');
      const st = dev.getState().status;
      // Failed before: a fresh start (also reinstalls missing packages), not a re-attach to the crashing one.
      if (payload.restart || (st === 'error' && dev.getState().command && path.resolve(dev.getState().projectPath) === path.resolve(store.getConfig().projectPath!))) await dev.restart();
      else if (!['starting', 'running', 'reloading'].includes(st) || !dev.isRunning()) await startDevServer();
      // Wait for ready (or a final error).
      const waitingFor = store.getConfig().projectPath;
      while (Date.now() - t0 < timeout) {
        // The user opened another project meanwhile: its dev server says nothing about this one.
        if (store.getConfig().projectPath !== waitingFor) return result(false, 'Nutzer hat inzwischen ein anderes Projekt geöffnet');
        const s = dev.getState().status;
        if (s === 'running' || s === 'reloading') return result(true);
        if (s === 'error' || s === 'stopped' || s === 'idle') return result(false, dev.getState().errorMessage ?? `Dev-Server: ${s}`);
        await new Promise((r) => setTimeout(r, 400));
      }
      return result(false, `Nach ${Math.round(timeout / 1000)} s noch nicht bereit (läuft weiter im Hintergrund)`);
    } catch (err) {
      return result(false, (err as Error).message);
    }
  };
  rpcApi.showVersion = async (payload) => {
    const notes: string[] = [];
    const next: VersionViewState = { ...versionView };
    const which = payload.surface === 'desktop' || payload.surface === 'mobile' ? payload.surface : 'both';
    const label = which === 'desktop' ? 'Desktop' : which === 'mobile' ? 'Handy' : 'Desktop + Handy';
    if (payload.id !== undefined && which !== 'both') {
      // One surface only: navigate just that preview; the shared view state stays as it is
      // (get_state.surfaces reports per surface what is really shown).
      const t0 = Date.now();
      if (payload.id === null || payload.id === 'live') {
        const snap = store.getSnapshot();
        const d = snap.devServer.desktopUrl || snap.config.desktopUrl;
        const url = which === 'mobile' ? snap.devServer.mobileUrl || snap.config.mobileUrl || d : d;
        if (url) await preview.navigate(which, url).catch(() => undefined);
        notes.push(`${label} zeigt wieder Live`);
      } else {
        const v = await findVersion(payload.id);
        if (!v) return { ok: false, detail: `Unbekannte Version: ${payload.id}`, view: versionView };
        if (v.kind !== 'static') return { ok: false, detail: `${v.name} hat keinen fertigen Build – einzeln nur Builds, sonst ohne surface als Projekt öffnen`, view: versionView };
        const res = await versions.openStatic(v, versionContext(), { direct: true });
        if (!res.ok || res.kind !== 'static') return { ok: false, detail: res.ok ? 'kein Build' : res.error, view: versionView };
        await preview.navigate(which, res.url).catch(() => undefined);
        notes.push(`${label} zeigt ${v.name}`);
      }
      perf.mark('versionSwitch', Date.now() - t0);
      if (payload.compareId === undefined) return { ok: true, detail: notes.join('; '), view: versionView };
    } else if (payload.id !== undefined) {
      if (payload.id === null || payload.id === 'live') {
        next.active = null;
        const snap = store.getSnapshot();
        const d = snap.devServer.desktopUrl || snap.config.desktopUrl;
        const m = snap.devServer.mobileUrl || snap.config.mobileUrl || d;
        if (m) await preview.navigate('mobile', m).catch(() => undefined);
        if (d) await preview.navigate('desktop', d).catch(() => undefined);
        notes.push('Desktop + Handy zeigen wieder Live');
      } else {
        const v = await findVersion(payload.id);
        if (!v) return { ok: false, detail: `Unbekannte Version: ${payload.id}`, view: versionView };
        const res = await openVersionById(v.id);
        if (!res.ok) return { ok: false, detail: res.error, view: versionView };
        if (res.kind === 'project') {
          setVersionView({ active: null, compare: null });
          return { ok: true, detail: `${v.name} wird als Projekt geöffnet, Dev-Server startet`, view: versionView };
        }
        next.active = { id: v.id, name: res.name, url: res.url };
        if (next.compare?.id === v.id) next.compare = null;
        await preview.navigate('mobile', res.url).catch(() => undefined);
        await preview.navigate('desktop', res.url).catch(() => undefined);
        notes.push(`Desktop + Handy zeigen ${v.name}`);
      }
    }
    if (payload.compareId !== undefined) {
      if (payload.compareId === null) {
        next.compare = null;
        notes.push('Vergleich beendet');
      } else {
        const v = await findVersion(payload.compareId);
        if (!v) return { ok: false, detail: `Unbekannte Version: ${payload.compareId}`, view: versionView };
        if (v.kind !== 'static') return { ok: false, detail: `${v.name} hat keinen fertigen Build – nur als Projekt zu öffnen`, view: versionView };
        const res = await versions.openStatic(v, versionContext());
        if (!res.ok || res.kind !== 'static') return { ok: false, detail: res.ok ? 'kein Build' : res.error, view: versionView };
        next.compare = { id: v.id, name: res.name, url: res.url };
        notes.push(`${v.name} steht im Desktop-Bereich daneben`);
      }
    }
    setVersionView(next);
    return { ok: true, detail: notes.join('; '), view: versionView };
  };
  // Source diff between two versions – computed on this PC (a remote version is fetched once into the cache).
  rpcApi.diffVersions = async (payload) => {
    const ctx = versionContext();
    const resolveSide = async (id: string): Promise<{ name: string; source: string; root: string } | string> => {
      if (id === 'live') {
        const root = ctx.projectPath;
        if (!root) return 'Kein Projekt geöffnet';
        return { name: 'live', source: ctx.remote?.remoteRoot ?? root, root };
      }
      const v = await findVersion(id);
      if (!v) return `Unbekannte Version: ${id}`;
      const src = sourceRootOf(v.location, v.projectPath ?? null);
      if (!v.remote) return { name: v.name, source: src, root: src };
      if (!ctx.remote) return 'Server-Verbindung fehlt';
      const local = await versions.fetchSource(src, ctx);
      return { name: v.name, source: src, root: local };
    };
    try {
      const a = await resolveSide(payload.a);
      if (typeof a === 'string') return { ok: false, detail: a };
      const b = await resolveSide(payload.b);
      if (typeof b === 'string') return { ok: false, detail: b };
      const res = diffFolders(a.root, b.root, payload.path ?? '', payload.maxLines ?? 400);
      return { ok: true, a: { name: a.name, source: a.source }, b: { name: b.name, source: b.source }, ...res };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  };

  // What each preview really shows (page, version, source folder) – derived from its URL, so it is
  // right no matter who switched it (URL bar, version menu, AI, phone separately).
  describeSurfaces = () => {
    const snap = store.getSnapshot();
    const origin = (u: string): string => {
      try {
        const x = new URL(u);
        return `${x.protocol}//${x.hostname === '127.0.0.1' ? 'localhost' : x.hostname}:${x.port}`;
      } catch {
        return '';
      }
    };
    const liveOrigins = new Set(
      [snap.devServer.desktopUrl, snap.devServer.mobileUrl, snap.config.desktopUrl, snap.config.mobileUrl].filter(Boolean).map((u) => origin(u!)),
    );
    const projectSource = snap.remoteProject?.remotePath ?? snap.config.projectPath ?? null;
    const one = (surface: 'desktop' | 'mobile'): SurfaceViewInfo => {
      const url = surface === 'desktop' ? snap.desktopCurrentUrl : snap.mobileCurrentUrl;
      if (!url) return { url: '', page: '', shows: 'none', source: null };
      let page = '';
      try {
        const x = new URL(url);
        page = `${x.pathname}${x.hash}`;
      } catch {
        /* keep '' */
      }
      const v = versions.describeUrl(url);
      if (v) {
        const src = sourceRootOf(v.source);
        return { url, page, shows: 'version', version: { id: v.id, name: v.name }, source: src };
      }
      if (liveOrigins.has(origin(url))) return { url, page, shows: 'live', version: null, source: projectSource };
      return { url, page, shows: 'other', version: null, source: null };
    };
    const dockState = nativeDock?.getState();
    const desktop: SurfaceViewInfo =
      dockState?.status === 'docked'
        ? { url: snap.desktopCurrentUrl ?? '', page: dockState.title ?? '', shows: 'native', version: null, source: projectSource }
        : one('desktop');
    return { desktop, mobile: one('mobile') };
  };

  // Newest built versions are prepared in the background (fetched + served) → switching takes < 2 s.
  let prewarmTimer: NodeJS.Timeout | null = null;
  function scheduleVersionPrewarm(): void {
    if (prewarmTimer) clearTimeout(prewarmTimer);
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      void versions.prewarm(versionContext()).catch((err) => log('version prewarm failed:', (err as Error).message));
    }, 20_000);
    prewarmTimer.unref?.();
  }

  handle(IPC_CHANNELS.WINDOW_DETACH, (panel: DetachablePanel) => {
    if (!isPanel(panel)) throw new Error('Unbekanntes Panel');
    detachPanel(panel);
  });
  handle(IPC_CHANNELS.WINDOW_ATTACH, (panel: DetachablePanel) => {
    if (!isPanel(panel)) throw new Error('Unbekanntes Panel');
    attachPanel(panel);
  });
  handle(IPC_CHANNELS.WINDOW_DETACHED_GET, (): DetachablePanel[] => [...detachedWindows.keys()]);

  handle(
    IPC_CHANNELS.ADB_CONNECT,
    async (input: {
      address?: string;
      pairAddress?: string;
      pairCode?: string;
      mode?: 'manual' | 'qr-pair' | 'reconnect' | 'mdns-scan';
      service?: string;
      password?: string;
    }): Promise<DeployResult> => {
      try {
        // The automatic reconnect must not touch a connection the user is just setting up.
        adbReconnecting = true;
        switch (input?.mode ?? 'manual') {
          case 'reconnect':
            return await connector.reconnect();
          case 'mdns-scan':
            return await connector.scan();
          case 'qr-pair':
            return await connector.qrPair(String(input?.service ?? '').trim(), String(input?.password ?? '').trim());
          default:
            return await connector.manual({
              address: String(input?.address ?? ''),
              pairAddress: String(input?.pairAddress ?? ''),
              pairCode: String(input?.pairCode ?? ''),
            });
        }
      } catch (err) {
        log('adb connect', (err as Error).message);
        return { ok: false, detail: tr(adbDeploy.linkRefusal((err as Error).message)) };
      } finally {
        adbReconnecting = false;
      }
    },
  );

  handle(IPC_CHANNELS.PROJECT_FOLLOW_APPLY, async () => {
    const target = pendingFollow;
    if (target) {
      if (dev.isRunning()) await dev.stop();
      await applyFollowTarget(target);
    } else {
      store.setProjectFollowHint(null);
    }
    return store.getSnapshot();
  });
  handle(IPC_CHANNELS.ANNOTATIONS_SEND_TO_OPEN_CHAT, (input: { annotationIds?: string[]; extraText?: string; submit?: boolean } = {}) =>
    sendAnnotationsToOpenChat(input ?? {}),
  );

  handle(IPC_CHANNELS.CHAT_HISTORY, () => {
    if (!t3sync.isAvailable()) return store.getChat();
    if (nativeChatShown()) t3sync.historyRequested();
    return t3sync.getHistory();
  });
  handle(IPC_CHANNELS.CHAT_SEND, async (payload: SendChatPayload) => {
    // Always into the chat that is open on the left (embedded T3 UI) – local or on a server.
    const shown = t3embed.shownThread();
    const localEnv = t3embed.localEnvironmentId();
    if (shown && shown.environmentId && localEnv && shown.environmentId !== localEnv) {
      const env = await findSshEnvironment(shown.environmentId);
      if (!env) throw new Error('Der links offene Chat liegt auf einem Server, der per SSH nicht erreichbar ist – Chat lokal öffnen oder Server in remote-ssh.json eintragen.');
      const built = await t3.buildPrompt(payload);
      await sendRemoteThreadMessage(env, shown.threadId, built.prompt);
      log(`chat sent to remote thread ${shown.threadId} on ${env.label}`);
      return { id: `remote:${Date.now().toString(36)}`, role: 'user' as const, content: built.content, createdAt: new Date().toISOString() };
    }
    if (!t3sync.isAvailable()) return t3.send(payload);
    // Same rich prompt (annotations, screenshots, MCP hints) – but run as a real T3 Code thread.
    const built = await t3.buildPrompt(payload);
    const sent = await t3sync.send({
      ...(shown?.threadId ? { threadId: shown.threadId } : {}),
      prompt: built.prompt,
      displayText: built.content,
      annotationIds: built.annotationIds,
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.reasoning ? { reasoning: payload.reasoning } : {}),
    });
    // A new thread was started from the Workbench: show it in the embedded T3 UI.
    const active = t3sync.getState().activeThreadId;
    if (active) t3embed.showThread(active);
    return sent;
  });
  handle(IPC_CHANNELS.CHAT_NEW_THREAD, () => (t3sync.isAvailable() ? t3sync.selectThread(null) : store.clearChat()));
  handle(IPC_CHANNELS.CHAT_THREAD_SELECT, (threadId: string | null) =>
    t3sync.selectThread(typeof threadId === 'string' && threadId ? threadId : null),
  );
  handle(IPC_CHANNELS.T3_SYNC_GET, () => t3sync.getState());
  handle(IPC_CHANNELS.AI_ACTIVITY_GET, () => ({ ...activity.getInfo(), thumbs: Object.fromEntries(aiThumbs) }));
  handle(IPC_CHANNELS.PERF_GET, () => ({ ...perf.snapshot(), services: supervisor.list() }));
  handle(IPC_CHANNELS.T3_EMBED_GET, () => t3embed.getState());
  handle(IPC_CHANNELS.T3_EMBED_RETRY, () => t3embed.retry());
  handle(IPC_CHANNELS.T3_CHECK_CONNECTION, async () => {
    const status = await t3.checkConnection();
    if (!t3sync.isAvailable()) return status;
    const sync = t3sync.getState();
    return {
      ...status,
      connected: true,
      transport: 't3-code' as const,
      detail: `${sync.detail} Chats laufen als T3-Code-Threads${sync.projectTitle ? ` im Projekt „${sync.projectTitle}“` : ''}.`,
    };
  });

  // -------------------------------------------------------------- window

  const isDev = !app.isPackaged && process.env['NODE_ENV'] !== 'production';
  const devServerUrl = process.env['VITE_DEV_SERVER_URL'] ?? 'http://localhost:5173';
  const rendererIndex = path.join(appRoot, 'dist', 'index.html');
  const iconFile = path.join(appRoot, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
  const appIcon = existsSync(iconFile) ? nativeImage.createFromPath(iconFile) : undefined;
  // A separate profile (--user-data-dir) must not rewrite the real Desktop/Start menu shortcuts.
  if (process.platform === 'win32' && !app.commandLine.hasSwitch('user-data-dir')) {
    // Run off the startup critical path so disk I/O / shortcut updates can never stall window boot.
    setTimeout(() => {
      try {
        const res = syncWindowsShortcutIcons({
          appRoot,
          userDataDir: app.getPath('userData'),
          searchDirs: defaultWindowsShortcutDirs(app.getPath('desktop')),
          shell,
          appUserModelId: 'com.t3workbench.desktop',
          log,
        });
        if (!res.skipped && res.updated.length > 0) log(`updated ${res.updated.length} Windows shortcut icon(s)`);
        // The installed .exe's own icon (Start menu, Explorer, Alt+Tab) – self-updates never replace it.
        if (app.isPackaged) {
          void syncExeIcon({
            exePath: process.execPath,
            iconPath: path.join(appRoot, 'build', 'icon.ico'),
            rceditPath: path.join(appRoot, 'build', 'tools', 'rcedit-x64.exe'),
            userDataDir: app.getPath('userData'),
            log,
          }).catch((err) => log('exe icon sync failed:', err instanceof Error ? err.message : String(err)));
        }
      } catch (err) {
        log('shortcut icon sync failed:', err instanceof Error ? err.message : String(err));
      }
    }, 5_000).unref?.();
  }

  // ---------------------------------------------------- detached panel windows
  const PANEL_TITLES: Record<DetachablePanel, string> = { chat: 'T3 Code', desktop: 'Desktop-Vorschau', mobile: 'Handy-Vorschau' };
  const isPanel = (p: unknown): p is DetachablePanel => p === 'chat' || p === 'desktop' || p === 'mobile';
  const detachedFile = path.join(app.getPath('userData'), 'detached-windows.json');
  type DetachedMemory = { open: DetachablePanel[]; bounds: Partial<Record<DetachablePanel, Electron.Rectangle>> };
  const readDetachedMemory = (): DetachedMemory => {
    try {
      const m = JSON.parse(readFileSync(detachedFile, 'utf8')) as DetachedMemory;
      return { open: Array.isArray(m.open) ? m.open.filter(isPanel) : [], bounds: m.bounds && typeof m.bounds === 'object' ? m.bounds : {} };
    } catch {
      return { open: [], bounds: {} };
    }
  };
  const detachedMemory = readDetachedMemory();
  let appClosing = false;
  const saveDetachedMemory = (): void => {
    try {
      if (!appClosing) detachedMemory.open = [...detachedWindows.keys()];
      writeFileSync(detachedFile, JSON.stringify(detachedMemory, null, 2));
    } catch {
      /* best effort */
    }
  };
  const broadcastDetached = (): void => {
    send(IPC_CHANNELS.WINDOW_DETACHED_EVENT, [...detachedWindows.keys()]);
    saveDetachedMemory();
  };
  const detachPanel = (panel: DetachablePanel): void => {
    const existing = detachedWindows.get(panel);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return;
    }
    const win = createMainWindow(panel);
    detachedWindows.set(panel, win);
    const remember = (): void => {
      if (!win.isDestroyed() && !win.isMinimized() && !win.isMaximized()) {
        detachedMemory.bounds[panel] = win.getBounds();
        saveDetachedMemory();
      }
    };
    win.on('moved', remember);
    win.on('resized', remember);
    win.on('focus', () => profileSync?.onWindowFocus());
    win.on('closed', () => {
      if (detachedWindows.get(panel) === win) detachedWindows.delete(panel);
      broadcastDetached();
    });
    broadcastDetached();
  };
  const attachPanel = (panel: DetachablePanel): void => {
    const win = detachedWindows.get(panel);
    detachedWindows.delete(panel);
    if (win && !win.isDestroyed()) win.close();
    broadcastDetached();
  };

  const createMainWindow = (panel?: DetachablePanel): Electron.BrowserWindow => {
    const remembered = panel
      ? visibleBounds(detachedMemory.bounds[panel], e.screen.getAllDisplays().map((d) => d.workArea))
      : undefined;
    const win = new BrowserWindow({
      ...(panel
        ? {
            width: remembered?.width ?? (panel === 'mobile' ? 520 : panel === 'chat' ? 760 : 1280),
            height: remembered?.height ?? (panel === 'mobile' ? 940 : 860),
            ...(remembered ? { x: remembered.x, y: remembered.y } : {}),
            minWidth: 320,
            minHeight: 360,
          }
        : { width: 1720, height: 960, minWidth: 1100, minHeight: 640 }),
      backgroundColor: '#000000',
      title: panel ? `${PANEL_TITLES[panel]} – Visual Workbench` : 'Visual Workbench',
      ...(!panel && process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: {
              color: '#0b0c0f',
              symbolColor: '#a3a3a3',
              height: 48,
            },
          }
        : {}),
      ...(appIcon && !appIcon.isEmpty() ? { icon: appIcon } : {}),
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        webviewTag: true,
        spellcheck: false,
      },
    });
    if (appIcon && !appIcon.isEmpty()) win.setIcon(appIcon);
    if (!panel && process.platform === 'win32') {
      win.webContents.on('dom-ready', () => {
        void win.webContents.executeJavaScript("document.documentElement.classList.add('wb-win-overlay')", false).catch(() => undefined);
      });
    }
    win.once('ready-to-show', () => win.show());

    const wc = win.webContents;
    // Harden every <webview>: no Node, no custom preload, http(s)/file only.
    wc.on('will-attach-webview', (event, webPreferences, params) => {
      delete (webPreferences as Record<string, unknown>)['preload'];
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      const src = params['src'] ?? '';
      if (src && !/^(https?:|file:|about:blank)/i.test(src)) {
        event.preventDefault();
        log(`blocked webview src ${src}`);
        return;
      }
      // The embedded T3 Code UI may only load the local T3 server.
      if (params['partition'] === T3_EMBED_PARTITION) {
        const origin = t3embed.getState().origin;
        if (src && !src.startsWith('about:') && !sameOrigin(src, origin)) {
          event.preventDefault();
          log(`blocked T3 webview src ${src}`);
        }
        return;
      }
      if (params['partition'] === COMPARE_PARTITION) return;
      if (/ WBSplit\b/.test(params['useragent'] ?? '')) {
        // A split view as its own device has its own session: prepare it like the shared ones.
        const partition = params['partition'] ?? '';
        if (/^persist:wb-(desktop|mobile)-\d+$/.test(partition)) {
          const ses = electronSession.fromPartition(partition);
          previewOrigin.trustAliasCert(ses);
          previewOrigin.redirectLiveToAlias(ses);
        }
        return;
      }
      // Keep default backgroundThrottling=true so minimized/hidden previews don't burn laptop CPU.
      preview.noteWillAttach(params);
    });
    wc.on('did-attach-webview', (_event, guest) => {
      // T3 has its own Ctrl+K, Ctrl+1 … – only the bottom bar shortcut is taken from it.
      forwardHotkeys(guest, wc, t3embed.isEmbedGuest(guest) ? ['toggleBottomPanel'] : PREVIEW_FORWARDED_HOTKEYS);
      // Second T3 view that only shows T3's route islands (settings, usage …) over the whole window.
      if (t3embed.isEmbedGuest(guest) && / WBIsland\b/.test(guest.getUserAgent())) {
        guest.setUserAgent(guest.getUserAgent().replace(/ WBIsland\b/, ''));
        t3embed.registerIslandGuest(guest);
      } else if (t3embed.isEmbedGuest(guest)) t3embed.registerGuest(guest);
      else if (isCompareGuest(guest)) makeBrowserLike(guest, (url) => void guest.loadURL(url));
      else if (/ WBSplit\b/.test(guest.getUserAgent())) {
        splitGuests.add(guest.id);
        guest.once('destroyed', () => splitGuests.delete(guest.id));
        guest.setUserAgent(guest.getUserAgent().replace(/ WBSplit\b/, ''));
        makeBrowserLike(guest, (url) => void guest.loadURL(url));
      }
      else preview.registerWebview(guest);
    });
    win.on('unresponsive', () => log(`window unresponsive (${panel ?? 'main'})`));
    win.on('responsive', () => log(`window responsive (${panel ?? 'main'})`));
    wc.on('render-process-gone', (_event, details) => {
      const key = panel ? `detached:${panel}` : 'main';
      log(`window renderer gone (${key}): ${details.reason} (${details.exitCode})`);
      if (!appClosing && !win.isDestroyed() && details.reason !== 'clean-exit') {
        const decision = reloadGuard.record(key);
        if (!decision.allow) {
          log(`suppressed auto-reload loop for ${key} (${decision.attempt} crashes in 60s)`);
          return;
        }
        setTimeout(() => {
          if (!appClosing && !win.isDestroyed()) win.reload();
        }, decision.delayMs);
      }
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (event, url) => {
      try {
        if (isDev) {
          if (new URL(url).origin !== new URL(devServerUrl).origin) event.preventDefault();
        } else {
          const target = url.startsWith('file:') ? path.normalize(fileURLToPath(url)) : '';
          if (target !== path.normalize(rendererIndex)) event.preventDefault();
        }
      } catch {
        event.preventDefault();
      }
    });
    let fellBack = false;
    wc.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      log(`renderer load failed (${code} ${desc}) for ${url}`);
      if (isDev && !fellBack && existsSync(rendererIndex)) {
        fellBack = true;
        void win.loadFile(rendererIndex);
      }
    });

    const hash = panel ? `detached=${panel}` : '';
    if (isDev) void win.loadURL(hash ? `${devServerUrl}#${hash}` : devServerUrl);
    else void (hash ? win.loadFile(rendererIndex, { hash }) : win.loadFile(rendererIndex));
    if (isDev && process.env['WORKBENCH_DEVTOOLS'] === '1') wc.openDevTools({ mode: 'detach' });

    if (!panel) {
      // The workbench window owns its panel windows: closing it closes them (and they reopen next start).
      win.on('close', () => {
        appClosing = true;
        saveDetachedMemory();
        for (const w of detachedWindows.values()) if (!w.isDestroyed()) w.close();
      });
    }
    win.on('focus', () => profileSync?.onWindowFocus());
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null;
    });
    return win;
  };

  // ------------------------------------------------------------ shutdown

  let cleanupStarted = false;
  // MCP for every T3 environment: local registration, server install + reverse tunnel to the RPC port.
  const mcpConnector = new McpConnector({
    rpcPort: store.getConfig().t3Code.mcpPort || DEFAULT_WORKBENCH_RPC_PORT,
    remotePort: DEFAULT_WORKBENCH_RPC_PORT,
    userDataDir: app.getPath('userData'),
    bundleCandidates: [
      path.join(appRoot, 'mcp', 'workbench-mcp.mjs'),
      path.join(app.getAppPath(), 'mcp', 'workbench-mcp.mjs'),
      path.resolve(appRoot, '..', '..', 'packages', 'mcp-server', 'dist', 'workbench-mcp.mjs'),
    ],
    execPath: process.execPath,
    listEnvironments: () => listSshEnvironments(),
    log,
    onRemoteToken: (_id, token) => rpcTokens.add(token),
  });

  // Self-update from the user's server (see updater.ts / boot.mjs).
  const updater = new Updater({
    currentVersion: appVersion(),
    enabled: app.isPackaged && process.platform === 'win32',
    updatesDir: path.join(app.getPath('userData'), 'updates'),
    runningRoot: appRoot,
    listEnvironments: () => listSshEnvironments(),
    onChange: (state) => send(IPC_CHANNELS.UPDATE_EVENT, state),
    log,
  });
  handle(IPC_CHANNELS.UPDATE_GET, () => updater.state());
  handle(IPC_CHANNELS.UPDATE_CHECK, () => updater.check(true));
  const previewOriginState = () => {
    const active = previewOrigin.previewOriginStatus();
    return {
      origin: process.env['WB_PREVIEW_ORIGIN'] || previewOrigin.readPreviewOriginSetting(app.getPath('userData')),
      activeOrigin: active.active ? active.origin : '',
    };
  };
  handle(IPC_CHANNELS.PREVIEW_ORIGIN_GET, () => previewOriginState());
  handle(IPC_CHANNELS.PREVIEW_ORIGIN_SET, (origin: unknown) => {
    previewOrigin.writePreviewOriginSetting(app.getPath('userData'), String(origin ?? ''));
    log(`preview origin set: ${previewOrigin.readPreviewOriginSetting(app.getPath('userData')) || '(off)'}`);
    return previewOriginState();
  });
  handle(IPC_CHANNELS.APP_RELAUNCH, () => {
    setTimeout(() => {
      app.relaunch();
      app.quit();
    }, 300);
  });
  let restartingForUpdate = false;
  handle(IPC_CHANNELS.UPDATE_RESTART, () => {
    if (restartingForUpdate) return;
    restartingForUpdate = true;
    log('restart for update requested');
    // The window shows the install animation first; shutdown is async, so it keeps animating
    // (never "Keine Rückmeldung") until the new version's window replaces it.
    updater.markRestarting();
    setTimeout(() => {
      app.relaunch();
      app.quit();
    }, 1200);
  });

  // ---- supervised services (registration order = start order; stopped in reverse) ----
  supervisor.register({ name: 'dev-server', stop: () => dev.dispose(), stopSync: () => dev.stopSync() });
  supervisor.register({
    name: 'rpc',
    start: async () => {
      try {
        await rpc.start();
      } catch (err) {
        log((err as Error).message);
        throw err;
      }
    },
    stop: () => rpc.stop(),
  });
  supervisor.register({ name: 't3-bridge', stop: () => t3.dispose(), stopSync: () => t3.killSync() });
  supervisor.register({ name: 't3-sync', stop: () => t3sync.dispose() });
  supervisor.register({ name: 't3-embed', stop: () => t3embed.dispose() });
  supervisor.register({ name: 'remote-mirror', stop: () => stopMirror(), stopSync: () => {
    remoteActivity?.stop();
    mirror?.stop();
  } });
  supervisor.register({ name: 'adb-stream', stop: () => stopAdbStream() });
  supervisor.register({ name: 'versions', stop: () => versions.dispose() });
  supervisor.register({ name: 'mcp-connector', stop: () => mcpConnector.dispose(), stopSync: () => mcpConnector.dispose() });
  supervisor.register({ name: 'updater', stop: () => updater.dispose() });
  supervisor.register({ name: 'profile-sync', stop: () => profileSync?.dispose() });
  supervisor.register({ name: 'native-dock', stop: () => nativeDock?.dispose(), stopSync: () => nativeDock?.dispose() });

  let cleanupDone = false;
  const cleanup = async (): Promise<void> => {
    chatTerms.disposeAll();
    await supervisor.stopAll(8000);
    if (logTimer) clearTimeout(logTimer);
    if (mcpTimer) clearTimeout(mcpTimer);
    store.flush();
  };
  app.on('before-quit', (event) => {
    if (cleanupDone) return;
    event.preventDefault();
    if (cleanupStarted) return;
    cleanupStarted = true;
    void cleanup().finally(() => {
      cleanupDone = true;
      app.quit();
    });
  });
  // Last line of defence: never leave dev servers / agent CLIs running.
  process.on('exit', () => {
    chatTerms.disposeAll();
    supervisor.stopAllSync();
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => app.quit());
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // --------------------------------------------------------------- start

  await app.whenReady();
  for (const p of ['persist:wb-desktop', 'persist:wb-mobile', 'persist:wb-compare']) previewOrigin.trustAliasCert(electronSession.fromPartition(p));
  for (const p of ['persist:wb-desktop', 'persist:wb-mobile']) previewOrigin.redirectLiveToAlias(electronSession.fromPartition(p));
  const lastProject = store.loadUserConfig();
  setLanguage(store.getConfig().language);
  // Show the window right away: never block Electron startup on SSH discovery or mirror sync.
  await startRpc();
  t3sync.start();
  mainWindow = createMainWindow();
  mainWindow.webContents.once('did-finish-load', () => {
    perf.mark('startup', Date.now() - bootStartedAt);
    markBootOk();
  });
  t3embed.start();
  mcpConnector.start();
  updater.start();
  for (const panel of detachedMemory.open) detachPanel(panel);

  // Restore last project and remote catalog asynchronously while the UI is already visible.
  startupRestoreInProgress = Boolean(lastProject);
  const remoteInitPromise = Promise.race([refreshRemoteProjects().catch(() => false), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
  void (async () => {
    try {
      if (lastProject) {
        const isMirrored = isInsideDir(lastProject, mirrorBase);
        if (isMirrored) await remoteInitPromise;
        await openProject(lastProject).catch((err) => log('could not reopen last project:', (err as Error).message));
      }
    } finally {
      startupRestoreInProgress = false;
      profileSync?.start();
    }
    await remoteInitPromise;
    await refreshCatalog().catch((err) => log('catalog refresh failed:', (err as Error).message));
  })();

  const REMOTE_RUNS_PY = [
    'import sqlite3, os, datetime',
    "f = os.path.expanduser('~/.t3/userdata/statev2.sqlite')",
    'n = 0',
    'if os.path.exists(f):',
    '    c = sqlite3.connect("file:" + f + "?mode=ro", uri=True, timeout=3)',
    '    since = (datetime.datetime.utcnow() - datetime.timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%S")',
    '    n = c.execute("SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE status=\'running\' AND requested_at > ?", (since,)).fetchone()[0]',
    'print(n)',
  ].join('\n');
  const lidGuard = new LidGuard({
    localRuns: () => t3sync.runningRuns(),
    remoteRuns: async () => {
      const counts = await Promise.all(
        sshEnvCache.map((env) => runRemotePython(env, REMOTE_RUNS_PY, [], 15_000).then((o) => Number(o.trim()) || 0).catch(() => 0)),
      );
      return counts.reduce((a, b) => a + b, 0);
    },
    log,
  });
  lidGuard.start();
  process.on('exit', () => lidGuard.dispose());
  log(t3sync.isAvailable() ? 'T3 Code sync active' : 'T3 Code not found – local chat transport');
  const pollRemoteProjects = async (): Promise<void> => {
    if (await refreshRemoteProjects()) await refreshCatalog().catch(() => undefined);
  };
  setInterval(() => void pollRemoteProjects(), 180_000).unref?.();
  // Keep the device clean: mirrors of server projects not opened for N days are removed (re-created on open).
  const cleanupMirrors = async (): Promise<void> => {
    const days = store.getConfig().mirrorCleanupDays ?? 14;
    if (!days || days <= 0) return;
    const cutoff = Date.now() - days * 86_400_000;
    const current = path.resolve(store.getConfig().projectPath ?? '').toLowerCase();
    const envDirs = await fs.readdir(mirrorBase, { withFileTypes: true }).catch(() => []);
    for (const envDir of envDirs) {
      if (!envDir.isDirectory()) continue;
      const base = path.join(mirrorBase, envDir.name);
      for (const d of await fs.readdir(base, { withFileTypes: true }).catch(() => [])) {
        if (!d.isDirectory()) continue;
        const dir = path.join(base, d.name);
        if (path.resolve(dir).toLowerCase() === current) continue;
        let last = 0;
        for (const f of [dir, `${dir}.wb-mirror-state.json`, `${dir}.wb-remote.json`]) {
          last = Math.max(last, await fs.stat(f).then((st) => st.mtimeMs).catch(() => 0));
        }
        if (last > cutoff) continue;
        log(`removing unused mirror ${dir}`);
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        await fs.rm(`${dir}.wb-mirror-state.json`, { force: true }).catch(() => undefined);
        await fs.rm(`${dir}.wb-remote.json`, { force: true }).catch(() => undefined);
      }
    }
  };
  setTimeout(() => void cleanupMirrors(), 30_000).unref?.();
  setInterval(() => void cleanupMirrors(), 6 * 3_600_000).unref?.();
  app.on('activate', () => {
    if (!mainWindow) mainWindow = createMainWindow();
  });
  syncAdbWatch();
}

