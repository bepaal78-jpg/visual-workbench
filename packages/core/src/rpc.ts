import type {
  AnnotationStatus,
  DomInspectContext,
  NormalizedRect,
  SurfaceType,
  UIAnnotation,
  WorkbenchStateSnapshot,
} from './types.js';
import type { WhiteboardApplyPayload, WhiteboardApplyResult, WhiteboardSummary } from './whiteboard.js';

export const DEFAULT_WORKBENCH_RPC_PORT = 45910;

export interface CaptureResult {
  surface: SurfaceType;
  pngBase64: string;
  width: number;
  height: number;
  deviceLabel: string;
  urlOrActivity: string;
  capturedAt: string;
  /** Set when the image was scaled down (maxWidth): screenshot px ÷ scale = interact() CSS px. */
  scale?: number;
}

export interface InspectResult {
  surface: SurfaceType;
  urlOrActivity: string;
  elements: DomInspectContext[];
  consoleErrors: string[];
}

export interface InteractPayload {
  surface: SurfaceType;
  action:
    | 'click'
    | 'type'
    | 'scroll'
    | 'navigate'
    | 'rotate'
    | 'switch_device'
    | 'keyevent'
    | 'swipe';
  /** CSS selector or visible text (phone: resource id or text); replaces x/y. */
  target?: string;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  text?: string;
  deltaY?: number;
  url?: string;
  deviceProfileId?: string;
  desktopPresetId?: string;
  keyCode?: string;
}

export interface AddAiAnnotationPayload {
  surface: SurfaceType;
  /** Either the region or `target`. */
  rect?: NormalizedRect;
  /** CSS selector or visible text of the element to mark. */
  target?: string;
  comment: string;
  routeOrActivity?: string;
  deviceLabel?: string;
}

export interface UpdateAnnotationStatusPayload {
  id: string;
  status: AnnotationStatus;
  resolutionNote?: string;
}

export interface WaitForReloadResult {
  reloaded: boolean;
  durationMs: number;
  lastReloadAt: string | null;
  errorMessage: string | null;
}

/** Another version of the open project (sibling folder of the same project, e.g. "Acme-2.0"). */
export interface WorkbenchVersionEntry {
  id: string;
  name: string;
  /** static = a built version that opens instantly; project = needs its own dev server (opens as the project). */
  kind: 'static' | 'project';
  location: string;
  remote: boolean;
  modifiedAt: number;
  detail?: string;
}

export interface WorkbenchVersionRef {
  id: string;
  name: string;
  url: string;
}

/** What the previews show: active = a version instead of live (null = live), compare = split view next to desktop. */
export interface WorkbenchVersionView {
  active: WorkbenchVersionRef | null;
  compare: WorkbenchVersionRef | null;
}

export interface WorkbenchVersionsResult {
  current: { name: string; location: string } | null;
  versions: WorkbenchVersionEntry[];
  view: WorkbenchVersionView;
  error?: string;
}

export interface ShowVersionPayload {
  /** Version id to show in desktop + phone; "live" (or null) = back to the live dev server; omitted = unchanged. */
  id?: string | null;
  /** Version id to show next to the desktop preview; null = end the split view; omitted = unchanged. */
  compareId?: string | null;
  /** Only switch this surface (default: both desktop and phone). */
  surface?: 'desktop' | 'mobile' | 'both';
}

export interface DiffVersionsPayload {
  /** Version id or "live" (the open project). */
  a: string;
  /** Version id or "live". */
  b: string;
  /** Only files under this sub path (e.g. "src/components"). */
  path?: string;
  /** Max. diff lines returned (default 400). */
  maxLines?: number;
}

export interface DiffVersionsResult {
  ok: boolean;
  detail?: string;
  a?: { name: string; source: string };
  b?: { name: string; source: string };
  /** Files that differ (relative paths) with change kind. */
  files?: { path: string; change: 'added' | 'removed' | 'modified' }[];
  /** Unified diff of the text files (truncated to maxLines). */
  diff?: string;
  truncated?: boolean;
}

export interface ShowVersionResult {
  ok: boolean;
  detail?: string;
  view: WorkbenchVersionView;
}

export interface EnsureDevPayload {
  /** Project folder (server path of the chat, or a local path); omitted = the project open now. */
  project?: string;
  /** Replace the running dev server with a fresh start. */
  restart?: boolean;
  /** Max wait for "ready" in ms (default 180000). */
  timeoutMs?: number;
}

export interface EnsureDevResult {
  ok: boolean;
  project: string | null;
  status: string;
  url: string | null;
  waitedMs: number;
  detail?: string;
  /** installing = missing packages are being installed right now. */
  phase?: 'installing' | null;
  /** Last error lines of the dev server (only when not ok). */
  errors?: string[];
  /** Last output lines (only when not ok and there are no error lines). */
  log?: string[];
}

/** "Auf mein Handy laden": build → fetch APK → wait for phone → install + start. */
export type PhoneInstallStep = 'idle' | 'scan' | 'tools' | 'build' | 'download' | 'wait' | 'install' | 'done' | 'error' | 'cancelled';

export interface PhoneInstallStatus {
  running: boolean;
  step: PhoneInstallStep;
  detail: string;
  ok?: boolean;
  startedAt?: number;
  finishedAt?: number;
  apk?: string;
  device?: string;
  /** Last build output lines (only after a failed build). */
  log?: string[];
  /** Not built because these are missing on the PC (the user can install them with one click). */
  needsTools?: string[];
}

export type BuildToolId = 'devmode' | 'jdk' | 'sdk' | 'ndk' | 'node' | 'rust' | 'openssl' | 'git' | 'flutter';

export interface BuildToolInfo {
  id: BuildToolId;
  label: string;
  /** Approximate download size. */
  mb: number;
  ok: boolean;
}

/** What is needed to build Android apps on this PC and how far the one-click installation is. */
export interface BuildToolsStatus {
  /** The Workbench can install the tools here (Windows x64). */
  supported: boolean;
  running: boolean;
  tools: BuildToolInfo[];
  missing: BuildToolId[];
  missingMb: number;
  detail?: string;
  /** 0–1 of the current download. */
  progress?: number;
  error?: string;
}

export interface PhoneInstallOptions {
  /** Build a fresh APK first (default true). false = install the newest existing APK. */
  build?: boolean;
  /** Install missing build tools first (only after the user clicked: it accepts the Android licences). */
  installTools?: boolean;
  /** How long to wait for a connected phone (default 10 min). */
  waitMs?: number;
}

export interface GetErrorsPayload {
  /** The AI's project folder (cwd); errors only when the Workbench shows this project. */
  project?: string;
  /** Keep the errors (default: they count as read once returned). */
  keep?: boolean;
}

export interface GetErrorsResult {
  project: string | null;
  /** false = the Workbench shows another project right now. */
  matches: boolean;
  devStatus: string;
  /** Why the dev server is not running (only when devStatus is "error"). */
  devError?: string;
  errors: { source: 'server' | 'seite'; text: string; count: number; firstSeen: string; lastSeen: string }[];
  total: number;
}

export interface WorkbenchRpcApi {
  getState(): Promise<WorkbenchStateSnapshot>;
  capture(surface: SurfaceType, includeAnnotations?: boolean, maxWidth?: number): Promise<CaptureResult>;
  inspect(surface: SurfaceType): Promise<InspectResult>;
  interact(payload: InteractPayload): Promise<{ ok: boolean; detail?: string }>;
  getAnnotations(statusFilter?: AnnotationStatus | 'all'): Promise<UIAnnotation[]>;
  addAiAnnotation(payload: AddAiAnnotationPayload): Promise<UIAnnotation>;
  updateAnnotationStatus(payload: UpdateAnnotationStatusPayload): Promise<UIAnnotation | null>;
  waitForReload(timeoutMs?: number): Promise<WaitForReloadResult>;
  /** Optional (newer desktops): versions of the open project. */
  listVersions?(refresh?: boolean): Promise<WorkbenchVersionsResult>;
  /** Optional (newer desktops): switch / compare versions in the previews. */
  showVersion?(payload: ShowVersionPayload): Promise<ShowVersionResult>;
  /** Optional (newer desktops): compare the source of two versions locally (no screenshots, no tokens spent on images). */
  diffVersions?(payload: DiffVersionsPayload): Promise<DiffVersionsResult>;
  /** Optional (newer desktops): open a project if needed and get its dev server ready. */
  ensureDev?(payload: EnsureDevPayload): Promise<EnsureDevResult>;
  /** Optional (newer desktops): build the open project's Android app and install it on the connected phone. timeoutMs = how long this call waits (0 = return at once). */
  installOnPhone?(payload: PhoneInstallOptions & { timeoutMs?: number; cancel?: boolean; status?: boolean }): Promise<PhoneInstallStatus>;
  /** Optional (newer desktops): errors of the open project since the last check. */
  getErrors?(payload: GetErrorsPayload): Promise<GetErrorsResult>;
  /** Optional (newer desktops): the open project's whiteboard ('collab' default or 'ai' doc board). */
  getWhiteboard?(payload: { project?: string; board?: import('./whiteboard.js').WbBoardSlot }): Promise<WhiteboardGetResult>;
  /** Optional (newer desktops): add / change / delete whiteboard content (notes, shapes, flowcharts). */
  applyWhiteboard?(payload: WhiteboardApplyPayload): Promise<WhiteboardApplyResult & { project: string | null }>;
  /** Live "AI is working here" frame on the board (null = remove). */
  claimWhiteboard?(payload: {
    claim: import('./whiteboard.js').WhiteboardClaim | null;
    board?: import('./whiteboard.js').WbBoardSlot;
    project?: string;
  }): Promise<{ ok: boolean; shown: boolean; area?: import('./whiteboard.js').WbBounds | null; detail?: string }>;
}

export interface WhiteboardGetResult extends WhiteboardSummary {
  /** false = the Workbench shows another project than `project`. */
  matches: boolean;
}
