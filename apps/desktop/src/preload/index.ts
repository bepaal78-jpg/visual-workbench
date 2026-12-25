/**
 * Preload (compiled as CommonJS via src/preload/package.json – Electron only loads
 * ESM preloads with a .mjs extension). Exposes `window.workbench`.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { IPC_CHANNELS as CoreIpcChannels } from '@visual-workbench/core' with { 'resolution-mode': 'import' };
import type { BuildToolsStatus, ChatTermEvent, PhoneInstallStatus, ServerPickFolderRequest, SurfaceType } from '@visual-workbench/core' with { 'resolution-mode': 'import' };
import type { AdbStreamEvent, AiActivityView, AppUpdateState, ChatEvent, DetachablePanel, NativeDockView, PreviewFreezeEvent, PreviewRemountEvent, T3EmbedState, T3SyncState, Unsubscribe, VersionView, WhiteboardEvent, WorkbenchApi } from './api.js';

/**
 * Local copy of IPC_CHANNELS: the core package is ESM-only and cannot be required from
 * a CommonJS preload. The type annotation guarantees it stays identical to core.
 */
const IPC: typeof CoreIpcChannels = {
  STATE_GET: 'workbench:state:get',
  STATE_CHANGED: 'workbench:state:changed',
  CONFIG_UPDATE: 'workbench:config:update',
  PROJECT_PICK_FOLDER: 'workbench:project:pick-folder',
  PROJECT_OPEN: 'workbench:project:open',
  PROJECT_CREATE: 'workbench:project:create',
  PROJECT_REFRESH_CATALOG: 'workbench:project:refresh-catalog',
  TARGET_SELECT: 'workbench:target:select',
  DEV_START: 'workbench:dev:start',
  DEV_STOP: 'workbench:dev:stop',
  DEV_RESTART: 'workbench:dev:restart',
  DEV_LOGS_GET: 'workbench:dev:logs:get',
  DEV_LOG_EVENT: 'workbench:dev:log:event',
  PREVIEW_CAPTURE: 'workbench:preview:capture',
  PREVIEW_INSPECT: 'workbench:preview:inspect',
  PREVIEW_INTERACT: 'workbench:preview:interact',
  PREVIEW_NAVIGATE: 'workbench:preview:navigate',
  ANNOTATION_ADD: 'workbench:annotation:add',
  ANNOTATION_UPDATE: 'workbench:annotation:update',
  ANNOTATION_DELETE: 'workbench:annotation:delete',
  ANNOTATION_CLEAR_RESOLVED: 'workbench:annotation:clear-resolved',
  ADB_REFRESH: 'workbench:adb:refresh',
  ADB_SELECT: 'workbench:adb:select',
  ADB_COMMAND: 'workbench:adb:command',
  CHAT_SEND: 'workbench:chat:send',
  CHAT_EVENT: 'workbench:chat:event',
  CHAT_HISTORY: 'workbench:chat:history',
  CHAT_NEW_THREAD: 'workbench:chat:new-thread',
  T3_CHECK_CONNECTION: 'workbench:t3:check-connection',
  T3_SYNC_GET: 'workbench:t3:sync-get',
  T3_SYNC_EVENT: 'workbench:t3:sync-event',
  CHAT_THREAD_SELECT: 'workbench:chat:select-thread',
  T3_EMBED_GET: 'workbench:t3:embed-get',
  T3_EMBED_EVENT: 'workbench:t3:embed-event',
  T3_EMBED_RETRY: 'workbench:t3:embed-retry',
  T3_EMBED_SHORTCUT: 'workbench:t3:embed-shortcut',
  PROJECT_FOLLOW_APPLY: 'workbench:project:follow-apply',
  ANNOTATIONS_SEND_TO_OPEN_CHAT: 'workbench:annotations:send-open-chat',
  ADB_OPEN_ON_DEVICE: 'workbench:adb:open-on-device',
  ADB_INSTALL_APK: 'workbench:adb:install-apk',
  PHONE_INSTALL: 'workbench:phone:install',
  PHONE_INSTALL_EVENT: 'workbench:phone:install-event',
  BUILD_TOOLS: 'workbench:build-tools',
  BUILD_TOOLS_EVENT: 'workbench:build-tools:event',
  ADB_CONNECT: 'workbench:adb:connect',
  ADB_STREAM_START: 'workbench:adb:stream-start',
  ADB_STREAM_STOP: 'workbench:adb:stream-stop',
  ADB_STREAM_EVENT: 'workbench:adb:stream-event',
  VERSIONS_LIST: 'workbench:versions:list',
  VERSIONS_OPEN: 'workbench:versions:open',
  VERSIONS_MAKE_LIVE: 'workbench:versions:make-live',
  VERSIONS_RENAME: 'workbench:versions:rename',
  VERSIONS_OPEN_DIRECT: 'workbench:versions:open-direct',
  WINDOW_DETACH: 'workbench:window:detach',
  WINDOW_ATTACH: 'workbench:window:attach',
  WINDOW_DETACHED_GET: 'workbench:window:detached-get',
  WINDOW_DETACHED_EVENT: 'workbench:window:detached-event',
  VERSIONS_VIEW_SET: 'workbench:versions:view-set',
  VERSIONS_VIEW_EVENT: 'workbench:versions:view-event',
  UI_CONTEXT_SET: 'workbench:ui:context-set',
  UI_SHOW_SURFACE_EVENT: 'workbench:ui:show-surface-event',
  UPDATE_GET: 'workbench:update:get',
  UPDATE_EVENT: 'workbench:update:event',
  UPDATE_CHECK: 'workbench:update:check',
  UPDATE_RESTART: 'workbench:update:restart',
  PREVIEW_ORIGIN_GET: 'workbench:preview-origin:get',
  PREVIEW_ORIGIN_SET: 'workbench:preview-origin:set',
  APP_RELAUNCH: 'workbench:app:relaunch',
  AI_ACTIVITY_GET: 'workbench:ai:activity-get',
  AI_ACTIVITY_EVENT: 'workbench:ai:activity-event',
  AI_STEP_THUMB_EVENT: 'workbench:ai:step-thumb-event',
  PREVIEW_FREEZE_EVENT: 'workbench:preview:freeze-event',
  PREVIEW_REMOUNT_EVENT: 'workbench:preview:remount-event',
  PERF_GET: 'workbench:perf:get',
  NATIVE_DOCK_GET: 'workbench:native-dock:get',
  NATIVE_DOCK_EVENT: 'workbench:native-dock:event',
  NATIVE_DOCK_BOUNDS: 'workbench:native-dock:bounds',
  NATIVE_DOCK_ACTION: 'workbench:native-dock:action',
  WHITEBOARD_GET: 'workbench:whiteboard:get',
  WHITEBOARD_SAVE: 'workbench:whiteboard:save',
  WHITEBOARD_EVENT: 'workbench:whiteboard:event',
  CHAT_TOOLS_DETECT: 'workbench:chat-tools:detect',
  CHAT_TERM_OPEN: 'workbench:chat-term:open',
  CHAT_TERM_WRITE: 'workbench:chat-term:write',
  CHAT_TERM_RESIZE: 'workbench:chat-term:resize',
  CHAT_TERM_FOCUS: 'workbench:chat-term:focus',
  CHAT_TERM_KILL: 'workbench:chat-term:kill',
  CHAT_TERM_EVENT: 'workbench:chat-term:event',
  SERVERS_LIST: 'workbench:servers:list',
  SERVERS_SAVE: 'workbench:servers:save',
  SERVERS_REMOVE: 'workbench:servers:remove',
  SERVERS_TEST: 'workbench:servers:test',
  SERVERS_LIST_DIRS: 'workbench:servers:list-dirs',
  SERVERS_OPEN: 'workbench:servers:open',
  SERVERS_PICK_FOLDER: 'workbench:servers:pick-folder',
};

function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_event: IpcRendererEvent, payload: T): void => {
    try {
      cb(payload);
    } catch (err) {
      console.error(`[workbench] listener for ${channel} failed`, err);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const invoke = ipcRenderer.invoke.bind(ipcRenderer);

const api: WorkbenchApi = {
  getState: () => invoke(IPC.STATE_GET),
  onStateChanged: (cb) => subscribe(IPC.STATE_CHANGED, cb),

  updateConfig: (patch) => invoke(IPC.CONFIG_UPDATE, patch),
  pickProjectFolder: () => invoke(IPC.PROJECT_PICK_FOLDER),
  openProject: (projectPath) => invoke(IPC.PROJECT_OPEN, projectPath),
  createProject: (input) => invoke(IPC.PROJECT_CREATE, input),
  refreshProjectCatalog: () => invoke(IPC.PROJECT_REFRESH_CATALOG),
  selectTarget: (targetId) => invoke(IPC.TARGET_SELECT, targetId),

  startDev: () => invoke(IPC.DEV_START),
  stopDev: () => invoke(IPC.DEV_STOP),
  restartDev: () => invoke(IPC.DEV_RESTART),
  getLogs: () => invoke(IPC.DEV_LOGS_GET),
  // Main batches log entries (array) to keep IPC cheap under heavy output.
  onLogEvent: (cb) =>
    subscribe<Parameters<typeof cb>[0] | Parameters<typeof cb>[0][]>(IPC.DEV_LOG_EVENT, (payload) => {
      if (Array.isArray(payload)) for (const entry of payload) cb(entry);
      else cb(payload);
    }),

  capturePreview: (surface, includeAnnotations = false) => invoke(IPC.PREVIEW_CAPTURE, surface, includeAnnotations),
  inspectPreview: (surface) => invoke(IPC.PREVIEW_INSPECT, surface),
  interactPreview: (payload) => invoke(IPC.PREVIEW_INTERACT, payload),
  navigatePreview: (surface, url) => invoke(IPC.PREVIEW_NAVIGATE, surface, url),

  addAnnotation: (input) => invoke(IPC.ANNOTATION_ADD, input),
  updateAnnotation: (id, patch) => invoke(IPC.ANNOTATION_UPDATE, id, patch),
  deleteAnnotation: (id) => invoke(IPC.ANNOTATION_DELETE, id),
  clearResolvedAnnotations: () => invoke(IPC.ANNOTATION_CLEAR_RESOLVED),

  refreshAdb: () => invoke(IPC.ADB_REFRESH),
  selectAdbDevice: (serial) => invoke(IPC.ADB_SELECT, serial),
  sendAdbCommand: (action) => invoke(IPC.ADB_COMMAND, action),
  adbOpenOnDevice: (input) => invoke(IPC.ADB_OPEN_ON_DEVICE, input ?? {}),
  adbInstallApk: (input) => invoke(IPC.ADB_INSTALL_APK, input ?? {}),
  phoneInstall: (input) => invoke(IPC.PHONE_INSTALL, input ?? {}),
  onPhoneInstall: (cb) => subscribe<PhoneInstallStatus>(IPC.PHONE_INSTALL_EVENT, cb),
  buildTools: (action) => invoke(IPC.BUILD_TOOLS, action ?? 'status'),
  onBuildTools: (cb) => subscribe<BuildToolsStatus>(IPC.BUILD_TOOLS_EVENT, cb),
  adbConnect: (input) => invoke(IPC.ADB_CONNECT, input),
  startAdbStream: (serial) => invoke(IPC.ADB_STREAM_START, serial),
  stopAdbStream: () => invoke(IPC.ADB_STREAM_STOP),
  onAdbStream: (cb) => subscribe<AdbStreamEvent>(IPC.ADB_STREAM_EVENT, cb),

  listVersions: (refresh) => invoke(IPC.VERSIONS_LIST, !!refresh),
  openVersion: (id) => invoke(IPC.VERSIONS_OPEN, id),
  makeVersionLive: (id) => invoke(IPC.VERSIONS_MAKE_LIVE, id),
  renameVersion: (id, name) => invoke(IPC.VERSIONS_RENAME, id, name),
  openVersionDirect: (id) => invoke(IPC.VERSIONS_OPEN_DIRECT, id),
  detachPanel: (panel) => invoke(IPC.WINDOW_DETACH, panel),
  attachPanel: (panel) => invoke(IPC.WINDOW_ATTACH, panel),
  getDetachedPanels: () => invoke(IPC.WINDOW_DETACHED_GET),
  onDetachedPanels: (cb) => subscribe<DetachablePanel[]>(IPC.WINDOW_DETACHED_EVENT, cb),
  reportVersionView: (view) => invoke(IPC.VERSIONS_VIEW_SET, view),
  onVersionView: (cb) => subscribe<VersionView>(IPC.VERSIONS_VIEW_EVENT, cb),
  reportUiContext: (ctx) => invoke(IPC.UI_CONTEXT_SET, ctx),
  onShowSurface: (cb) => subscribe<SurfaceType>(IPC.UI_SHOW_SURFACE_EVENT, cb),
  getUpdateState: () => invoke(IPC.UPDATE_GET),
  onUpdateState: (cb) => subscribe<AppUpdateState>(IPC.UPDATE_EVENT, cb),
  checkForUpdates: () => invoke(IPC.UPDATE_CHECK),
  restartToUpdate: () => invoke(IPC.UPDATE_RESTART),
  getPreviewOrigin: () => invoke(IPC.PREVIEW_ORIGIN_GET),
  setPreviewOrigin: (origin: string) => invoke(IPC.PREVIEW_ORIGIN_SET, origin),
  relaunchApp: () => invoke(IPC.APP_RELAUNCH),
  getAiActivity: () => invoke(IPC.AI_ACTIVITY_GET),
  onAiActivity: (cb) => subscribe<AiActivityView>(IPC.AI_ACTIVITY_EVENT, cb),
  onAiStepThumb: (cb) => subscribe<{ id: string; dataUrl: string }>(IPC.AI_STEP_THUMB_EVENT, cb),
  onPreviewFreeze: (cb) => subscribe<PreviewFreezeEvent>(IPC.PREVIEW_FREEZE_EVENT, cb),
  onPreviewRemount: (cb) => subscribe<PreviewRemountEvent>(IPC.PREVIEW_REMOUNT_EVENT, cb),
  getPerf: () => invoke(IPC.PERF_GET),
  getNativeDock: () => invoke(IPC.NATIVE_DOCK_GET),
  onNativeDock: (cb) => subscribe<NativeDockView>(IPC.NATIVE_DOCK_EVENT, cb),
  setNativeDockBounds: (bounds) => invoke(IPC.NATIVE_DOCK_BOUNDS, bounds),
  nativeDockAction: (action) => invoke(IPC.NATIVE_DOCK_ACTION, action),
  getWhiteboard: (slot) => invoke(IPC.WHITEBOARD_GET, slot),
  saveWhiteboard: (key, board) => invoke(IPC.WHITEBOARD_SAVE, key, board),
  onWhiteboard: (cb) => subscribe<WhiteboardEvent>(IPC.WHITEBOARD_EVENT, cb),
  detectChatTools: (refresh) => invoke(IPC.CHAT_TOOLS_DETECT, !!refresh),
  openChatTerm: (input) => invoke(IPC.CHAT_TERM_OPEN, input),
  writeChatTerm: (id, data) => invoke(IPC.CHAT_TERM_WRITE, id, data),
  resizeChatTerm: (id, cols, rows) => invoke(IPC.CHAT_TERM_RESIZE, id, cols, rows),
  focusChatTerm: (id) => invoke(IPC.CHAT_TERM_FOCUS, id),
  killChatTerm: (id) => invoke(IPC.CHAT_TERM_KILL, id),
  onChatTerm: (cb) => subscribe<ChatTermEvent>(IPC.CHAT_TERM_EVENT, cb),
  listServers: () => invoke(IPC.SERVERS_LIST),
  saveServer: (input) => invoke(IPC.SERVERS_SAVE, input),
  removeServer: (id) => invoke(IPC.SERVERS_REMOVE, id),
  testServer: (input) => invoke(IPC.SERVERS_TEST, input),
  listServerDirs: (id, dir) => invoke(IPC.SERVERS_LIST_DIRS, id, dir),
  openServerFolder: (id, dir) => invoke(IPC.SERVERS_OPEN, id, dir),
  onServerPickFolder: (cb) => subscribe<ServerPickFolderRequest>(IPC.SERVERS_PICK_FOLDER, cb),

  getChatHistory: () => invoke(IPC.CHAT_HISTORY),
  sendChatMessage: (payload) => invoke(IPC.CHAT_SEND, payload),
  newChatThread: () => invoke(IPC.CHAT_NEW_THREAD),
  onChatEvent: (cb) => subscribe<ChatEvent>(IPC.CHAT_EVENT, cb),
  checkT3Connection: () => invoke(IPC.T3_CHECK_CONNECTION),
  getT3Sync: () => invoke(IPC.T3_SYNC_GET),
  onT3SyncChanged: (cb) => subscribe<T3SyncState>(IPC.T3_SYNC_EVENT, cb),
  selectChatThread: (threadId) => invoke(IPC.CHAT_THREAD_SELECT, threadId),
  applyProjectFollow: () => invoke(IPC.PROJECT_FOLLOW_APPLY),
  sendAnnotationsToOpenChat: (input) => invoke(IPC.ANNOTATIONS_SEND_TO_OPEN_CHAT, input),

  getT3Embed: () => invoke(IPC.T3_EMBED_GET),
  onT3EmbedChanged: (cb) => subscribe<T3EmbedState>(IPC.T3_EMBED_EVENT, cb),
  retryT3Embed: () => invoke(IPC.T3_EMBED_RETRY),
  onT3EmbedShortcut: (cb) => subscribe<string>(IPC.T3_EMBED_SHORTCUT, cb),
};

contextBridge.exposeInMainWorld('workbench', api);
