import type { DetectedAppTarget, DevServerLogEntry, DevServerState, FrameworkKind, WaitForReloadResult } from '@visual-workbench/core';

/** Where the desktop panel should point for this app. */
export type PreviewTarget =
  | { kind: 'url'; url: string }
  | { kind: 'native-window'; processName?: string; windowTitle?: string };

/** Where the mobile panel should point for this app. */
export type MobileTarget =
  | { kind: 'url'; url: string }
  | { kind: 'adb'; packageName?: string; activity?: string };

/** How a reload was detected. */
export type ReloadSource = 'log' | 'file-watcher' | 'manual' | 'restart';

export interface ReloadEvent {
  framework: FrameworkKind;
  source: ReloadSource;
  /** Time between the triggering change (or manual trigger) and reload completion. */
  durationMs: number;
  completedAt: string;
  /** Log line that signalled completion (if any). */
  signal?: string;
  /** Set when the reload failed (compile error etc.). */
  errorMessage?: string;
}

export interface DevSession {
  pid: number | null;
  command: string;
  cwd: string;
  framework: FrameworkKind;
  stop(): Promise<void>;
}

/** Framework-independent strategy for forcing a reload. */
export type ManualReloadStrategy =
  /** Write `r` + newline to the dev server's stdin (Flutter, Metro). */
  | 'stdin-r'
  /** Restart the process (plain scripts without hot reload). */
  | 'restart'
  /** Only emit a reload notification; the preview webviews reload themselves. */
  | 'notify';

export interface ProjectDetection {
  framework: FrameworkKind;
  /** Human-readable explanation, e.g. "package.json depends on vite". */
  reason: string;
  packageManager: PackageManager;
  devCommand: string | null;
  desktopUrl: string | null;
  mobileUrl: string | null;
  /** Android application id (Expo / Flutter), when known. */
  androidPackage?: string;
  /** Native window hint (native-windows / flutter windows). */
  nativeWindow?: { processName?: string; windowTitle?: string };
  /** All detected apps/websites/targets inside this project or monorepo. */
  targets?: DetectedAppTarget[];
}

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface StartDevOptions {
  projectPath: string;
  /** Optional subdirectory cwd when starting a specific monorepo sub-app target. */
  cwd?: string;
  framework?: FrameworkKind;
  /** Override for the dev command (otherwise taken from detection). */
  command?: string;
  desktopUrl?: string;
  mobileUrl?: string;
  env?: Record<string, string | undefined>;
}

/** Contract from docs/05: every target framework implements this. */
export interface AppAdapter {
  /** e.g. "vite-web", "expo", "flutter", "tauri", "native-windows". */
  readonly id: string;
  readonly framework: FrameworkKind;
  detect(projectPath: string): Promise<boolean>;
  startDev(projectPath: string, options?: Omit<StartDevOptions, 'projectPath'>): Promise<DevSession>;
  /** Returns an unsubscribe function. */
  onReloadComplete(cb: (info: ReloadEvent) => void): () => void;
  getDesktopTarget(): PreviewTarget | null;
  getMobileTarget(): MobileTarget | null;
  triggerManualReload(): Promise<void>;
  waitForReload(timeoutMs?: number): Promise<WaitForReloadResult>;
  stopDev(): Promise<void>;
}

export interface DevServerManagerEvents {
  log: [DevServerLogEntry];
  state: [DevServerState];
  reload: [ReloadEvent];
  'native-change': [{ file: string }];
}
