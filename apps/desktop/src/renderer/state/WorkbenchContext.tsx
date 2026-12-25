import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BUILTIN_MOBILE_PRESETS,
  type ChatMessage,
  type DevServerLogEntry,
  type DeviceProfile,
  type InteractionMode,
  type UIAnnotation,
  type WorkbenchConfig,
  type WorkbenchStateSnapshot,
  hotkeyToEventInit,
  translateText,
} from '@visual-workbench/core';
import {
  getWorkbenchApi,
  isWorkbenchBridgeAvailable,
  type NewAnnotationInput,
  type T3EmbedState,
  type T3SyncState,
  type WorkbenchApi,
} from '../types/workbenchApi';
import { usePersistentState } from '../hooks/usePersistentState';
import { applyUiLanguage } from '../lib/domI18n';
import { useWindowSize } from '../hooks/useWindowWidth';

/** Window width from which the 4-panel 21:9 layout is used in `auto` mode … */
export const ULTRAWIDE_BREAKPOINT = 1700;
/** … if the window is also wide in shape (21:9 ≈ 2.37; 16:9 ≈ 1.78, 16:10 = 1.6 keep tabs + drawer). */
export const ULTRAWIDE_MIN_RATIO = 1.95;

/** Screen format of this device (for labels): 21:9 ultrawide, 16:9 or 16:10 / taller laptops. */
export type ScreenFormat = '21:9' | '16:9' | '16:10';

export function screenFormatOf(width: number, height: number): ScreenFormat {
  const r = height > 0 ? width / height : 16 / 9;
  if (r >= 2.05) return '21:9';
  if (r >= 1.7) return '16:9';
  return '16:10';
}

/** `auto` layout: 4 panels only where there is room in both width and shape. */
export function autoLayoutFor(width: number, height: number): ResolvedLayout {
  return width >= ULTRAWIDE_BREAKPOINT && width / Math.max(1, height) >= ULTRAWIDE_MIN_RATIO ? 'ultrawide_21_9' : 'standard_16_9';
}
const MAX_LOGS = 1500;

export type ResolvedLayout = 'ultrawide_21_9' | 'standard_16_9';
/**
 * 21:9 arrangement, named after where the bottom bar (logs, queue, settings) sits:
 * `no_bottom` = no bottom bar, `mobile_full` = bottom bar only under the desktop preview
 * (phone full height), `bottom_wide` = bottom bar across desktop + phone.
 */
export type UltrawideArrangement = 'no_bottom' | 'mobile_full' | 'bottom_wide';
export type BottomTab = 'queue' | 'devserver' | 'ai' | 'settings';

export interface Toast {
  id: number;
  tone: 'info' | 'ok' | 'error';
  text: string;
}

interface WorkbenchContextValue {
  api: WorkbenchApi;
  isBridge: boolean;
  isElectron: boolean;
  state: WorkbenchStateSnapshot | null;
  loadError: string | null;
  /** Try to load the initial snapshot again (after `loadError`). */
  retryLoad: () => void;
  chat: ChatMessage[];
  /** Live mirror of T3 Code (null until loaded / without T3). */
  t3Sync: T3SyncState | null;
  /** Embedded real T3 Code UI (left half of the window). */
  t3Embed: T3EmbedState | null;
  retryT3Embed: () => Promise<void>;
  /** Opens a T3 thread in the chat (null = new thread). */
  selectChatThread: (threadId: string | null) => Promise<void>;

  windowWidth: number;
  resolvedLayout: ResolvedLayout;
  /** Format of the screen the window is on (16:10 laptops get the compact header). */
  screenFormat: ScreenFormat;
  ultrawideArrangement: UltrawideArrangement;
  setUltrawideArrangement: (mode: UltrawideArrangement) => void;

  interactionMode: InteractionMode;
  setInteractionMode: (mode: InteractionMode) => void;
  toggleInteractionMode: () => void;

  bottomTab: BottomTab;
  setBottomTab: (tab: BottomTab) => void;

  flashAnnotationId: string | null;
  focusAnnotation: (id: string) => void;
  /** Last focus request (list / chat click): the preview of that marking opens its page and scrolls to it. */
  annotationFocus: { id: string; n: number } | null;

  customDevices: DeviceProfile[];
  addCustomDevice: (device: Omit<DeviceProfile, 'id' | 'isCustom'>) => void;
  removeCustomDevice: (id: string) => void;
  allMobileProfiles: DeviceProfile[];

  splitZoomFactor: number;
  setSplitZoomFactor: (factor: number) => void;

  chatModel: string;
  setChatModel: (model: string) => void;
  chatReasoning: string;
  setChatReasoning: (reasoning: string) => void;
  newChatThread: () => Promise<void>;

  toasts: Toast[];
  notify: (tone: Toast['tone'], text: string) => void;
  dismissToast: (id: number) => void;

  /** Wraps an API call: errors become toasts, result is returned or null. */
  run: <T>(label: string, fn: () => Promise<T>) => Promise<T | null>;

  updateConfig: (patch: Partial<WorkbenchConfig>) => Promise<void>;
  addAnnotation: (input: NewAnnotationInput) => Promise<UIAnnotation | null>;
  updateAnnotation: (id: string, patch: Partial<UIAnnotation>) => Promise<void>;
  deleteAnnotation: (id: string) => Promise<void>;
  sendToChat: (payload: { content: string; annotationIds: string[] }) => Promise<boolean>;
  sendSelectedAnnotations: (extraText?: string) => Promise<boolean>;
  /** One click: all selected (or the given) markings → the chat open in the T3 panel (local or server). */
  sendAnnotationsToOpenChat: (annotationIds?: string[], extraText?: string) => Promise<boolean>;
  /** Follow the open chat to its project now (stops a running dev server). */
  applyProjectFollow: () => Promise<void>;
  openProjectDialog: () => Promise<void>;
  openProjectPath: (projectPath: string) => Promise<void>;
  createNewProject: (input: { name: string; template?: 'web-html' | 'vite-react' | 'empty' }) => Promise<boolean>;
  refreshProjects: () => Promise<void>;
  selectTarget: (targetId: string) => Promise<void>;
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);
/** Dev-server log lines change many times a second, so only their readers subscribe to them. */
const WorkbenchLogsContext = createContext<DevServerLogEntry[]>([]);

function upsertMessage(list: ChatMessage[], msg: ChatMessage): ChatMessage[] {
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx === -1) return [...list, msg];
  const next = list.slice();
  next[idx] = msg;
  return next;
}

export function buildAnnotationPrompt(annotations: UIAnnotation[], extraText = ''): string {
  const lines = annotations.map((a) => {
    const where = [a.versionName ? `Version „${a.versionName}“` : null, a.deviceLabel, a.routeOrActivity].filter(Boolean).join(' · ');
    const target = a.domContext?.componentName
      ? ` <${a.domContext.componentName}>`
      : a.domContext?.selector
        ? ` \`${a.domContext.selector}\``
        : '';
    const links = a.linkedIds?.length ? ` (verbunden mit ${a.linkedIds.map((l) => `[${l}]`).join(', ')})` : '';
    return `- [${a.id}] (${where})${target}${links}: ${a.comment || '(ohne Kommentar)'}`;
  });
  // Linked markings that are not in the selection still matter as reference ("style like [D3]").
  const ids = new Set(annotations.map((a) => a.id));
  const refs = [...new Set(annotations.flatMap((a) => a.linkedIds ?? []))].filter((id) => !ids.has(id));
  if (refs.length) lines.push(`(Referenzen: ${refs.map((r) => `[${r}]`).join(', ')} – Details per workbench_get_annotations)`);
  const head = extraText.trim() || 'Bitte setze folgende visuelle Anmerkungen um:';
  return `${head}\n\n${lines.join('\n')}`;
}

export function WorkbenchProvider({ children }: { children: ReactNode }) {
  const api = useMemo(() => getWorkbenchApi(), []);
  const isBridge = useMemo(() => isWorkbenchBridgeAvailable(), []);
  const isElectron = useMemo(() => /\bElectron\//.test(navigator.userAgent), []);

  const [state, setState] = useState<WorkbenchStateSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [logs, setLogs] = useState<DevServerLogEntry[]>([]);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [t3Sync, setT3Sync] = useState<T3SyncState | null>(null);
  const [t3Embed, setT3Embed] = useState<T3EmbedState | null>(null);
  const [interactionMode, setInteractionMode] = useState<InteractionMode>('interact');
  const [storedArrangement, setUltrawideArrangement] = usePersistentState<UltrawideArrangement>(
    '21x9:arrangement',
    'mobile_full',
  );
  // Older builds also had 'desktop_full'; anything unknown falls back to "bar only under desktop".
  const ultrawideArrangement: UltrawideArrangement =
    storedArrangement === 'no_bottom' || storedArrangement === 'bottom_wide' ? storedArrangement : 'mobile_full';
  const [bottomTab, setBottomTab] = usePersistentState<BottomTab>('bottomTab', 'queue');
  const [flashAnnotationId, setFlashAnnotationId] = useState<string | null>(null);
  const [annotationFocus, setAnnotationFocus] = useState<{ id: string; n: number } | null>(null);
  const [customDevices, setCustomDevices] = usePersistentState<DeviceProfile[]>('customDevices', []);
  const [splitZoomFactor, setSplitZoomFactor] = usePersistentState<number>('splitZoomFactor', 0.6);
  const [chatModel, setChatModel] = usePersistentState<string>('chatModel', 'claude-opus-5-5');
  const [chatReasoning, setChatReasoning] = usePersistentState<string>('chatReasoning', 'high');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);
  const flashTimer = useRef<number | undefined>(undefined);
  const stateRef = useRef<WorkbenchStateSnapshot | null>(null);
  stateRef.current = state;

  const windowSize = useWindowSize();
  const screenFormat = screenFormatOf(window.screen?.width || windowSize.width, window.screen?.height || windowSize.height);
  const uiLanguage = state?.config.language;
  const loaded = state !== null;
  useEffect(() => {
    if (loaded) applyUiLanguage(uiLanguage);
  }, [loaded, uiLanguage]);
  const layoutMode = state?.config.layoutMode ?? 'auto';
  const resolvedLayout: ResolvedLayout =
    layoutMode === 'ultrawide_21_9'
      ? 'ultrawide_21_9'
      : layoutMode === 'standard_16_9'
        ? 'standard_16_9'
        : autoLayoutFor(windowSize.width, windowSize.height);

  // ---- toasts --------------------------------------------------------------
  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const notify = useCallback(
    (tone: Toast['tone'], text: string) => {
      const id = ++toastSeq.current;
      // Electron wraps main-process errors ("Error invoking remote method 'x': Error: …"): show only the message.
      text = text.replace(/Error invoking remote method '[^']+': (?:Error: )?/g, '');
      // ToastItem owns the auto-dismiss timer (one timer per toast, cleared on unmount).
      setToasts((t) => [...t.slice(-3), { id, tone, text }]);
    },
    [],
  );

  const run = useCallback(
    async <T,>(label: string, fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).replace(/Error invoking remote method '[^']+': (?:Error: )?/g, '');
        console.error(`[workbench] ${label}`, e);
        // Translate both halves on their own: the combined string matches no dictionary entry.
        notify('error', `${translateText(label)}: ${translateText(msg)}`);
        return null;
      }
    },
    [notify],
  );

  // ---- bootstrap + subscriptions -------------------------------------------
  const loadState = useCallback(
    () =>
      api.getState().then(
        // A pushed snapshot may have arrived in the meantime; that one is newer.
        (s) => setState((prev) => prev ?? s),
        (e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)),
      ),
    [api],
  );
  const retryLoad = useCallback(() => {
    setLoadError(null);
    void loadState();
  }, [loadState]);

  useEffect(() => {
    let alive = true;
    void loadState();
    api
      .getLogs()
      .then((l) => alive && setLogs(l.slice(-MAX_LOGS)))
      .catch(() => undefined);
    api
      .getChatHistory()
      .then((h) => alive && setChat(h))
      .catch(() => undefined);

    api
      .getT3Sync?.()
      .then((s) => alive && setT3Sync(s))
      .catch(() => undefined);
    const offSync = api.onT3SyncChanged?.((s) => setT3Sync(s)) ?? (() => undefined);
    api
      .getT3Embed?.()
      .then((s) => alive && setT3Embed(s))
      .catch(() => undefined);
    const offEmbed = api.onT3EmbedChanged?.((s) => setT3Embed(s)) ?? (() => undefined);
    // Workbench shortcuts pressed while the T3 UI or a preview has keyboard focus (webviews swallow keys).
    const offEmbedKey =
      api.onT3EmbedShortcut?.((combo) => {
        const init = hotkeyToEventInit(combo);
        if (init) window.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
      }) ?? (() => undefined);

    const offState = api.onStateChanged((s) => setState(s));
    const offLog = api.onLogEvent((entry) =>
      setLogs((prev) => {
        const next = prev.length >= MAX_LOGS ? prev.slice(prev.length - MAX_LOGS + 1) : prev.slice();
        next.push(entry);
        return next;
      }),
    );
    const offChat = api.onChatEvent((payload) => {
      if ('type' in payload) {
        if (payload.type === 'history') {
          setChat(payload.messages);
        } else if (payload.type === 'message' || payload.type === 'done') {
          setChat((prev) => upsertMessage(prev, payload.message));
        } else if (payload.type === 'delta') {
          setChat((prev) =>
            prev.map((m) => (m.id === payload.messageId ? { ...m, content: payload.content } : m)),
          );
        } else if (payload.type === 'error') {
          notify('error', payload.error);
          if (payload.messageId) {
            setChat((prev) =>
              prev.map((m) =>
                m.id === payload.messageId
                  ? { ...m, content: m.content || `Fehler: ${payload.error}` }
                  : m,
              ),
            );
          }
        }
        return;
      }
      setChat((prev) => upsertMessage(prev, payload));
    });
    return () => {
      alive = false;
      offState();
      offLog();
      offChat();
      offSync();
      offEmbed();
      offEmbedKey();
    };
  }, [api, loadState, notify]);

  // ---- actions -------------------------------------------------------------
  const updateConfig = useCallback(
    async (patch: Partial<WorkbenchConfig>) => {
      const next = await run('Einstellung speichern', () => api.updateConfig(patch));
      if (next) setState(next);
    },
    [api, run],
  );

  const addAnnotation = useCallback(
    (input: NewAnnotationInput) => run('Markierung speichern', () => api.addAnnotation(input)),
    [api, run],
  );

  /** Optimistic changes the main process refused: show what is really stored. */
  const restoreAnnotations = useCallback(async () => {
    const fresh = await api.getState().catch(() => null);
    if (fresh) setState(fresh);
  }, [api]);

  const updateAnnotation = useCallback(
    async (id: string, patch: Partial<UIAnnotation>) => {
      // optimistic update for snappy checkboxes / inline edits
      setState((s) =>
        s ? { ...s, annotations: s.annotations.map((a) => (a.id === id ? { ...a, ...patch, id } : a)) } : s,
      );
      const saved = await run('Markierung aktualisieren', () => api.updateAnnotation(id, patch));
      if (saved === null) await restoreAnnotations();
    },
    [api, restoreAnnotations, run],
  );

  const deleteAnnotation = useCallback(
    async (id: string) => {
      setState((s) => (s ? { ...s, annotations: s.annotations.filter((a) => a.id !== id) } : s));
      const deleted = await run('Markierung löschen', () => api.deleteAnnotation(id));
      if (deleted === null) await restoreAnnotations();
    },
    [api, restoreAnnotations, run],
  );

  const retryT3Embed = useCallback(async () => {
    if (!api.retryT3Embed) return;
    const next = await run('Chat laden', () => api.retryT3Embed!());
    if (next) setT3Embed(next);
  }, [api, run]);

  const sendToChat = useCallback(
    async ({ content, annotationIds }: { content: string; annotationIds: string[] }) => {
      const msg = await run('An den Chat senden', () =>
        api.sendChatMessage({
          content,
          annotationIds,
          model: chatModel || undefined,
          reasoning: chatReasoning || undefined,
        }),
      );
      if (!msg) return false;
      setChat((prev) => upsertMessage(prev, msg));
      for (const id of annotationIds) {
        const a = stateRef.current?.annotations.find((x) => x.id === id);
        if (a?.selectedForPrompt) void updateAnnotation(id, { selectedForPrompt: false });
      }
      return true;
    },
    [api, run, chatModel, chatReasoning, updateAnnotation],
  );

  const selectChatThread = useCallback(
    async (threadId: string | null) => {
      if (!api.selectChatThread) return;
      const history = await run('Thread öffnen', () => api.selectChatThread!(threadId));
      if (history) setChat(history);
    },
    [api, run],
  );

  const newChatThread = useCallback(async () => {
    const empty = await run('Neuer Thread', () => api.newChatThread());
    if (empty) setChat(empty);
  }, [api, run]);

  const sendSelectedAnnotations = useCallback(
    async (extraText = '') => {
      const selected = (stateRef.current?.annotations ?? []).filter(
        (a) => a.selectedForPrompt && a.status !== 'resolved',
      );
      if (!selected.length) {
        notify('info', 'Keine Markierungen ausgewählt.');
        return false;
      }
      const ok = await sendToChat({
        content: buildAnnotationPrompt(selected, extraText),
        annotationIds: selected.map((a) => a.id),
      });
      if (ok) notify('ok', `${selected.length} Markierung(en) an den Chat gesendet.`);
      return ok;
    },
    [notify, sendToChat],
  );

  const sendAnnotationsToOpenChat = useCallback(
    async (annotationIds?: string[], extraText = '') => {
      if (!api.sendAnnotationsToOpenChat) return sendSelectedAnnotations(extraText);
      let timeout: number | undefined;
      const res = await run('An den Chat senden', () =>
        Promise.race([
          api.sendAnnotationsToOpenChat!({ ...(annotationIds?.length ? { annotationIds } : {}), ...(extraText ? { extraText } : {}) }),
          new Promise<never>((_, reject) => {
            timeout = window.setTimeout(() => reject(new Error('Zeitüberschreitung beim Senden (25 s)')), 25_000);
          }),
        ]).finally(() => window.clearTimeout(timeout)),
      );
      if (!res) return false;
      if (!res.ok) {
        notify('error', res.detail);
        return false;
      }
      notify('ok', `${res.sent} Markierung${res.sent === 1 ? '' : 'en'} an den Chat gesendet · ${res.detail}`);
      const sentIds = annotationIds?.length
        ? annotationIds
        : (stateRef.current?.annotations ?? []).filter((a) => a.selectedForPrompt && a.status !== 'resolved' && a.author !== 'ai').map((a) => a.id);
      for (const id of sentIds) void updateAnnotation(id, { selectedForPrompt: false });
      return true;
    },
    [api, notify, run, sendSelectedAnnotations, updateAnnotation],
  );

  const applyProjectFollow = useCallback(async () => {
    if (!api.applyProjectFollow) return;
    const next = await run('Projekt wechseln', () => api.applyProjectFollow!());
    if (next) setState(next);
  }, [api, run]);

  const openProjectDialog = useCallback(async () => {
    const folder = await run('Projektordner wählen', () => api.pickProjectFolder());
    if (!folder) return;
    const next = await run('Projekt öffnen', () => api.openProject(folder));
    if (next) setState(next);
  }, [api, run]);

  const openProjectPath = useCallback(
    async (projectPath: string) => {
      const next = await run('Projekt öffnen', () => api.openProject(projectPath));
      if (next) setState(next);
    },
    [api, run],
  );

  const createNewProject = useCallback(
    async (input: { name: string; template?: 'web-html' | 'vite-react' | 'empty' }) => {
      const next = await run('Projekt erstellen', () => api.createProject(input));
      if (!next) return false;
      setState(next);
      notify('ok', `Projekt „${input.name}“ erstellt und geöffnet.`);
      return true;
    },
    [api, notify, run],
  );

  const refreshProjects = useCallback(async () => {
    const list = await run('Projekte aktualisieren', () => api.refreshProjectCatalog());
    if (list) setState((s) => (s ? { ...s, knownProjects: list } : s));
  }, [api, run]);

  const selectTarget = useCallback(
    async (targetId: string) => {
      const next = await run('App-Target wechseln', () => api.selectTarget(targetId));
      if (next) setState(next);
    },
    [api, run],
  );

  const focusAnnotation = useCallback(
    (id: string) => {
      const s = stateRef.current;
      const a = s?.annotations.find((x) => x.id === id);
      if (a && s && resolvedLayout === 'standard_16_9' && s.config.standardViewportTab !== 'split_zoom') {
        if (s.config.standardViewportTab !== a.surface) void updateConfig({ standardViewportTab: a.surface });
      }
      setAnnotationFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
      window.clearTimeout(flashTimer.current);
      setFlashAnnotationId(null);
      requestAnimationFrame(() => setFlashAnnotationId(id));
      // A resolved marking is hidden in the preview: keep it visible long enough to look at it.
      flashTimer.current = window.setTimeout(() => setFlashAnnotationId(null), a?.status === 'resolved' ? 8000 : 2000);
    },
    [resolvedLayout, updateConfig],
  );

  const toggleInteractionMode = useCallback(
    () => setInteractionMode((m) => (m === 'interact' ? 'annotate' : 'interact')),
    [],
  );

  const addCustomDevice = useCallback(
    (device: Omit<DeviceProfile, 'id' | 'isCustom'>) => {
      const id = `custom-${Date.now().toString(36)}`;
      setCustomDevices((list) => [...list, { ...device, id, isCustom: true }]);
    },
    [setCustomDevices],
  );
  const removeCustomDevice = useCallback(
    (id: string) => {
      setCustomDevices((list) => list.filter((d) => d.id !== id));
      // Deleting the active preset falls back to the first built-in phone instead of a dangling id.
      if (stateRef.current?.config.activeMobileProfileId === id) {
        void updateConfig({ activeMobileProfileId: BUILTIN_MOBILE_PRESETS[0]!.id });
      }
    },
    [setCustomDevices, updateConfig],
  );
  const allMobileProfiles = useMemo(() => [...BUILTIN_MOBILE_PRESETS, ...customDevices], [customDevices]);

  // Memoised: without it every log line would re-render each panel.
  const value = useMemo<WorkbenchContextValue>(
    () => ({
      api,
      isBridge,
      isElectron,
      state,
      loadError,
      retryLoad,
      chat,
      t3Sync,
      t3Embed,
      retryT3Embed,
      selectChatThread,
      windowWidth: windowSize.width,
      resolvedLayout,
      screenFormat,
      ultrawideArrangement,
      setUltrawideArrangement,
      interactionMode,
      setInteractionMode,
      toggleInteractionMode,
      bottomTab,
      setBottomTab,
      flashAnnotationId,
      focusAnnotation,
      annotationFocus,
      customDevices,
      addCustomDevice,
      removeCustomDevice,
      allMobileProfiles,
      splitZoomFactor,
      setSplitZoomFactor,
      chatModel,
      setChatModel,
      chatReasoning,
      setChatReasoning,
      newChatThread,
      toasts,
      notify,
      dismissToast,
      run,
      updateConfig,
      addAnnotation,
      updateAnnotation,
      deleteAnnotation,
      sendToChat,
      sendSelectedAnnotations,
      sendAnnotationsToOpenChat,
      applyProjectFollow,
      openProjectDialog,
      openProjectPath,
      createNewProject,
      refreshProjects,
      selectTarget,
    }),
    [
      api,
      isBridge,
      isElectron,
      state,
      loadError,
      retryLoad,
      chat,
      t3Sync,
      t3Embed,
      retryT3Embed,
      selectChatThread,
      windowSize.width,
      resolvedLayout,
      screenFormat,
      ultrawideArrangement,
      setUltrawideArrangement,
      interactionMode,
      setInteractionMode,
      toggleInteractionMode,
      bottomTab,
      setBottomTab,
      flashAnnotationId,
      focusAnnotation,
      annotationFocus,
      customDevices,
      addCustomDevice,
      removeCustomDevice,
      allMobileProfiles,
      splitZoomFactor,
      setSplitZoomFactor,
      chatModel,
      setChatModel,
      chatReasoning,
      setChatReasoning,
      newChatThread,
      toasts,
      notify,
      dismissToast,
      run,
      updateConfig,
      addAnnotation,
      updateAnnotation,
      deleteAnnotation,
      sendToChat,
      sendSelectedAnnotations,
      sendAnnotationsToOpenChat,
      applyProjectFollow,
      openProjectDialog,
      openProjectPath,
      createNewProject,
      refreshProjects,
      selectTarget,
    ],
  );

  return (
    <WorkbenchContext.Provider value={value}>
      <WorkbenchLogsContext.Provider value={logs}>{children}</WorkbenchLogsContext.Provider>
    </WorkbenchContext.Provider>
  );
}

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error('useWorkbench must be used inside <WorkbenchProvider>');
  return ctx;
}

/** Log lines of the dev server (newest last). */
export function useWorkbenchLogs(): DevServerLogEntry[] {
  return useContext(WorkbenchLogsContext);
}

/** Same as useWorkbench but asserts the initial snapshot has loaded. */
export function useWorkbenchState(): WorkbenchContextValue & { state: WorkbenchStateSnapshot } {
  const ctx = useWorkbench();
  if (!ctx.state) throw new Error('Workbench state not loaded yet');
  return ctx as WorkbenchContextValue & { state: WorkbenchStateSnapshot };
}

export function resolveMobileProfile(profiles: DeviceProfile[], id: string): DeviceProfile {
  return profiles.find((p) => p.id === id) ?? profiles[0] ?? BUILTIN_MOBILE_PRESETS[0]!;
}
