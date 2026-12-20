/**
 * Wires NativeDock (nativeDock.ts) into the Workbench: which window hosts the desktop panel, when to
 * search for the app window, and the IPC the renderer uses to report the panel rectangle.
 *
 * Only additive IPC channels (workbench:native-dock:*); nothing existing changes.
 */
import type { DevServerState, FrameworkKind, WorkbenchConfig } from '@visual-workbench/core';
import { writeFileSync } from 'node:fs';
import { NativeDock, nativeScale, type DockBounds, type NativeDockState } from './nativeDock.js';

/** Frameworks whose real UI is a native window, not a web page. */
const NATIVE_FRAMEWORKS: ReadonlySet<FrameworkKind> = new Set<FrameworkKind>(['electron', 'tauri', 'native-windows']);

export function wantsNativeDock(
  config: Pick<WorkbenchConfig, 'desktopPreviewMode'>,
  dev: Pick<DevServerState, 'framework' | 'desktopUrl'> & { command?: string | null; remote?: boolean },
  platform: string = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  if (config.desktopPreviewMode === 'web') return false;
  if (dev.remote && dev.framework !== 'electron') return false;
  if (dev.framework === 'tauri') {
    const cmd = (dev.command ?? '').trim();
    // Web dev scripts (e.g. `pnpm run dev` -> Next/Vite) serve only a URL, never a Tauri window.
    if (dev.desktopUrl && (!cmd || !/\btauri\b/i.test(cmd))) return false;
    return true;
  }
  if (NATIVE_FRAMEWORKS.has(dev.framework)) return true;
  // Flutter without a web URL = flutter run -d windows.
  return dev.framework === 'flutter' && !dev.desktopUrl;
}

export interface NativeDockServiceDeps {
  electron: Pick<typeof import('electron'), 'BrowserWindow' | 'screen'>;
  /** Registers an IPC handler that only answers Workbench windows. */
  handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>): void;
  /** Same, but the handler also receives the sender (to know which window hosts the panel). */
  handleWithSender<A extends unknown[], R>(channel: string, fn: (sender: Electron.WebContents, ...args: A) => R | Promise<R>): void;
  channels: { get: string; event: string; bounds: string; action: string };
  /** File the app's render scale is written to (for the wb-electron runner). */
  scaleFile?: string;
  /** File with the pid of the docked app (the wb-electron hook keeps the window off-screen until then). */
  dockFile?: string;
  getConfig(): WorkbenchConfig;
  getDevState(): DevServerState;
  getDevPid(): number | null;
  getActiveTarget?(): { devCommand?: string | null; defaultUrl?: string | null } | null;
  isRemote?(): boolean;
  /** Host until a panel reports its rectangle (the main Workbench window). */
  defaultHost(): Electron.BrowserWindow | null;
  send(channel: string, payload: unknown): void;
  log(...args: unknown[]): void;
}

export class NativeDockService {
  readonly dock: NativeDock;
  /** Window whose renderer last reported the panel rectangle (main window or a detached desktop panel). */
  private hostWindow: Electron.BrowserWindow | null = null;
  private readonly watched = new WeakSet<Electron.BrowserWindow>();

  constructor(private readonly deps: NativeDockServiceDeps) {
    const isRunning = (): boolean => {
      const s = deps.getDevState().status;
      return s === 'running' || s === 'starting' || s === 'reloading';
    };
    this.dock = new NativeDock({
      rootPid: () => (isRunning() ? deps.getDevPid() : null),
      wanted: () => {
        const config = deps.getConfig();
        const dev = deps.getDevState();
        const target = deps.getActiveTarget?.() ?? null;
        // Before the first start the dev state knows no framework yet: use the project's.
        const framework = dev.framework && dev.framework !== 'unknown' ? dev.framework : config.framework;
        return wantsNativeDock(config, {
          framework,
          desktopUrl: dev.desktopUrl ?? config.desktopUrl ?? target?.defaultUrl ?? null,
          command: dev.command || config.devCommand || target?.devCommand || null,
          remote: deps.isRemote?.() ?? false,
        });
      },
      host: () => this.hostInfo(),
      onState: (state) => deps.send(deps.channels.event, state),
      onDocked: (pid) => {
        if (!deps.dockFile) return;
        try {
          writeFileSync(deps.dockFile, JSON.stringify({ pid }));
        } catch (err) {
          deps.log('native dock file write failed:', (err as Error).message);
        }
      },
      log: deps.log,
    });

    deps.handle(deps.channels.get, () => this.dock.getState());
    deps.handleWithSender(deps.channels.bounds, (sender, bounds: DockBounds | null) => {
      const win = deps.electron.BrowserWindow.fromWebContents(sender);
      if (win && win !== this.hostWindow) this.setHost(win);
      const b = sanitize(bounds);
      this.dock.setBounds(b);
      if (b) this.writeScale(nativeScale(b));
    });
    deps.handle(deps.channels.action, (action: 'release' | 'redock') => (action === 'release' ? this.dock.release() : this.dock.redock()));
  }

  getState(): NativeDockState {
    return this.dock.getState();
  }

  private lastScale: string | null = null;
  /** The scale the app runs at (read by the wb-electron runner at every app start). */
  private writeScale(scale: number | null): void {
    const file = this.deps.scaleFile;
    if (!file) return;
    const json = JSON.stringify({ scale });
    if (json === this.lastScale) return;
    this.lastScale = json;
    try {
      writeFileSync(file, json);
    } catch (err) {
      this.deps.log('native scale write failed:', (err as Error).message);
    }
  }

  /** Call after dev-server state, project or config changes. */
  refresh(): void {
    this.dock.refresh();
    // The 'starting' event comes before the process exists: look again once it has a pid.
    if (this.pidTimer) return;
    const s = this.deps.getDevState().status;
    if ((s === 'starting' || s === 'running' || s === 'reloading') && !this.deps.getDevPid() && this.pidRetries < 40) {
      this.pidRetries++;
      this.pidTimer = setTimeout(() => {
        this.pidTimer = null;
        this.refresh();
      }, 250);
      this.pidTimer.unref?.();
    } else if (this.deps.getDevPid() || !(s === 'starting' || s === 'running' || s === 'reloading')) {
      this.pidRetries = 0;
    }
  }

  private pidTimer: NodeJS.Timeout | null = null;
  private pidRetries = 0;

  dispose(): void {
    if (this.pidTimer) clearTimeout(this.pidTimer);
    this.pidTimer = null;
    this.dock.dispose();
  }

  private setHost(win: Electron.BrowserWindow): void {
    // A different host window: the app has to move into it (child mode) – undock + redock does that.
    const hadOther = this.hostWindow && !this.hostWindow.isDestroyed();
    this.hostWindow = win;
    if (!this.watched.has(win)) {
      this.watched.add(win);
      const moved = (): void => {
        if (this.hostWindow === win) this.dock.hostMoved();
      };
      win.on('move', moved);
      win.on('resize', moved);
      win.on('closed', () => {
        if (this.hostWindow === win) {
          this.hostWindow = null;
          this.dock.setBounds(null);
        }
      });
    }
    if (hadOther) this.dock.hostChanged();
  }

  private hostInfo(): { hwnd: number; clientScreenX: number; clientScreenY: number; scale: number } | null {
    let win = this.hostWindow;
    if (!win || win.isDestroyed()) {
      win = this.deps.defaultHost();
      if (!win || win.isDestroyed()) return null;
      this.setHost(win);
    }
    try {
      const handle = win.getNativeWindowHandle();
      const hwnd = Number(handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0)));
      const content = win.getContentBounds();
      const pt = this.deps.electron.screen.dipToScreenPoint({ x: content.x, y: content.y });
      const scale = this.deps.electron.screen.getDisplayMatching(content).scaleFactor || 1;
      return { hwnd, clientScreenX: Math.round(pt.x), clientScreenY: Math.round(pt.y), scale };
    } catch (err) {
      this.deps.log('native dock host lookup failed:', (err as Error).message);
      return null;
    }
  }
}

function sanitize(b: DockBounds | null | undefined): DockBounds | null {
  if (!b || typeof b !== 'object') return null;
  const n = (v: unknown, min: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(min, v) : min);
  const width = n(b.width, 0);
  const height = n(b.height, 0);
  if (width < 2 || height < 2) return null;
  return { x: n(b.x, -100_000), y: n(b.y, -100_000), width, height, dpr: Math.min(8, n(b.dpr, 0.25)) || 1, designWidth: Math.min(10_000, n(b.designWidth, 0)) };
}
