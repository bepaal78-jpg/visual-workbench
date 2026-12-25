/**
 * Type contract of `window.workbench` (exposed by preload/index.ts).
 * Pure types – safe to `import type` from the renderer:
 *   import type { WorkbenchApi } from '../preload/api';
 */
import type {
  AdbDeviceInfo,
  BuildToolsStatus,
  PhoneInstallStatus,
  ServiceStatusInfo,
  AnnotationAuthor,
  AnnotationKind,
  AnnotationStatus,
  CaptureResult,
  ChatMessage,
  DevServerLogEntry,
  DevServerState,
  DomInspectContext,
  InspectResult,
  InteractPayload,
  KnownProjectEntry,
  NormalizedRect,
  SurfaceType,
  UIAnnotation,
  WorkbenchConfig,
  WorkbenchStateSnapshot,
  WbBoardSlot,
  Whiteboard,
  ChatTermEvent,
  ChatTermInfo,
  ChatToolDetection,
  WorkbenchServer,
  WorkbenchServerInput,
  ServerTestResult,
  ServerDirListing,
  ServerPickFolderRequest,
} from '@visual-workbench/core' with { 'resolution-mode': 'import' };

export type Unsubscribe = () => void;

export interface ActionResult {
  ok: boolean;
  detail?: string;
}

/** Patch for updateConfig – nested t3Code fields may be partial. */
export type WorkbenchConfigPatch = Partial<Omit<WorkbenchConfig, 't3Code'>> & {
  t3Code?: Partial<WorkbenchConfig['t3Code']>;
};

export interface AddAnnotationInput {
  surface: SurfaceType;
  rect: NormalizedRect;
  comment: string;
  author?: AnnotationAuthor;
  deviceLabel?: string;
  routeOrActivity?: string;
  domContext?: DomInspectContext;
  /** Cropped screenshot of the marked region (data:image/png;base64,...). */
  thumbnailDataUrl?: string;
  selectedForPrompt?: boolean;
  status?: AnnotationStatus;
  kind?: AnnotationKind;
  versionName?: string;
  linkedIds?: string[];
  anchor?: { selector: string; textPreview?: string; box?: { x: number; y: number; width: number; height: number } };
}

export type AnnotationPatch = Partial<
  Pick<UIAnnotation, 'comment' | 'kind' | 'status' | 'selectedForPrompt' | 'rect' | 'domContext' | 'thumbnailDataUrl' | 'routeOrActivity' | 'deviceLabel' | 'linkedIds' | 'resolutionNote'>
>;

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

export type ChatProvider = 'auto' | 'claude' | 'gemini' | 'codex';

export interface SendChatPayload {
  content: string;
  /** e.g. "claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-hydrogen", "gpt-6-luna". */
  model?: string;
  /** Reasoning effort / thought level (low | medium | high | xhigh | max | ultrathink). */
  reasoning?: string;
  provider?: ChatProvider;
  /** Explicit annotation ids; defaults to all annotations with selectedForPrompt=true. */
  attachAnnotationIds?: string[];
  /** Alias accepted from renderer callers. */
  annotationIds?: string[];
  /** Attach full screenshots of these surfaces (true = desktop + mobile). Default: surfaces of attached annotations. */
  attachScreenshots?: boolean | SurfaceType[];
}

export type ChatEvent =
  | { type: 'message'; message: ChatMessage }
  | { type: 'delta'; messageId: string; delta: string; content: string }
  | { type: 'status'; messageId: string; status: string }
  | { type: 'done'; message: ChatMessage }
  | { type: 'error'; messageId: string | null; error: string }
  /** Full history of the active T3 Code thread (replaces the list). */
  | { type: 'history'; threadId: string | null; messages: ChatMessage[] };

export interface T3ThreadSummary {
  threadId: string;
  title: string;
  /** T3 run status (idle, running, completed, failed, …); 'unknown' until the CLI reported it. */
  status: string;
  providerInstanceId: string;
  model: string;
  createdAt: string;
  updatedAt: string;
}

/** Live mirror of T3 Code: the project that owns the open folder and its threads. */
export interface T3SyncState {
  available: boolean;
  detail: string;
  projectId: string | null;
  projectTitle: string | null;
  threads: T3ThreadSummary[];
  /** null = new thread (created in T3 on the first message). */
  activeThreadId: string | null;
  activeThread: T3ThreadSummary | null;
  /** The active thread is running in T3 Code. */
  busy: boolean;
}

/**
 * The real T3 Code web UI embedded as the left half of the Workbench window
 * (`<webview partition="persist:wb-t3">`, paired once via `t3 pair`).
 */
export type T3EmbedPhase = 'unavailable' | 'connecting' | 'pairing' | 'ready' | 'offline' | 'error';

export interface T3EmbedState {
  phase: T3EmbedPhase;
  detail: string;
  /** Origin of the running T3 server, e.g. http://127.0.0.1:3773. */
  origin: string | null;
  /** URL the webview should load when it (re)mounts; null until paired. */
  url: string | null;
  partition: string;
  /** T3 thread currently shown in the embedded UI. */
  threadId: string | null;
}

export interface T3ConnectionStatus {
  /** True when either T3 Code server or a local CLI transport is ready. */
  connected: boolean;
  /** T3 Code server answered on serverUrl. */
  serverReachable: boolean;
  serverUrl: string;
  /** Transport the next chat message will use. */
  transport: 't3-code' | 'claude-cli' | 'gemini-cli' | 'none';
  cliAvailable: { claude: boolean; gemini: boolean };
  projectTitle: string;
  threadPrefix: string;
  mcpPort: number;
  rpcPort: number;
  rpcListening: boolean;
  detail: string;
}

export interface WorkbenchApi {
  getState(): Promise<WorkbenchStateSnapshot>;
  onStateChanged(cb: (state: WorkbenchStateSnapshot) => void): Unsubscribe;

  updateConfig(patch: WorkbenchConfigPatch): Promise<WorkbenchStateSnapshot>;
  pickProjectFolder(): Promise<string | null>;
  openProject(projectPath: string): Promise<WorkbenchStateSnapshot>;
  createProject(input: { name: string; parentDir?: string; template?: 'web-html' | 'vite-react' | 'empty' }): Promise<WorkbenchStateSnapshot>;
  refreshProjectCatalog(): Promise<KnownProjectEntry[]>;
  selectTarget(targetId: string): Promise<WorkbenchStateSnapshot>;

  startDev(): Promise<DevServerState>;
  stopDev(): Promise<DevServerState>;
  restartDev(): Promise<DevServerState>;
  getLogs(): Promise<DevServerLogEntry[]>;
  onLogEvent(cb: (entry: DevServerLogEntry) => void): Unsubscribe;

  capturePreview(surface: SurfaceType, includeAnnotations?: boolean): Promise<CaptureResult>;
  inspectPreview(surface: SurfaceType): Promise<InspectResult>;
  interactPreview(payload: InteractPayload): Promise<ActionResult>;
  navigatePreview(surface: SurfaceType, url: string): Promise<ActionResult>;

  addAnnotation(input: AddAnnotationInput): Promise<UIAnnotation>;
  updateAnnotation(id: string, patch: AnnotationPatch): Promise<UIAnnotation | null>;
  deleteAnnotation(id: string): Promise<boolean>;
  clearResolvedAnnotations(): Promise<number>;

  refreshAdb(): Promise<AdbDeviceInfo[]>;
  selectAdbDevice(serial: string | null): Promise<WorkbenchStateSnapshot>;
  sendAdbCommand(action: AdbCommandAction): Promise<ActionResult>;
  /** Phone: opens the live preview in the phone browser (PC port forwarded via adb reverse). */
  adbOpenOnDevice(input?: { url?: string }): Promise<AdbDeployResult>;
  /** Phone: installs the newest APK of the project (or apkPath) and starts it. */
  adbInstallApk(input?: { apkPath?: string }): Promise<AdbDeployResult>;
  /** Phone: WLAN debugging – optional one-time pairing, then connect. */
  adbConnect(input: {
    address?: string;
    pairAddress?: string;
    pairCode?: string;
    mode?: 'manual' | 'qr-pair' | 'reconnect' | 'mdns-scan';
    service?: string;
    password?: string;
  }): Promise<AdbDeployResult>;

  getChatHistory(): Promise<ChatMessage[]>;
  sendChatMessage(payload: SendChatPayload): Promise<ChatMessage>;
  newChatThread(): Promise<ChatMessage[]>;
  onChatEvent(cb: (event: ChatEvent) => void): Unsubscribe;
  checkT3Connection(): Promise<T3ConnectionStatus>;
  getT3Sync(): Promise<T3SyncState>;
  onT3SyncChanged(cb: (state: T3SyncState) => void): Unsubscribe;
  /** Opens a T3 thread in the chat (null = new thread). */
  selectChatThread(threadId: string | null): Promise<ChatMessage[]>;
  /** Switches to the project of the chat shown in T3 (after the Workbench held back, e.g. while a dev server ran). */
  applyProjectFollow(): Promise<WorkbenchStateSnapshot>;
  /**
   * Sends markings (default: all selected, unresolved) into the chat that is open in the embedded
   * T3 UI – works for local and remote (SSH) chats. Crops/screenshots are attached as images.
   */
  sendAnnotationsToOpenChat(input: { annotationIds?: string[]; extraText?: string; submit?: boolean }): Promise<{ ok: boolean; sent: number; detail: string }>;

  /** Embedded T3 Code UI (left half of the window). */
  getT3Embed(): Promise<T3EmbedState>;
  onT3EmbedChanged(cb: (state: T3EmbedState) => void): Unsubscribe;
  /** Re-checks the T3 server and pairs again when needed. */
  retryT3Embed(): Promise<T3EmbedState>;
  /** Workbench shortcuts pressed while the embedded T3 UI had focus (e.g. "ctrl+j"). */
  onT3EmbedShortcut(cb: (combo: string) => void): Unsubscribe;
  /** Live H.264 screen stream of an ADB device (scrcpy-server); events via onAdbStream. */
  startAdbStream(serial: string): Promise<{ ok: boolean; error?: string }>;
  stopAdbStream(): Promise<void>;
  onAdbStream(cb: (event: AdbStreamEvent) => void): Unsubscribe;

  /** Other versions/pages of the open project (cached; `refresh` rescans). */
  listVersions(refresh?: boolean): Promise<ProjectVersionList>;
  /** Makes a version viewable: static ones get a local URL, project ones are opened as project. */
  openVersion(id: string): Promise<OpenVersionResult>;
  /** Opens the version's project folder as the live project (own dev server). */
  makeVersionLive?(id: string): Promise<OpenVersionResult>;
  /** Own name for a version ('__current__' = the live project); empty = original name. */
  renameVersion?(id: string, name: string): Promise<boolean>;
  /** Opens a built version for ONE preview (plain localhost URL, shared alias untouched). */
  openVersionDirect?(id: string): Promise<OpenVersionResult>;
  /** Moves a panel into its own window / back into the workbench window. */
  detachPanel(panel: DetachablePanel): Promise<void>;
  attachPanel(panel: DetachablePanel): Promise<void>;
  getDetachedPanels(): Promise<DetachablePanel[]>;
  onDetachedPanels(cb: (panels: DetachablePanel[]) => void): Unsubscribe;
  /** The previews' version view (shared by all windows and the AI via MCP). */
  reportVersionView(view: VersionView): Promise<void>;
  onVersionView(cb: (view: VersionView) => void): Unsubscribe;
  /** What the user sees in the main window (layout, hidden panels, mode) – for the AI. */
  reportUiContext(ctx: WorkbenchUiContext): Promise<void>;
  /** The AI needs a preview that is hidden: show it. */
  onShowSurface(cb: (surface: SurfaceType) => void): Unsubscribe;
  /** Self-update from the user's server (status for the header). */
  getUpdateState(): Promise<AppUpdateState>;
  onUpdateState(cb: (state: AppUpdateState) => void): Unsubscribe;
  checkForUpdates(): Promise<AppUpdateState>;
  /** Restarts the app so a downloaded update becomes active. */
  restartToUpdate(): Promise<void>;
  /** HTTPS alias origin for sign-in (Google, Firebase, Supabase …) in previews. Takes effect after restart. */
  getPreviewOrigin(): Promise<PreviewOriginState>;
  setPreviewOrigin(origin: string): Promise<PreviewOriginState>;
  relaunchApp(): Promise<void>;
  /** Where the AI works right now (from T3's database – no tokens). Optional: older preloads lack it. */
  getAiActivity?(): Promise<AiActivityView>;
  onAiActivity?(cb: (info: AiActivityView) => void): Unsubscribe;
  /** Small screenshot taken right after an AI edit step (step timeline). */
  onAiStepThumb?(cb: (thumb: { id: string; dataUrl: string }) => void): Unsubscribe;
  /** Seamless reload: a still frame of the old page covers the preview until the new page has painted (dataUrl null = remove). */
  onPreviewFreeze?(cb: (ev: PreviewFreezeEvent) => void): Unsubscribe;
  /** The page process of a preview died and reloading did not help: recreate the webview. */
  onPreviewRemount?(cb: (ev: PreviewRemountEvent) => void): Unsubscribe;
  /** "Auf mein Handy laden": build (server or PC) → APK → wait for phone → install + start. cancel/status: only abort / read. */
  phoneInstall?(input?: { build?: boolean; waitMs?: number; cancel?: boolean; status?: boolean; installTools?: boolean }): Promise<PhoneInstallStatus>;
  onPhoneInstall?(cb: (s: PhoneInstallStatus) => void): Unsubscribe;
  /** What is missing to build Android apps on this PC; 'install' gets everything. */
  buildTools?(action?: 'status' | 'install' | 'cancel'): Promise<BuildToolsStatus>;
  onBuildTools?(cb: (s: BuildToolsStatus) => void): Unsubscribe;
  /** Leistungs-Wächter: durations + CPU/RAM of the Workbench right now. */
  getPerf?(): Promise<PerfSnapshot>;
  /** Native app (Electron/Tauri/.NET/Flutter) docked into the desktop preview. */
  getNativeDock?(): Promise<NativeDockView>;
  onNativeDock?(cb: (state: NativeDockView) => void): Unsubscribe;
  /** Panel rectangle in CSS px (+ devicePixelRatio); null hides the docked window. */
  setNativeDockBounds?(bounds: NativeDockBounds | null): Promise<void>;
  nativeDockAction?(action: 'release' | 'redock'): Promise<NativeDockView>;
  /** Whiteboard of the open project (null = no project). Optional: older preloads lack it. */
  getWhiteboard?(slot?: WbBoardSlot): Promise<WhiteboardInfo | null>;
  /** Saves (merges) the renderer's board; returns the merged board. */
  saveWhiteboard?(key: string, board: Whiteboard): Promise<Whiteboard>;
  onWhiteboard?(cb: (event: WhiteboardEvent) => void): Unsubscribe;
  /** Terminal chat tools (Claude Code, Codex, … as CLI in the chat panel). Optional: older preloads lack them. */
  detectChatTools?(refresh?: boolean): Promise<ChatToolDetection>;
  openChatTerm?(input: { toolId: string; cols: number; rows: number; restart?: boolean }): Promise<ChatTermInfo>;
  writeChatTerm?(id: string, data: string): Promise<void>;
  resizeChatTerm?(id: string, cols: number, rows: number): Promise<void>;
  focusChatTerm?(id: string | null): Promise<void>;
  killChatTerm?(id: string): Promise<void>;
  onChatTerm?(cb: (event: ChatTermEvent) => void): Unsubscribe;
  /** SSH servers: added in the Workbench plus T3 Code's connections. Optional: older preloads lack them. */
  listServers?(): Promise<WorkbenchServer[]>;
  saveServer?(input: WorkbenchServerInput): Promise<WorkbenchServer>;
  removeServer?(id: string): Promise<void>;
  /** Tests an unsaved server (input) or a saved one (id string). */
  testServer?(input: WorkbenchServerInput | string): Promise<ServerTestResult>;
  listServerDirs?(id: string, dir: string): Promise<ServerDirListing>;
  openServerFolder?(id: string, dir: string): Promise<ActionResult>;
  /** A folder could not be opened as one project (workspace with many repos): let the user pick inside it. */
  onServerPickFolder?(cb: (req: ServerPickFolderRequest) => void): Unsubscribe;
}

export interface WhiteboardInfo {
  key: string;
  slot?: WbBoardSlot;
  project: string;
  name: string;
  board: Whiteboard;
}

export interface WhiteboardEvent {
  key: string;
  slot?: WbBoardSlot;
  board: Whiteboard;
  origin: 'user' | 'ai' | 'sync';
  /** The AI added/changed these nodes and wants them shown. */
  reveal?: { nodeIds: string[] };
  /** Live "KI arbeitet hier" frame (null = gone). Absent = unchanged. */
  claim?: { x: number; y: number; w: number; h: number; label?: string } | null;
}

export interface NativeDockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
  /** Width the app should lay out at (the chosen desktop format, e.g. 1920); 0 = natural size. */
  designWidth?: number;
}

export interface NativeDockView {
  wanted: boolean;
  status: 'off' | 'waiting' | 'docked' | 'released' | 'unsupported' | 'notfound';
  mode: 'child' | 'owner' | null;
  title: string | null;
  exe: string | null;
  pid: number | null;
  detail: string | null;
}

export interface PreviewOriginState {
  /** Saved setting, e.g. https://preview.example.com ("" = off). */
  origin: string;
  /** Origin the running app serves previews under ("" = plain localhost). */
  activeOrigin: string;
}

export interface AppUpdateState {
  status: 'off' | 'idle' | 'checking' | 'downloading' | 'installing' | 'ready' | 'restarting' | 'uptodate' | 'error';
  current: string;
  latest?: string;
  message: string;
  checkedAt?: string;
  progress?: number;
  updatedFrom?: string;
}

export interface AdbDeployResult {
  ok: boolean;
  detail: string;
  /** Device the action ran on. */
  serial?: string;
  /** Saved/connected wireless address (`IP:port`). */
  address?: string;
  /** Device model label if known. */
  model?: string;
  /** True while QR pairing is still waiting for the phone scan. */
  pending?: boolean;
  /** APK installed / found (install). */
  apkPath?: string;
  apks?: string[];
  /** URL opened on the phone (open-on-device). */
  url?: string;
}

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

export interface AiActivityStepView {
  id: string;
  threadId: string;
  kind: 'edit' | 'write' | 'read' | 'command' | 'tool';
  status: 'running' | 'completed' | 'failed';
  file?: string | null;
  label: string;
  fragments?: string[];
  at: string;
}

export interface AiActivityView {
  running: boolean;
  threadId: string | null;
  steps: AiActivityStepView[];
}

export interface PerfSnapshot {
  uptimeS: number;
  timings: Record<string, { last: number; avg: number; max: number; n: number }>;
  processes: { type: string; cpuPercent: number; memMB: number }[];
  totalCpuPercent: number;
  totalMemMB: number;
  /** Service-Supervisor status (dev server, RPC, T3, tunnels, …). */
  services?: ServiceStatusInfo[];
}

export interface PreviewRemountEvent {
  /** null = unknown surface: every preview panel recreates its webview. */
  surface: 'desktop' | 'mobile' | null;
  reason: string;
}

export interface PreviewFreezeEvent {
  surface: 'desktop' | 'mobile';
  dataUrl: string | null;
}
