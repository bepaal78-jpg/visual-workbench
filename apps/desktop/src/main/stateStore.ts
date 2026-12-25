import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AdbDeviceInfo,
  AnnotationStatus,
  ChatMessage,
  DetectedAppTarget,
  DevServerState,
  FrameworkKind,
  PreviewState,
  KnownProjectEntry,
  ProjectFollowHint,
  RemoteProjectInfo,
  SurfaceType,
  UIAnnotation,
  WorkbenchConfig,
  WorkbenchStateSnapshot,
} from '@visual-workbench/core';
import { ANNOTATION_KINDS, DEFAULT_WORKBENCH_RPC_PORT } from '@visual-workbench/core';
import type { AddAnnotationInput, AnnotationPatch, WorkbenchConfigPatch } from '../preload/api.js';

export const PROJECT_FILE_NAME = '.t3workbench.json';
export const USER_CONFIG_FILE_NAME = 'workbench-config.json';
const MAX_PERSISTED_CHAT = 500;
const SAVE_DEBOUNCE_MS = 400;

interface Counters {
  D: number;
  M: number;
  AI: number;
}

interface ProjectFile {
  version: 1;
  config: Partial<WorkbenchConfig>;
  configUpdatedAt?: number;
  annotations: UIAnnotation[];
  deletedAnnotations?: Record<string, number>;
  chat: ChatMessage[];
  counters: Counters;
  chatSessionId?: string | null;
}

interface UserConfigFile {
  version: 1;
  lastProjectPath: string | null;
  recentProjects: string[];
  /** Global preferences (layout, T3 server URL, …) used as defaults for new projects. */
  config: Partial<WorkbenchConfig>;
}

const STATUSES: AnnotationStatus[] = ['open', 'queued', 'in_progress', 'resolved'];

export function projectTitleFor(projectPath: string): string {
  return `[WB] ${path.basename(projectPath) || 'Projekt'}`;
}

export function defaultConfig(projectPath = ''): WorkbenchConfig {
  return {
    projectPath,
    framework: 'unknown',
    layoutMode: 'auto',
    standardViewportTab: 'desktop',
    activeDesktopPresetId: 'fit',
    activeMobileProfileId: 'pixel-9',
    mobileOrientation: 'portrait',
    mobileBridgeMode: 'simulator',
    routeSync: true,
    showSafeAreas: true,
    showVirtualKeyboard: false,
    darkModePreview: false,
    t3Code: {
      projectTitle: projectPath ? projectTitleFor(projectPath) : '[WB] Workbench',
      projectId: null,
      threadPrefix: '[Workbench]',
      serverUrl: 'http://localhost:3773',
      autoVerifyAfterEdit: true,
      mcpPort: DEFAULT_WORKBENCH_RPC_PORT,
    },
  };
}

function initialDevServer(): DevServerState {
  return {
    status: 'idle',
    framework: 'unknown',
    projectPath: '',
    command: '',
    desktopUrl: null,
    mobileUrl: null,
    detectedUrls: [],
    lastReloadAt: null,
    lastReloadDurationMs: null,
    errorMessage: null,
  };
}

function readJsonFile<T>(file: string): T | null {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as T;
  } catch {
    return null;
  }
}

/** Atomic-ish write: tmp file + rename (avoids half-written JSON on crash). */
function writeJsonText(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

function mergeConfig(base: WorkbenchConfig, patch: WorkbenchConfigPatch | Partial<WorkbenchConfig> | undefined): WorkbenchConfig {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const { t3Code, ...rest } = patch;
  // IPC input: anything but a plain object (null, array, string) counts as "no hotkey change".
  const rawHotkeys = (patch as { hotkeys?: unknown }).hotkeys;
  const hotkeys = rawHotkeys && typeof rawHotkeys === 'object' && !Array.isArray(rawHotkeys) ? (rawHotkeys as Record<string, string | undefined>) : undefined;
  delete (rest as { hotkeys?: unknown }).hotkeys;
  const cleaned = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<WorkbenchConfig>;
  let nextHotkeys = base.hotkeys;
  if (hotkeys !== undefined) {
    if (Object.keys(hotkeys).length === 0) {
      nextHotkeys = {};
    } else {
      const merged = { ...(base.hotkeys ?? {}) } as Record<string, string>;
      for (const [k, v] of Object.entries(hotkeys)) {
        if (v === undefined || v === null) delete merged[k];
        else if (typeof v === 'string') merged[k] = v;
      }
      nextHotkeys = merged;
    }
  }
  return {
    ...base,
    ...cleaned,
    t3Code: { ...base.t3Code, ...(t3Code && typeof t3Code === 'object' ? t3Code : {}) },
    ...(nextHotkeys !== undefined ? { hotkeys: nextHotkeys } : {}),
  };
}

function counterFromIds(annotations: UIAnnotation[]): Counters {
  const c: Counters = { D: 0, M: 0, AI: 0 };
  for (const a of annotations) {
    const m = a.id.match(/^(D|M|AI-)(\d+)$/);
    if (!m) continue;
    const key = m[1] === 'AI-' ? 'AI' : (m[1] as 'D' | 'M');
    c[key] = Math.max(c[key], Number(m[2]));
  }
  return c;
}

function clampRect(rect: AddAnnotationInput['rect']): AddAnnotationInput['rect'] {
  const clamp = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
  const r = (rect && typeof rect === 'object' ? rect : {}) as Partial<Record<'x' | 'y' | 'width' | 'height', unknown>>;
  const x = clamp(r.x);
  const y = clamp(r.y);
  // The box must stay inside the surface: x + width ≤ 1, y + height ≤ 1.
  return { x, y, width: Math.min(clamp(r.width), 1 - x), height: Math.min(clamp(r.height), 1 - y) };
}

export interface StateStoreEvents {
  changed: [WorkbenchStateSnapshot];
  chat: [ChatMessage[]];
}

/**
 * Single source of truth for the main process. Persists
 *  - per project: `<projectPath>/.t3workbench.json` (config, annotations, chat)
 *  - per user:    `<userData>/workbench-config.json` (last project, global prefs)
 */
export class StateStore extends EventEmitter<StateStoreEvents> {
  private config: WorkbenchConfig = defaultConfig();
  private configUpdatedAt = 0;
  private devServer: DevServerState = initialDevServer();
  private annotations: UIAnnotation[] = [];
  private deletedAnnotations: Record<string, number> = {};
  private chat: ChatMessage[] = [];
  private counters: Counters = { D: 0, M: 0, AI: 0 };
  private chatSessionId: string | null = null;
  private adbDevices: AdbDeviceInfo[] = [];
  private activeAdbSerial: string | null = null;
  private desktopCurrentUrl = '';
  private mobileCurrentUrl = '';
  private mcpConnected = false;
  private knownProjects: KnownProjectEntry[] = [];
  private detectedTargets: DetectedAppTarget[] = [];
  private activeTargetId: string | null = null;
  private remoteProject: RemoteProjectInfo | null = null;
  private projectFollowHint: ProjectFollowHint | null = null;
  private user: UserConfigFile = { version: 1, lastProjectPath: null, recentProjects: [], config: {} };

  private saveTimer: NodeJS.Timeout | null = null;
  private emitScheduled = false;

  constructor(private readonly userDataDir: string) {
    super();
  }

  // ------------------------------------------------------------ loading

  /** Loads user prefs; returns the last opened project path (if it still exists). */
  loadUserConfig(): string | null {
    const file = readJsonFile<UserConfigFile>(path.join(this.userDataDir, USER_CONFIG_FILE_NAME));
    if (file) {
      // Hand-edited or damaged file: take only what has the right shape.
      this.user = {
        version: 1,
        lastProjectPath: typeof file.lastProjectPath === 'string' ? file.lastProjectPath : null,
        recentProjects: Array.isArray(file.recentProjects) ? file.recentProjects.filter((p): p is string => typeof p === 'string') : [],
        config: file.config && typeof file.config === 'object' && !Array.isArray(file.config) ? file.config : {},
      };
    }
    this.config = mergeConfig(defaultConfig(), this.user.config);
    const last = this.user.lastProjectPath;
    return last && isDirectory(last) ? last : null;
  }

  /** Switches to a project folder, loading its `.t3workbench.json`. */
  openProject(
    projectPath: string,
    detected: { framework: FrameworkKind; desktopUrl?: string | null; targets?: DetectedAppTarget[]; title?: string },
  ): void {
    this.flush();
    const resolved = path.resolve(projectPath);
    const projectFile = path.join(resolved, PROJECT_FILE_NAME);
    const file = readJsonFile<ProjectFile>(projectFile);
    let fileMtime = 0;
    if (file) {
      try { fileMtime = Math.round(statSync(projectFile).mtimeMs); } catch { /* ignore */ }
    }
    const base = mergeConfig(defaultConfig(resolved), this.globalPrefs());
    let config = mergeConfig(base, file?.config);
    // The UI language is a per-user setting, never per project.
    config = {
      ...config,
      projectPath: resolved,
      language: this.user.config.language ?? config.language,
      // The chat tool follows the user, not the project.
      chatTool: this.user.config.chatTool ?? config.chatTool,
      chatCustomCommand: this.user.config.chatCustomCommand ?? config.chatCustomCommand,
    };
    if (!file?.config?.framework || file.config.framework === 'unknown') config.framework = detected.framework;
    const cleanTitle = detected.title?.trim();
    if (!file?.config?.t3Code?.projectTitle || (cleanTitle && file.config.t3Code.projectTitle === projectTitleFor(resolved))) {
      config.t3Code = { ...config.t3Code, projectTitle: cleanTitle ? `[WB] ${cleanTitle}` : projectTitleFor(resolved) };
    }
    this.config = config;
    this.configUpdatedAt =
      typeof file?.configUpdatedAt === 'number' && Number.isFinite(file.configUpdatedAt) ? file.configUpdatedAt : fileMtime;
    this.detectedTargets = detected.targets ? detected.targets.map((t) => ({ ...t })) : [];
    const savedTarget = config.previewState?.targetId;
    this.activeTargetId = (savedTarget && this.detectedTargets.some((t) => t.id === savedTarget) ? savedTarget : this.detectedTargets[0]?.id) ?? null;
    this.annotations = Array.isArray(file?.annotations) ? file!.annotations.filter((a) => a && typeof a.id === 'string') : [];
    this.deletedAnnotations =
      file?.deletedAnnotations && typeof file.deletedAnnotations === 'object' && !Array.isArray(file.deletedAnnotations) ? { ...file.deletedAnnotations } : {};
    this.chat = Array.isArray(file?.chat) ? file!.chat : [];
    const fromIds = counterFromIds(this.annotations);
    const stored = (file?.counters && typeof file.counters === 'object' ? file.counters : {}) as Partial<Record<'D' | 'M' | 'AI', unknown>>;
    const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
    this.counters = { D: Math.max(fromIds.D, count(stored.D)), M: Math.max(fromIds.M, count(stored.M)), AI: Math.max(fromIds.AI, count(stored.AI)) };
    const rawSessionId = file?.chatSessionId;
    this.chatSessionId =
      typeof rawSessionId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawSessionId)
        ? rawSessionId
        : null;
    this.devServer = { ...initialDevServer(), projectPath: resolved, framework: config.framework };
    this.desktopCurrentUrl = '';
    this.mobileCurrentUrl = '';
    this.user.lastProjectPath = resolved;
    const same = (p: string): boolean => (process.platform === 'win32' ? p.toLowerCase() === resolved.toLowerCase() : p === resolved);
    this.user.recentProjects = [resolved, ...this.user.recentProjects.filter((p) => !same(p))].slice(0, 12);
    this.scheduleSave();
    this.emitChanged();
    this.emit('chat', this.getChat());
  }

  private globalPrefs(): Partial<WorkbenchConfig> {
    const { projectPath: _p, framework: _f, devCommand: _d, desktopUrl: _du, mobileUrl: _mu, ...prefs } = this.user.config;
    if (prefs.t3Code) {
      const { projectTitle: _t, projectId: _id, ...t3 } = prefs.t3Code;
      return { ...prefs, t3Code: t3 as WorkbenchConfig['t3Code'] };
    }
    return prefs;
  }

  // ------------------------------------------------------------ snapshot

  getSnapshot(): WorkbenchStateSnapshot {
    return {
      config: {
        ...this.config,
        t3Code: { ...this.config.t3Code },
        ...(this.config.hotkeys ? { hotkeys: { ...this.config.hotkeys } } : {}),
      },
      devServer: { ...this.devServer, detectedUrls: [...(this.devServer.detectedUrls ?? [])] },
      annotations: this.annotations.map((a) => ({ ...a })),
      adbDevices: this.adbDevices.map((d) => ({ ...d })),
      activeAdbSerial: this.activeAdbSerial,
      desktopCurrentUrl: this.desktopCurrentUrl,
      mobileCurrentUrl: this.mobileCurrentUrl,
      mcpConnected: this.mcpConnected,
      knownProjects: this.knownProjects.map((p) => ({ ...p })),
      detectedTargets: this.detectedTargets.map((t) => ({ ...t })),
      activeTargetId: this.activeTargetId,
      remoteProject: this.remoteProject ? { ...this.remoteProject } : null,
      projectFollowHint: this.projectFollowHint ? { ...this.projectFollowHint } : null,
    };
  }

  /** Remote (SSH) project info for the open mirror folder; null for local projects. */
  setRemoteProject(info: RemoteProjectInfo | null): void {
    this.remoteProject = info ? { ...info } : null;
    this.emitChanged();
  }

  patchRemoteProject(patch: Partial<RemoteProjectInfo>): void {
    if (!this.remoteProject) return;
    this.remoteProject = { ...this.remoteProject, ...patch };
    this.emitChanged();
  }

  getRemoteProject(): RemoteProjectInfo | null {
    return this.remoteProject ? { ...this.remoteProject } : null;
  }

  setProjectFollowHint(hint: ProjectFollowHint | null): void {
    const same = JSON.stringify(hint) === JSON.stringify(this.projectFollowHint);
    this.projectFollowHint = hint ? { ...hint } : null;
    if (!same) this.emitChanged();
  }

  getProjectFollowHint(): ProjectFollowHint | null {
    return this.projectFollowHint ? { ...this.projectFollowHint } : null;
  }

  /** Drops a project that no longer exists from the recent list (and as the reopen target). */
  forgetRecent(projectPath: string): void {
    const resolved = path.resolve(projectPath);
    const same = (p: string): boolean => (process.platform === 'win32' ? p.toLowerCase() === resolved.toLowerCase() : p === resolved);
    const before = this.user.recentProjects.length;
    this.user.recentProjects = this.user.recentProjects.filter((p) => !same(p));
    const wasLast = this.user.lastProjectPath !== null && same(this.user.lastProjectPath);
    if (wasLast) this.user.lastProjectPath = null;
    if (wasLast || before !== this.user.recentProjects.length) {
      this.scheduleSave();
      this.emitChanged();
    }
  }

  getRecentProjects(): string[] {
    return [...this.user.recentProjects];
  }

  setKnownProjects(projects: KnownProjectEntry[]): void {
    this.knownProjects = projects.map((p) => ({ ...p }));
    this.emitChanged();
  }

  getActiveTarget(): DetectedAppTarget | null {
    if (!this.activeTargetId) return this.detectedTargets[0] ?? null;
    return this.detectedTargets.find((t) => t.id === this.activeTargetId) ?? this.detectedTargets[0] ?? null;
  }

  selectTarget(targetId: string): DetectedAppTarget | null {
    const target = this.detectedTargets.find((t) => t.id === targetId) ?? null;
    if (!target) return null;
    this.activeTargetId = target.id;
    this.config = {
      ...this.config,
      framework: target.framework,
      devCommand: target.devCommand ?? undefined,
      desktopUrl: target.defaultUrl ?? undefined,
      mobileUrl: target.defaultUrl ?? undefined,
    };
    this.devServer = {
      ...initialDevServer(),
      projectPath: this.config.projectPath,
      framework: target.framework,
      ...(target.defaultUrl ? { desktopUrl: target.defaultUrl, mobileUrl: target.defaultUrl } : {}),
    };
    this.desktopCurrentUrl = '';
    this.mobileCurrentUrl = '';
    // The chosen app is part of the project: next start (and the other PC) opens the same one.
    this.config.previewState = { ...(this.config.previewState ?? {}), targetId: target.id };
    delete this.config.previewState.desktop;
    delete this.config.previewState.mobile;
    this.configUpdatedAt = Date.now();
    this.scheduleSave();
    this.emitChanged();
    return { ...target };
  }

  getConfig(): WorkbenchConfig {
    return {
      ...this.config,
      t3Code: { ...this.config.t3Code },
      ...(this.config.hotkeys ? { hotkeys: { ...this.config.hotkeys } } : {}),
    };
  }

  hasProject(): boolean {
    return Boolean(this.config.projectPath);
  }

  updateConfig(patch: WorkbenchConfigPatch): WorkbenchConfig {
    // projectPath only changes via openProject().
    const { projectPath: _ignored, ...rest } = patch;
    this.config = mergeConfig(this.config, rest);
    this.configUpdatedAt = Date.now();
    // A framework fix while nothing runs should show up in the dev-server panel right away.
    if (rest.framework && (this.devServer.status === 'idle' || this.devServer.status === 'stopped')) {
      this.devServer = { ...this.devServer, framework: this.config.framework };
    }
    // Remember global preferences for future projects.
    const { framework: _f, devCommand: _d, desktopUrl: _du, mobileUrl: _mu, desktopPreviewMode: _dpm, ...prefs } = rest;
    this.user.config = mergeConfig(mergeConfig(defaultConfig(), this.user.config), prefs);
    this.scheduleSave();
    this.emitChanged();
    return this.getConfig();
  }

  /** Remembers what a preview shows (no emit: purely persisted + synced). Returns true when it changed. */
  setPreviewState(patch: Partial<PreviewState>): boolean {
    if (!this.config.projectPath) return false;
    const prev = this.config.previewState ?? {};
    const next: PreviewState = { ...prev, ...patch };
    if (JSON.stringify(next) === JSON.stringify(prev)) return false;
    this.config = { ...this.config, previewState: next };
    this.configUpdatedAt = Date.now();
    this.scheduleSave();
    return true;
  }

  setDevServer(state: DevServerState): void {
    this.devServer = { ...state };
    this.emitChanged();
  }

  setAdbDevices(devices: AdbDeviceInfo[]): void {
    if (JSON.stringify(devices) === JSON.stringify(this.adbDevices) && (!this.activeAdbSerial || devices.some((d) => d.serial === this.activeAdbSerial))) return;
    this.adbDevices = devices;
    if (this.activeAdbSerial && !devices.some((d) => d.serial === this.activeAdbSerial && d.state === 'device')) {
      this.activeAdbSerial = null;
    }
    if (!this.activeAdbSerial) {
      const first = devices.find((d) => d.state === 'device');
      if (first) this.activeAdbSerial = first.serial;
    }
    this.emitChanged();
  }

  setActiveAdbSerial(serial: string | null): void {
    this.activeAdbSerial = serial;
    this.emitChanged();
  }

  getActiveAdbDevice(): AdbDeviceInfo | null {
    return this.adbDevices.find((d) => d.serial === this.activeAdbSerial) ?? null;
  }

  setCurrentUrl(surface: SurfaceType, url: string): void {
    if (surface === 'desktop') {
      if (this.desktopCurrentUrl === url) return;
      this.desktopCurrentUrl = url;
    } else {
      if (this.mobileCurrentUrl === url) return;
      this.mobileCurrentUrl = url;
    }
    this.emitChanged();
  }

  getCurrentUrl(surface: SurfaceType): string {
    return surface === 'desktop' ? this.desktopCurrentUrl : this.mobileCurrentUrl;
  }

  setMcpConnected(connected: boolean): void {
    if (this.mcpConnected === connected) return;
    this.mcpConnected = connected;
    this.emitChanged();
  }

  // --------------------------------------------------------- annotations

  getAnnotations(filter: AnnotationStatus | 'all' = 'all'): UIAnnotation[] {
    return this.annotations.filter((a) => filter === 'all' || a.status === filter).map((a) => ({ ...a }));
  }

  getAnnotation(id: string): UIAnnotation | null {
    const a = this.annotations.find((x) => x.id === id);
    return a ? { ...a } : null;
  }

  addAnnotation(input: AddAnnotationInput): UIAnnotation {
    if (!input || (input.surface !== 'desktop' && input.surface !== 'mobile')) throw new Error('surface muss "desktop" oder "mobile" sein');
    if (!input.rect) throw new Error('rect fehlt');
    const author = input.author ?? 'user';
    let id: string;
    if (author === 'ai') id = `AI-${++this.counters.AI}`;
    else if (input.surface === 'desktop') id = `D${++this.counters.D}`;
    else id = `M${++this.counters.M}`;
    const now = new Date().toISOString();
    const device = this.getActiveAdbDevice();
    const annotation: UIAnnotation = {
      id,
      author,
      surface: input.surface,
      deviceLabel:
        input.deviceLabel ??
        (input.surface === 'desktop'
          ? `Desktop (${this.config.activeDesktopPresetId})`
          : this.config.mobileBridgeMode === 'adb' && device
            ? device.model
            : this.config.activeMobileProfileId),
      routeOrActivity: input.routeOrActivity ?? routeOf(this.getCurrentUrl(input.surface)),
      rect: clampRect(input.rect),
      comment: String(input.comment ?? '').trim(),
      ...(input.kind && ANNOTATION_KINDS.includes(input.kind) ? { kind: input.kind } : {}),
      status: input.status && STATUSES.includes(input.status) ? input.status : 'open',
      selectedForPrompt: input.selectedForPrompt ?? author === 'user',
      createdAt: now,
      updatedAt: now,
      ...(input.domContext ? { domContext: input.domContext } : {}),
      ...(input.thumbnailDataUrl ? { thumbnailDataUrl: input.thumbnailDataUrl } : {}),
      ...(typeof input.versionName === 'string' && input.versionName.trim() ? { versionName: input.versionName.trim().slice(0, 120) } : {}),
      ...(input.anchor && typeof input.anchor.selector === 'string' && input.anchor.selector.trim()
        ? {
            anchor: {
              selector: input.anchor.selector.slice(0, 400),
              ...(typeof input.anchor.textPreview === 'string' && input.anchor.textPreview ? { textPreview: input.anchor.textPreview.slice(0, 80) } : {}),
              ...(isBox(input.anchor.box) ? { box: pickBox(input.anchor.box) } : {}),
            },
          }
        : {}),
    };
    const links = this.cleanLinks(id, input.linkedIds);
    if (links.length) annotation.linkedIds = links;
    this.annotations.push(annotation);
    this.flush();
    this.emitChanged();
    return { ...annotation };
  }

  /** Only existing, other markings; at most 10. */
  private cleanLinks(selfId: string, ids: unknown): string[] {
    if (!Array.isArray(ids)) return [];
    const known = new Set(this.annotations.map((a) => a.id));
    return [...new Set(ids.filter((x): x is string => typeof x === 'string' && x !== selfId && known.has(x)))].slice(0, 10);
  }

  updateAnnotation(id: string, patch: AnnotationPatch): UIAnnotation | null {
    const idx = this.annotations.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const current = this.annotations[idx]!;
    const next: UIAnnotation = { ...current, updatedAt: new Date().toISOString() };
    if (patch.comment !== undefined) next.comment = String(patch.comment);
    if (patch.kind !== undefined && ANNOTATION_KINDS.includes(patch.kind)) next.kind = patch.kind;
    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) throw new Error(`Ungültiger Status: ${patch.status}`);
      next.status = patch.status;
      if (patch.status === 'resolved') {
        if (current.status !== 'resolved') next.resolvedAt = next.updatedAt;
        next.selectedForPrompt = false;
      } else {
        delete next.resolvedAt;
        delete next.resolutionNote;
      }
    }
    if (patch.resolutionNote !== undefined && next.status === 'resolved') {
      const note = String(patch.resolutionNote).trim().slice(0, 500);
      if (note) next.resolutionNote = note;
    }
    if (patch.selectedForPrompt !== undefined) next.selectedForPrompt = Boolean(patch.selectedForPrompt);
    if (patch.rect !== undefined) next.rect = clampRect(patch.rect);
    if (patch.domContext !== undefined) next.domContext = patch.domContext;
    if (patch.thumbnailDataUrl !== undefined) next.thumbnailDataUrl = patch.thumbnailDataUrl;
    if (patch.routeOrActivity !== undefined) next.routeOrActivity = patch.routeOrActivity;
    if (patch.deviceLabel !== undefined) next.deviceLabel = patch.deviceLabel;
    if (patch.linkedIds !== undefined) {
      const links = this.cleanLinks(id, patch.linkedIds);
      if (links.length) next.linkedIds = links;
      else delete next.linkedIds;
    }
    this.annotations[idx] = next;
    this.flush();
    this.emitChanged();
    return { ...next };
  }

  deleteAnnotation(id: string): boolean {
    const before = this.annotations.length;
    this.annotations = this.annotations.filter((a) => a.id !== id);
    if (this.annotations.length === before) return false;
    this.deletedAnnotations[id] = Date.now();
    this.dropLinksTo(new Set([id]));
    this.flush();
    this.emitChanged();
    return true;
  }

  clearResolvedAnnotations(): number {
    const now = Date.now();
    const removedIds = this.annotations.filter((a) => a.status === 'resolved').map((a) => a.id);
    if (!removedIds.length) return 0;
    this.annotations = this.annotations.filter((a) => a.status !== 'resolved');
    for (const id of removedIds) this.deletedAnnotations[id] = now;
    this.dropLinksTo(new Set(removedIds));
    this.flush();
    this.emitChanged();
    return removedIds.length;
  }

  /** Removes links that point at deleted annotations (no dangling "linked to [D2]"). */
  private dropLinksTo(gone: Set<string>): void {
    this.annotations = this.annotations.map((a) => {
      if (!a.linkedIds?.some((l) => gone.has(l))) return a;
      const linkedIds = a.linkedIds.filter((l) => !gone.has(l));
      const next = { ...a, updatedAt: new Date().toISOString() };
      if (linkedIds.length) next.linkedIds = linkedIds;
      else delete next.linkedIds;
      return next;
    });
  }

  getDeletedAnnotations(): Record<string, number> {
    return { ...this.deletedAnnotations };
  }

  getConfigUpdatedAt(): number {
    return this.configUpdatedAt;
  }

  getCounters(): Counters {
    return { ...this.counters };
  }

  /** Applies merged project state from remote sync without bumping local configUpdatedAt. */
  applySyncedProject(next: {
    annotations: UIAnnotation[];
    deleted: Record<string, number>;
    counters: Counters;
    config?: Partial<WorkbenchConfig>;
    configUpdatedAt?: number;
  }): { changed: boolean; emulationChanged: boolean; dockChanged: boolean } {
    let changed = false;
    let emulationChanged = false;
    let dockChanged = false;
    if (JSON.stringify(next.annotations) !== JSON.stringify(this.annotations)) {
      this.annotations = next.annotations.map((a) => ({ ...a }));
      changed = true;
    }
    if (JSON.stringify(next.deleted) !== JSON.stringify(this.deletedAnnotations)) {
      this.deletedAnnotations = { ...next.deleted };
      changed = true;
    }
    const nextCounters: Counters = {
      D: Math.max(this.counters.D, next.counters.D),
      M: Math.max(this.counters.M, next.counters.M),
      AI: Math.max(this.counters.AI, next.counters.AI),
    };
    if (nextCounters.D !== this.counters.D || nextCounters.M !== this.counters.M || nextCounters.AI !== this.counters.AI) {
      this.counters = nextCounters;
      changed = true;
    }
    if (next.config && typeof next.configUpdatedAt === 'number' && next.configUpdatedAt > this.configUpdatedAt) {
      const prev = this.config;
      this.config = mergeConfig(this.config, next.config);
      this.configUpdatedAt = next.configUpdatedAt;
      changed = true;
      emulationChanged =
        this.config.darkModePreview !== prev.darkModePreview ||
        this.config.activeMobileProfileId !== prev.activeMobileProfileId ||
        this.config.mobileOrientation !== prev.mobileOrientation;
      dockChanged = this.config.desktopPreviewMode !== prev.desktopPreviewMode || this.config.framework !== prev.framework;
    }
    if (changed) {
      this.scheduleSave();
      this.emitChanged();
    }
    return { changed, emulationChanged, dockChanged };
  }

  // ---------------------------------------------------------------- chat

  getChat(): ChatMessage[] {
    return this.chat.map((m) => ({ ...m }));
  }

  addChatMessage(message: ChatMessage): ChatMessage {
    this.chat.push({ ...message });
    if (this.chat.length > MAX_PERSISTED_CHAT * 2) this.chat.splice(0, this.chat.length - MAX_PERSISTED_CHAT);
    this.scheduleSave();
    return { ...message };
  }

  /** Updates a message in place. `persist=false` for streaming deltas (saved on completion). */
  updateChatMessage(id: string, patch: Partial<ChatMessage>, persist = true): ChatMessage | null {
    const idx = this.chat.findIndex((m) => m.id === id);
    if (idx < 0) return null;
    this.chat[idx] = { ...this.chat[idx]!, ...patch, id };
    if (persist) this.scheduleSave();
    return { ...this.chat[idx]! };
  }

  getChatSessionId(): string | null {
    return this.chatSessionId;
  }

  setChatSessionId(id: string | null): void {
    this.chatSessionId = id;
    this.scheduleSave();
  }

  clearChat(): ChatMessage[] {
    this.chat = [];
    this.chatSessionId = null;
    this.scheduleSave();
    this.emit('chat', []);
    return [];
  }

  // --------------------------------------------------------- persistence

  private emitChanged(): void {
    if (this.emitScheduled) return;
    this.emitScheduled = true;
    setImmediate(() => {
      this.emitScheduled = false;
      this.emit('changed', this.getSnapshot());
    });
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Writes pending state synchronously (also called on quit). */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      this.writeIfChanged(path.join(this.userDataDir, USER_CONFIG_FILE_NAME), this.user);
    } catch (err) {
      console.error('[workbench] could not save user config', err);
    }
    const projectPath = this.config.projectPath;
    if (!projectPath || !isDirectory(projectPath)) return;
    const { projectPath: _p, ...config } = this.config;
    const cutoff = Date.now() - 30 * 86_400_000;
    const deleted = Object.fromEntries(Object.entries(this.deletedAnnotations).filter(([, ts]) => ts > cutoff));
    const file: ProjectFile = {
      version: 1,
      config,
      configUpdatedAt: this.configUpdatedAt,
      annotations: this.annotations,
      ...(Object.keys(deleted).length ? { deletedAnnotations: deleted } : {}),
      chat: this.chat.slice(-MAX_PERSISTED_CHAT),
      counters: this.counters,
      chatSessionId: this.chatSessionId,
    };
    try {
      this.writeIfChanged(path.join(projectPath, PROJECT_FILE_NAME), file);
    } catch (err) {
      console.error('[workbench] could not save project file', err);
    }
  }

  /** Last text written per file: a save only touches the disk for the areas that really changed. */
  private readonly written = new Map<string, string>();

  private writeIfChanged(file: string, data: unknown): void {
    const text = JSON.stringify(data, null, 2);
    if (this.written.get(file) === text) return;
    writeJsonText(file, text);
    this.written.set(file, text);
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function routeOf(url: string): string {
  if (!url) return '/';
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}${u.hash}` || '/';
  } catch {
    return url;
  }
}

function isBox(b: unknown): b is { x: number; y: number; width: number; height: number } {
  if (!b || typeof b !== 'object') return false;
  const o = b as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every((k) => typeof o[k] === 'number' && Number.isFinite(o[k] as number));
}

function pickBox(b: { x: number; y: number; width: number; height: number }) {
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}
