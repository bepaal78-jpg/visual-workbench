/**
 * Renderer-side contract of the preload bridge exposed on `window.workbench`.
 *
 * The Electron preload script (src/preload) must expose an object that
 * satisfies `WorkbenchApi` via `contextBridge.exposeInMainWorld('workbench', …)`.
 * Every method maps 1:1 to an `IPC_CHANNELS` entry from `@visual-workbench/core`.
 *
 * When the renderer runs outside Electron (plain `vite` dev server in a
 * browser), `getWorkbenchApi()` falls back to an in-memory mock so the UI is
 * fully clickable for design work.
 */
import type {
  AdbDeviceInfo,
  BuildToolsStatus,
  PhoneInstallStatus,
  CaptureResult,
  ChatMessage,
  DevServerLogEntry,
  DevServerState,
  InspectResult,
  InteractPayload,
  KnownProjectEntry,
  SurfaceType,
  UIAnnotation,
  WorkbenchConfig,
  WorkbenchStateSnapshot,
  Whiteboard,
  ChatTermEvent,
  ChatTermInfo,
  ChatToolDetection,
  ServerDirListing,
  ServerTestResult,
  WorkbenchServer,
  WorkbenchServerInput,
  ServerPickFolderRequest,
} from '@visual-workbench/core';
import type { AiActivityView, ChatEvent, WhiteboardEvent, WhiteboardInfo, NativeDockBounds, NativeDockView, PerfSnapshot, T3EmbedState, T3SyncState, T3ThreadSummary } from '../../preload/api';

export type { BuildToolsStatus, PhoneInstallStatus, T3EmbedState, T3SyncState, T3ThreadSummary };
import { createMockWorkbenchApi } from '../lib/mockWorkbench';

export type AdbCommandAction =
  | 'back'
  | 'home'
  | 'recents'
  | 'power'
  | 'rotate'
  | 'portrait'
  | 'landscape'
  | 'dark_mode'
  | 'light_mode'
  | 'toggle_dark_mode';

/** Panels that can live in their own window. */
export interface WorkbenchUiContext {
  layout: string;
  view: string;
  hiddenPanels: string[];
  interactionMode: string;
}

export interface VersionView {
  active: { id: string; name: string; url: string } | null;
  compare: { id: string; name: string; url: string } | null;
}

export type DetachablePanel = 'chat' | 'desktop' | 'mobile';

/** Another version/page of the open project (sibling folder, older build, extra HTML page). */
export interface ProjectVersion {
  id: string;
  /** Display name, e.g. "acme-website-new". */
  name: string;
  /** Where it lives, e.g. "/home/dev/projects/acme-website-new/dist" or a local path. */
  location: string;
  /** version = same project, other version · page = other HTML page in this project · related = other project with a similar name */
  group: 'version' | 'page' | 'related';
  /** static = can be shown right away · project = needs its own dev server (opens as project). */
  kind: 'static' | 'project';
  remote: boolean;
  /** Last change (ms since epoch), 0 if unknown. */
  modifiedAt: number;
  /** Folder of the project that can be opened (kind 'project'). */
  projectPath?: string;
  /** Short hint, e.g. "dist/" or "Next.js – startet eigenen Dev-Server". */
  detail?: string;
}

export interface ProjectVersionList {
  current: { name: string; location: string; originalName?: string } | null;
  versions: ProjectVersion[];
  error?: string;
}

export type OpenVersionResult =
  | { ok: true; kind: 'static'; url: string; name: string }
  | { ok: true; kind: 'project'; name: string }
  | { ok: false; error: string };

export type AdbStreamEvent =
  | { type: 'size'; serial: string; width: number; height: number }
  | { type: 'packet'; serial: string; data: Uint8Array; key: boolean; pts: number }
  | { type: 'end'; serial: string; error: string | null };

export interface AdbDeployResult {
  ok: boolean;
  detail: string;
  serial?: string;
  address?: string;
  model?: string;
  pending?: boolean;
  apkPath?: string;
  apks?: string[];
  url?: string;
}

export type NewAnnotationInput = Omit<UIAnnotation, 'id' | 'createdAt' | 'updatedAt'>;

export interface SendChatPayload {
  content: string;
  model?: string;
  reasoning?: string;
  annotationIds?: string[];
  attachAnnotationIds?: string[];
}

export interface T3ConnectionStatus {
  connected: boolean;
  projectTitle: string;
  mcpPort: number;
  detail?: string;
}

export interface WorkbenchApi {
  // State & config
  getState(): Promise<WorkbenchStateSnapshot>;
  onStateChanged(cb: (state: WorkbenchStateSnapshot) => void): () => void;
  updateConfig(patch: Partial<WorkbenchConfig>): Promise<WorkbenchStateSnapshot>;

  // Project
  pickProjectFolder(): Promise<string | null>;
  openProject(projectPath: string): Promise<WorkbenchStateSnapshot>;
  createProject(input: {
    name: string;
    parentDir?: string;
    template?: 'web-html' | 'vite-react' | 'empty';
  }): Promise<WorkbenchStateSnapshot>;
  refreshProjectCatalog(): Promise<KnownProjectEntry[]>;
  selectTarget(targetId: string): Promise<WorkbenchStateSnapshot>;

  // Dev server
  startDev(): Promise<DevServerState | WorkbenchStateSnapshot>;
  stopDev(): Promise<DevServerState | WorkbenchStateSnapshot>;
  restartDev(): Promise<DevServerState | WorkbenchStateSnapshot>;
  getLogs(): Promise<DevServerLogEntry[]>;
  onLogEvent(cb: (entry: DevServerLogEntry) => void): () => void;

  // Preview surfaces
  capturePreview(surface: SurfaceType, includeAnnotations?: boolean): Promise<CaptureResult>;
  inspectPreview(surface: SurfaceType): Promise<InspectResult>;
  interactPreview(payload: InteractPayload): Promise<{ ok: boolean; detail?: string }>;
  navigatePreview(surface: SurfaceType, url: string): Promise<void | { ok: boolean; detail?: string }>;

  // Annotations
  addAnnotation(input: NewAnnotationInput): Promise<UIAnnotation>;
  updateAnnotation(id: string, patch: Partial<UIAnnotation>): Promise<UIAnnotation | null>;
  deleteAnnotation(id: string): Promise<boolean | void>;
  clearResolvedAnnotations(): Promise<number | void>;

  // ADB (optional USB / wireless Android device)
  refreshAdb(): Promise<AdbDeviceInfo[]>;
  selectAdbDevice(serial: string | null): Promise<WorkbenchStateSnapshot>;
  sendAdbCommand(action: AdbCommandAction): Promise<{ ok: boolean; detail?: string }>;
  /** Phone deploy (optional: browser mock / older bridges lack it). */
  adbOpenOnDevice?(input?: { url?: string }): Promise<AdbDeployResult>;
  adbInstallApk?(input?: { apkPath?: string }): Promise<AdbDeployResult>;
  adbConnect?(input: {
    address?: string;
    pairAddress?: string;
    pairCode?: string;
    mode?: 'manual' | 'qr-pair' | 'reconnect' | 'mdns-scan';
    service?: string;
    password?: string;
  }): Promise<AdbDeployResult>;

  // T3 Code chat
  getChatHistory(): Promise<ChatMessage[]>;
  sendChatMessage(payload: SendChatPayload): Promise<ChatMessage>;
  newChatThread(): Promise<ChatMessage[]>;
  onChatEvent(cb: (event: ChatEvent | ChatMessage) => void): () => void;
  checkT3Connection(): Promise<T3ConnectionStatus>;
  /** Live mirror of T3 Code projects/threads (optional: older bridges lack it). */
  getT3Sync?(): Promise<T3SyncState>;
  onT3SyncChanged?(cb: (state: T3SyncState) => void): () => void;
  selectChatThread?(threadId: string | null): Promise<ChatMessage[]>;

  /** Embedded real T3 Code UI (optional: browser mock / older bridges lack it). */
  getT3Embed?(): Promise<T3EmbedState>;
  onT3EmbedChanged?(cb: (state: T3EmbedState) => void): () => void;
  retryT3Embed?(): Promise<T3EmbedState>;
  onT3EmbedShortcut?(cb: (combo: string) => void): () => void;
  startAdbStream?(serial: string): Promise<{ ok: boolean; error?: string }>;
  stopAdbStream?(): Promise<void>;
  onAdbStream?(cb: (event: AdbStreamEvent) => void): () => void;

  /** Other versions/pages of the open project (cached; `refresh` rescans). */
  listVersions?(refresh?: boolean): Promise<ProjectVersionList>;
  /** Makes a version viewable: static ones get a local URL, project ones are opened as project. */
  openVersion?(id: string): Promise<OpenVersionResult>;
  makeVersionLive?(id: string): Promise<OpenVersionResult>;
  /** Own name for a version ('__current__' = the live project); empty = original name. */
  renameVersion?(id: string, name: string): Promise<boolean>;
  openVersionDirect?(id: string): Promise<OpenVersionResult>;
  /** Moves a panel into its own window / back into the workbench window. */
  detachPanel?(panel: DetachablePanel): Promise<void>;
  attachPanel?(panel: DetachablePanel): Promise<void>;
  getDetachedPanels?(): Promise<DetachablePanel[]>;
  onDetachedPanels?(cb: (panels: DetachablePanel[]) => void): () => void;
  /** The previews' version view (shared by all windows and the AI via MCP). */
  reportVersionView?(view: VersionView): Promise<void>;
  onVersionView?(cb: (view: VersionView) => void): () => void;
  /** What the user sees in the main window (layout, hidden panels, mode) – for the AI. */
  reportUiContext?(ctx: WorkbenchUiContext): Promise<void>;
  /** The AI needs a preview that is hidden: show it. */
  onShowSurface?(cb: (surface: SurfaceType) => void): () => void;

  /** Switches to the project of the open chat (after a „Chat gehört zu …“ hint). */
  applyProjectFollow?(): Promise<WorkbenchStateSnapshot>;
  /** Puts markings (+ crops/screenshots) into the chat that is open in the T3 panel and sends it. */
  sendAnnotationsToOpenChat?(input: { annotationIds?: string[]; extraText?: string; submit?: boolean }): Promise<{ ok: boolean; sent: number; detail: string }>;

  /** Self-update from the user's server. */
  getUpdateState?(): Promise<AppUpdateState>;
  onUpdateState?(cb: (state: AppUpdateState) => void): () => void;
  checkForUpdates?(): Promise<AppUpdateState>;
  restartToUpdate?(): Promise<void>;
  getPreviewOrigin?(): Promise<{ origin: string; activeOrigin: string }>;
  setPreviewOrigin?(origin: string): Promise<{ origin: string; activeOrigin: string }>;
  relaunchApp?(): Promise<void>;

  /** Where the AI works right now (T3 database, no tokens) + step thumbnails. */
  getAiActivity?(): Promise<AiActivityView & { thumbs?: Record<string, string> }>;
  onAiActivity?(cb: (info: AiActivityView) => void): () => void;
  onAiStepThumb?(cb: (thumb: { id: string; dataUrl: string }) => void): () => void;
  onPreviewFreeze?(cb: (ev: { surface: 'desktop' | 'mobile'; dataUrl: string | null }) => void): () => void;
  onPreviewRemount?(cb: (ev: { surface: 'desktop' | 'mobile' | null; reason: string }) => void): () => void;
  phoneInstall?(input?: { build?: boolean; waitMs?: number; cancel?: boolean; status?: boolean; installTools?: boolean }): Promise<PhoneInstallStatus>;
  onPhoneInstall?(cb: (s: PhoneInstallStatus) => void): () => void;
  /** What is missing to build Android apps on this PC; 'install' gets everything. */
  buildTools?(action?: 'status' | 'install' | 'cancel'): Promise<BuildToolsStatus>;
  onBuildTools?(cb: (s: BuildToolsStatus) => void): () => void;
  /** Leistungs-Wächter. */
  getPerf?(): Promise<PerfSnapshot>;
  /** Native app docked into the desktop preview (Windows). */
  getNativeDock?(): Promise<NativeDockView>;
  onNativeDock?(cb: (state: NativeDockView) => void): () => void;
  setNativeDockBounds?(bounds: NativeDockBounds | null): Promise<void>;
  nativeDockAction?(action: 'release' | 'redock'): Promise<NativeDockView>;
  /** Whiteboard of the open project (null = no project). */
  getWhiteboard?(slot?: 'collab' | 'ai'): Promise<WhiteboardInfo | null>;
  saveWhiteboard?(key: string, board: Whiteboard): Promise<Whiteboard>;
  onWhiteboard?(cb: (event: WhiteboardEvent) => void): () => void;
  /** Terminal chat tools (Claude Code, Codex, … as CLI in the chat panel). Optional: older preloads lack them. */
  detectChatTools?(refresh?: boolean): Promise<ChatToolDetection>;
  openChatTerm?(input: { toolId: string; cols: number; rows: number; restart?: boolean }): Promise<ChatTermInfo>;
  writeChatTerm?(id: string, data: string): Promise<void>;
  resizeChatTerm?(id: string, cols: number, rows: number): Promise<void>;
  focusChatTerm?(id: string | null): Promise<void>;
  killChatTerm?(id: string): Promise<void>;
  onChatTerm?(cb: (event: ChatTermEvent) => void): () => void;
  listServers?(): Promise<WorkbenchServer[]>;
  saveServer?(input: WorkbenchServerInput): Promise<WorkbenchServer>;
  removeServer?(id: string): Promise<void>;
  testServer?(input: WorkbenchServerInput | string): Promise<ServerTestResult>;
  listServerDirs?(id: string, dir: string): Promise<ServerDirListing>;
  openServerFolder?(id: string, dir: string): Promise<{ ok: boolean; detail?: string }>;
  onServerPickFolder?(cb: (req: ServerPickFolderRequest) => void): () => void;
}

export type { AiActivityView, AiActivityStepView, NativeDockBounds, NativeDockView, PerfSnapshot } from '../../preload/api';

export interface AppUpdateState {
  status: 'off' | 'idle' | 'checking' | 'downloading' | 'installing' | 'ready' | 'restarting' | 'uptodate' | 'error';
  current: string;
  latest?: string;
  message: string;
  checkedAt?: string;
  progress?: number;
  updatedFrom?: string;
}

declare global {
  interface Window {
    workbench?: WorkbenchApi;
  }
}

/** True when the real Electron preload bridge is present. */
export function isWorkbenchBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.workbench !== 'undefined';
}

let cachedApi: WorkbenchApi | null = null;

/**
 * Returns the preload bridge, or a safe in-memory mock when the renderer is
 * opened in a regular browser (e.g. `vite` dev server without Electron).
 */
export function getWorkbenchApi(): WorkbenchApi {
  if (cachedApi) return cachedApi;
  const resolved =
    isWorkbenchBridgeAvailable() && window.workbench ? window.workbench : createMockWorkbenchApi();
  cachedApi = resolved;
  return resolved;
}
