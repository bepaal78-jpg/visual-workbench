export type SurfaceType = 'desktop' | 'mobile';
export type AnnotationAuthor = 'user' | 'ai';
export type AnnotationStatus = 'open' | 'queued' | 'in_progress' | 'resolved';
/**
 * What a marking means – lets the user mark things without writing a comment.
 * change = "bitte ändern" (default), bug = "kaputt / Fehler", dislike = "gefällt mir nicht",
 * like = "gut so, beibehalten", question = "Frage / unklar".
 */
export type AnnotationKind = 'change' | 'bug' | 'dislike' | 'like' | 'question';
export const ANNOTATION_KINDS: readonly AnnotationKind[] = ['change', 'bug', 'dislike', 'like', 'question'];
export const ANNOTATION_KIND_META: Record<AnnotationKind, { label: string; color: string; meaning: string }> = {
  change: { label: 'Ändern', color: '#3b82f6', meaning: 'Bitte ändern (siehe Kommentar)' },
  bug: { label: 'Fehler', color: '#f97316', meaning: 'Funktioniert nicht / ist kaputt – bitte reparieren' },
  dislike: { label: 'Gefällt nicht', color: '#ef4444', meaning: 'Gefällt dem Nutzer nicht – bitte besser gestalten (Kommentar optional)' },
  like: { label: 'Gut so', color: '#22c55e', meaning: 'Gefällt dem Nutzer – so beibehalten, nicht verschlechtern' },
  question: { label: 'Frage', color: '#a855f7', meaning: 'Unklar – bitte erklären oder nachfragen, nichts ändern ohne Rückfrage' },
};
export type LayoutMode = 'auto' | 'ultrawide_21_9' | 'standard_16_9';
export type StandardViewportTab = 'desktop' | 'mobile' | 'split_zoom';
export type InteractionMode = 'interact' | 'annotate';

export type FrameworkKind =
  | 'web-vite'
  | 'web-nextjs'
  | 'web-generic'
  | 'electron'
  | 'tauri'
  | 'expo-react-native'
  | 'flutter'
  | 'native-windows'
  | 'unknown';

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DomInspectContext {
  selector: string;
  tagName?: string;
  textPreview?: string;
  componentName?: string;
  sourceFileHint?: string;
  computedStyles?: Record<string, string>;
  boundingBox?: { x: number; y: number; width: number; height: number };
}

export interface UIAnnotation {
  id: string;
  author: AnnotationAuthor;
  surface: SurfaceType;
  deviceLabel: string;
  routeOrActivity: string;
  rect: NormalizedRect;
  domContext?: DomInspectContext;
  thumbnailDataUrl?: string;
  comment: string;
  /** Meaning of the marking (missing on older data = 'change'). */
  kind?: AnnotationKind;
  /** Version shown in the preview when this was marked (missing = the live app). */
  versionName?: string;
  /** Other markings this one refers to, e.g. "use the button style of [D3] here". */
  linkedIds?: string[];
  /**
   * Element under a box marking (box markings carry no domContext). Used only to hide the
   * marking while that element is not on screen (another view of a single-page app).
   */
  anchor?: {
    selector: string;
    textPreview?: string;
    /** The element's box (viewport px) when marked – lets the box follow it while the page scrolls. */
    box?: { x: number; y: number; width: number; height: number };
  };
  status: AnnotationStatus;
  /** When/why it was moved to "Erledigt" (AI note or "automatisch nach KI-Lauf"); cleared when reopened. */
  resolvedAt?: string;
  resolutionNote?: string;
  selectedForPrompt: boolean;
  createdAt: string;
  updatedAt: string;
}

export type DevicePlatform = 'android' | 'ios' | 'tablet' | 'foldable';
export type DeviceBridgeMode = 'simulator' | 'adb';

export interface DeviceProfile {
  id: string;
  name: string;
  platform: DevicePlatform;
  width: number;
  height: number;
  dpr: number;
  userAgent: string;
  hasNotch?: boolean;
  hasDynamicIsland?: boolean;
  safeAreaTop: number;
  safeAreaBottom: number;
  isCustom?: boolean;
}

export interface AdbDeviceInfo {
  serial: string;
  model: string;
  state: 'device' | 'offline' | 'unauthorized' | string;
  androidVersion?: string;
  screenWidth?: number;
  screenHeight?: number;
}

export interface DesktopPreset {
  id: string;
  name: string;
  width: number;
  height: number;
  /** Aspect ratio label shown in the format picker, e.g. "16:9". */
  format?: string;
  /** Picker section, e.g. "Monitor 16:9", "Tablet". */
  group?: string;
}

export interface DevServerLogEntry {
  id: string;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  isError?: boolean;
}

export interface DevServerState {
  status: 'idle' | 'starting' | 'running' | 'reloading' | 'error' | 'stopped';
  framework: FrameworkKind;
  projectPath: string;
  command: string;
  desktopUrl: string | null;
  mobileUrl: string | null;
  detectedUrls: string[];
  lastReloadAt: string | null;
  lastReloadDurationMs: number | null;
  errorMessage: string | null;
  /** What the start is busy with (null/absent = starting the server itself). */
  phase?: 'installing' | null;
}

export interface KnownProjectEntry {
  id: string;
  title: string;
  path: string;
  source: 't3-code' | 'recent' | 'discovered';
  t3ProjectId?: string;
  framework?: FrameworkKind;
  /** Set when the entry mirrors a T3 Code project: pinned in T3’s sidebar. */
  t3Pinned?: boolean;
  /** project = T3 project root, tracked = a folder the T3 project tracks, scratch = T3’s “No project”. */
  t3Kind?: 'project' | 'tracked' | 'scratch';
  /** For tracked folders: the owning T3 project’s title. */
  t3ParentTitle?: string;
  /** Project of a remote T3 environment (SSH server): opening it mirrors `remotePath` to `path`. */
  remoteEnvironmentId?: string;
  remoteLabel?: string;
  remotePath?: string;
}

/** An SSH server the Workbench can open projects on. */
export interface WorkbenchServer {
  id: string;
  label: string;
  host: string;
  user: string;
  port: number;
  /** Private key file on this computer; empty = ssh defaults (~/.ssh/id_*, agent). */
  identityFile?: string;
  /** Folders opened on this server (most recent first). */
  folders?: string[];
  /** workbench = added in the Workbench (editable); t3 = from T3 Code's connections (read-only). */
  source: 'workbench' | 't3';
}

export interface WorkbenchServerInput {
  id?: string;
  label?: string;
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

export interface ServerTestResult {
  ok: boolean;
  /** Short German sentence: what works or what is wrong. */
  detail: string;
  home?: string;
  /** python3 is needed on the server to mirror projects. */
  python?: boolean;
}

/** Main → renderer: open the server folder dialog in `path` (e.g. a workspace with many repos). */
export interface ServerPickFolderRequest {
  serverId: string;
  path: string;
  /** Why (shown above the folder list). */
  note?: string;
}

export interface ServerDirListing {
  ok: boolean;
  path: string;
  dirs: string[];
  detail?: string;
}

export interface DetectedAppTarget {
  id: string;
  name: string;
  relativePath: string;
  cwd: string;
  framework: FrameworkKind;
  devCommand: string | null;
  defaultUrl: string | null;
  kind: 'web' | 'desktop' | 'mobile' | 'unknown';
}

export interface T3CodeProjectMapping {
  projectTitle: string;
  projectId: string | null;
  threadPrefix: string;
  serverUrl: string;
  autoVerifyAfterEdit: boolean;
  mcpPort: number;
}

export interface WorkbenchConfig {
  projectPath: string;
  /** Desktop apps (Electron, Tauri, .NET, …): 'auto' docks the real app window, 'web' shows the web page. */
  desktopPreviewMode?: 'auto' | 'web';
  framework: FrameworkKind;
  devCommand?: string;
  desktopUrl?: string;
  mobileUrl?: string;
  layoutMode: LayoutMode;
  standardViewportTab: StandardViewportTab;
  activeDesktopPresetId: string;
  activeMobileProfileId: string;
  mobileOrientation: 'portrait' | 'landscape';
  mobileBridgeMode: DeviceBridgeMode;
  routeSync: boolean;
  showSafeAreas: boolean;
  showVirtualKeyboard: boolean;
  darkModePreview: boolean;
  t3Code: T3CodeProjectMapping;
  /**
   * follow = the open project follows the chat shown in T3 (not while a dev server runs);
   * pinned = the project stays until the user switches it.
   */
  projectFollowMode?: 'follow' | 'pinned';
  /** Start the dev server right after a project is opened (default: on). */
  autoStartDevServer?: boolean;
  /** Server projects (mirrored from a VPS): run the dev server on this device (default) or on the server via SSH tunnel. */
  remoteDevServerOn?: 'device' | 'server';
  /** Delete local mirrors of server projects not opened for this many days (default 14, 0 = never). */
  mirrorCleanupDays?: number;
  /** User-customizable global hotkeys keyed by action ID (`''` disables an action's shortcut). */
  hotkeys?: import('./hotkeys.js').WorkbenchHotkeysConfig;
  /** What the previews showed last (route, version, app target) – restored on open, synced PC ↔ Laptop. */
  previewState?: PreviewState;
  /** UI language (default English). */
  language?: import('./i18n.js').UiLanguage;
  /** Chat panel tool (see CHAT_TOOLS); unset = ask on start. Per user, not per project. */
  chatTool?: string;
  /** Command for the 'custom' chat tool. */
  chatCustomCommand?: string;
}

/** One preview surface: the live app (dev server) or a built version, plus the page (route) shown. */
export interface PreviewSurfaceState {
  kind: 'live' | 'version';
  /** Path + query + hash, e.g. `/settings?tab=2`. */
  route: string;
  /** `kind: 'version'`: id from the version list (portable for server projects). */
  versionId?: string;
}

export interface PreviewState {
  desktop?: PreviewSurfaceState;
  mobile?: PreviewSurfaceState;
  /** Selected app target (web / mobile / desktop app) of multi-target projects. */
  targetId?: string;
}

/** The open project is a local mirror of a project on an SSH server (T3 remote environment). */
export interface RemoteProjectInfo {
  environmentId: string;
  label: string;
  host: string;
  user: string;
  port: number;
  remotePath: string;
  localPath: string;
  status: 'syncing' | 'live' | 'reconnecting' | 'error' | 'stopped';
  detail: string;
  filesSynced: number;
  lastChangeAt: string | null;
}

/** The chat shown in T3 belongs to another project, but the Workbench did not switch (dev server running). */
export interface ProjectFollowHint {
  title: string;
  environmentId: string;
  threadId: string;
  remote: boolean;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model?: string;
  attachedAnnotationIds?: string[];
  verifySummary?: {
    desktopChecked: boolean;
    mobileChecked: boolean;
    passed: boolean;
    notes?: string;
  };
  createdAt: string;
}

export interface WorkbenchStateSnapshot {
  config: WorkbenchConfig;
  devServer: DevServerState;
  annotations: UIAnnotation[];
  adbDevices: AdbDeviceInfo[];
  activeAdbSerial: string | null;
  desktopCurrentUrl: string;
  mobileCurrentUrl: string;
  mcpConnected: boolean;
  knownProjects: KnownProjectEntry[];
  detectedTargets: DetectedAppTarget[];
  activeTargetId: string | null;
  remoteProject?: RemoteProjectInfo | null;
  projectFollowHint?: ProjectFollowHint | null;
  /** What the user sees right now (filled by the RPC bridge for the AI). */
  uiContext?: { layout: string; view: string; hiddenPanels: string[]; interactionMode: string; detachedPanels: string[] } | null;
  /** Version shown instead of live / next to it (filled by the RPC bridge). */
  versionView?: { active: { id: string; name: string; url: string } | null; compare: { id: string; name: string; url: string } | null } | null;
  /** Per surface: which page, which version and which source folder the user is looking at (filled by the RPC bridge). */
  surfaces?: { desktop: SurfaceViewInfo; mobile: SurfaceViewInfo } | null;
  /** What the AI is doing right now in this project (from T3's own database – costs no tokens). */
  aiActivity?: AiActivityInfo | null;
  /** Leistungs-Wächter: durations of what the user waits for + current CPU/RAM of the Workbench. */
  perf?: {
    uptimeS: number;
    timings: Record<string, { last: number; avg: number; max: number; n: number }>;
    processes: { type: string; cpuPercent: number; memMB: number }[];
    totalCpuPercent: number;
    totalMemMB: number;
  } | null;
  /** Background services of the Workbench and their state (Service-Supervisor). */
  services?: ServiceStatusInfo[] | null;
  /** Desktop app shown natively (its real window docked into the desktop preview). */
  nativeApp?: { status: string; title: string | null; exe: string | null } | null;
}

export interface ServiceStatusInfo {
  name: string;
  status: 'idle' | 'running' | 'stopped' | 'failed';
  error?: string;
  startMs?: number;
}

export interface SurfaceViewInfo {
  url: string;
  /** Path + hash of the page, e.g. "/pricing". */
  page: string;
  /** live = the project's dev server · version = an older/other version · other = any other URL · none = empty ·
   *  native = the desktop app's real window, docked into the preview (page = its window title). */
  shows: 'live' | 'version' | 'other' | 'none' | 'native';
  version?: { id: string; name: string } | null;
  /** Folder whose files produce what is shown (project folder, version folder or remote path). */
  source?: string | null;
}

export interface AiActivityStep {
  /** T3 turn item id. */
  id: string;
  threadId: string;
  kind: 'edit' | 'write' | 'read' | 'command' | 'tool';
  status: 'running' | 'completed' | 'failed';
  /** Absolute file path when the step touched a file. */
  file?: string | null;
  /** Short human label, e.g. "Edit Button.tsx" or the command line. */
  label: string;
  /** A few changed/new text fragments (edits) used to locate the change in the preview. */
  fragments?: string[];
  at: string;
}

export interface AiActivityInfo {
  running: boolean;
  threadId: string | null;
  /** Most recent steps, newest first. */
  steps: AiActivityStep[];
}
