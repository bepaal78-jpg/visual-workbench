import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
  type ImperativePanelGroupHandle,
  type ImperativePanelHandle,
} from 'react-resizable-panels';
import { ChevronUp, MessageSquare, PanelLeftOpen } from 'lucide-react';
import {
  hasHotkeyModifier,
  matchesHotkey,
  resolveAllHotkeys,
  type StandardViewportTab,
  type SurfaceType,
} from '@visual-workbench/core';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { useHotkeyLabel, withHotkey } from '../hooks/useHotkeyLabel';
import { usePersistentState } from '../hooks/usePersistentState';
import { cn, isTypingTarget } from '../lib/format';
import { publishPanelVisibility, usePanelVisibility, type PanelKey } from '../state/panelVisibility';
import { ChatPanel } from './ChatPanel';
import { KeepAliveProvider, KeepAliveSlotsActive } from './KeepAlive';
import { WhiteboardBoundary } from './whiteboard/WhiteboardBoundary';
import { WhiteboardCanvas } from './whiteboard/WhiteboardCanvas';
import { noteWhiteboardAiChange, setWorkbenchPage, useWorkbenchPage } from '../state/workbenchPage';
import { ChatHost } from './chat/ChatHost';
import { DesktopPreviewPanel } from './DesktopPreviewPanel';
import { MobilePreviewPanel } from './MobilePreviewPanel';
import { BottomWorkspacePanel } from './BottomWorkspacePanel';
import { DetachedPlaceholder } from './DetachButton';
import { useDetachedPanels } from '../state/windowPanels';

type FocusTarget = 'chat' | 'desktop' | 'mobile';

/** While a divider is dragged, embedded pages (T3, previews) must not swallow the mouse – otherwise the drag stops at their edge. */
function setResizing(dragging: boolean): void {
  document.documentElement.toggleAttribute('data-wb-resizing', dragging);
}

function ResizeHandle({ hidden }: { hidden?: boolean }) {
  return <PanelResizeHandle className="wb-resize-handle" disabled={hidden} data-hidden={hidden ? 'true' : undefined} onDragging={setResizing} />;
}

function focusPanel(target: FocusTarget) {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`[data-panel-focus="${target}"]`);
    if (!el) return;
    if (target === 'chat') {
      (el.querySelector('textarea') ?? el).focus();
    } else {
      el.focus();
    }
  });
}

/** Toggle bottom bar & panel focus shortcuts – driven by `state.config.hotkeys`. */
function useShellShortcuts(active: boolean, toggleBottom: () => void, focus: (t: FocusTarget) => void) {
  const { state } = useWorkbenchState();
  // Behind the whiteboard these act on panels nobody sees: go back to the previews first.
  const handlers = {
    toggleBottom: () => (active ? toggleBottom() : setWorkbenchPage('workspace')),
    focus: (t: FocusTarget) => {
      if (active) return focus(t);
      if (t !== 'chat') setWorkbenchPage('workspace');
      focusPanel(t);
    },
    hotkeys: state.config.hotkeys,
  };
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const typing = isTypingTarget(e.target);
      const hotkeys = resolveAllHotkeys(ref.current.hotkeys);
      const hits = (combo: string) =>
        combo !== '' && (!typing || hasHotkeyModifier(combo)) && matchesHotkey(e, combo);

      if (hits(hotkeys.toggleBottomPanel)) {
        e.preventDefault();
        ref.current.toggleBottom();
      } else if (hits(hotkeys.focusChat)) {
        e.preventDefault();
        ref.current.focus('chat');
      } else if (hits(hotkeys.focusDesktop)) {
        e.preventDefault();
        ref.current.focus('desktop');
      } else if (hits(hotkeys.focusMobile)) {
        e.preventDefault();
        ref.current.focus('mobile');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function togglePanel(panel: ImperativePanelHandle | null, fallbackSize?: number) {
  if (!panel) return;
  if (panel.isCollapsed() || panel.getSize() < 1) {
    expandPanel(panel, fallbackSize);
  } else {
    panel.collapse();
  }
}

function expandPanel(panel: ImperativePanelHandle | null, fallbackSize?: number) {
  if (!panel) return;
  panel.expand();
  if (fallbackSize != null) {
    requestAnimationFrame(() => {
      if (panel.isCollapsed() || panel.getSize() < 5) panel.resize(fallbackSize);
    });
  }
}

/** Publishes the layout's eye-toggle state (hidden panels + a stable toggle) for the header. */
function usePublishVisibility(hidden: Record<PanelKey, boolean>, toggle: (key: PanelKey) => void, active = true) {
  const impl = useRef(toggle);
  impl.current = toggle;
  const stable = useCallback((key: PanelKey) => impl.current(key), []);
  const { chat, desktop, mobile, bottom } = hidden;
  useEffect(() => {
    if (!active) return;
    publishPanelVisibility({ hidden: { chat, desktop, mobile, bottom }, toggle: stable });
  }, [active, chat, desktop, mobile, bottom, stable]);
  useEffect(() => {
    if (!active) return;
    return () => publishPanelVisibility(null);
  }, [active]);
  return stable;
}

interface ChatSplitState {
  size: number;
  collapsed: boolean;
}

const CHAT_SPLIT_KEY = 't3wb:chat-split';

function readChatSplit(): ChatSplitState {
  try {
    const raw = JSON.parse(localStorage.getItem(CHAT_SPLIT_KEY) ?? 'null') as Partial<ChatSplitState> | null;
    if (raw && typeof raw.size === 'number' && raw.size >= 10 && raw.size <= 70) {
      return { size: raw.size, collapsed: Boolean(raw.collapsed) };
    }
  } catch {
    /* ignore */
  }
  return { size: 24, collapsed: false };
}

function writeChatSplit(next: ChatSplitState): void {
  try {
    localStorage.setItem(CHAT_SPLIT_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

const renderT3 = () => <ChatHost />;

export function WorkspaceShell() {
  const { resolvedLayout, api } = useWorkbenchState();
  // The T3 webview lives in a keep-alive host above both layouts: switching 21:9 ↔ 16:9 never reloads it.
  const chatDetached = useDetachedPanels().includes('chat');
  const { page } = useWorkbenchPage();
  const whiteboard = page === 'whiteboard';
  // Keep one shared Chat width & collapsed state across Vorschau (21:9 / 16:9) and Whiteboard.
  const chatSplitRef = useRef<ChatSplitState>(readChatSplit());
  const updateChatSplit = useCallback((patch: Partial<ChatSplitState>) => {
    const next = { ...chatSplitRef.current, ...patch };
    chatSplitRef.current = next;
    writeChatSplit(next);
  }, []);
  // The AI drew on the whiteboard (MCP): show it / mark the tab.
  useEffect(() => {
    if (!api.onWhiteboard) return;
    return api.onWhiteboard((ev) => {
      if (ev.origin === 'ai') noteWhiteboardAiChange(ev.reveal?.nodeIds ?? null, ev.slot ?? 'collab');
    });
  }, [api]);
  return (
    <KeepAliveProvider entries={chatDetached ? [] : [{ name: 't3', render: renderT3 }]}>
      <div className="relative h-full min-h-0">
        {/* The workspace stays mounted while the whiteboard is shown: previews keep their page and state. */}
        <div
          className={cn('h-full min-h-0', whiteboard && 'pointer-events-none invisible')}
          data-wb-page={whiteboard ? 'hidden' : 'shown'}
          inert={whiteboard || undefined}
        >
          <KeepAliveSlotsActive.Provider value={!whiteboard}>
            {resolvedLayout === 'ultrawide_21_9' ? (
              <UltrawideLayout active={!whiteboard} chatSplitRef={chatSplitRef} onChatSplit={updateChatSplit} />
            ) : (
              <StandardLayout active={!whiteboard} chatSplitRef={chatSplitRef} onChatSplit={updateChatSplit} />
            )}
          </KeepAliveSlotsActive.Provider>
        </div>
        {whiteboard && (
          <div className="absolute inset-0">
            <WhiteboardLayout chatDetached={chatDetached} chatSplitRef={chatSplitRef} onChatSplit={updateChatSplit} />
          </div>
        )}
      </div>
    </KeepAliveProvider>
  );
}

/** Whiteboard page: the chat stays on the left, the project's board fills the rest. */
function WhiteboardLayout({
  chatDetached,
  chatSplitRef,
  onChatSplit,
}: {
  chatDetached: boolean;
  chatSplitRef: MutableRefObject<ChatSplitState>;
  onChatSplit: (patch: Partial<ChatSplitState>) => void;
}) {
  const chatRef = useRef<ImperativePanelHandle>(null);
  const [chatCollapsed, setChatCollapsed] = useState(() => chatSplitRef.current.collapsed);
  const syncingRef = useRef(true);

  // Match the exact Chat width & collapsed state from Vorschau before first paint.
  useLayoutEffect(() => {
    const p = chatRef.current;
    if (!p) return;
    syncingRef.current = true;
    const { size, collapsed } = chatSplitRef.current;
    if (collapsed) {
      p.collapse();
      setChatCollapsed(true);
    } else {
      if (p.isCollapsed()) p.expand();
      p.resize(size);
      setChatCollapsed(false);
    }
    const raf = requestAnimationFrame(() => {
      syncingRef.current = false;
    });
    return () => cancelAnimationFrame(raf);
  }, [chatDetached, chatSplitRef]);

  usePublishVisibility(
    { chat: chatDetached ? true : chatCollapsed, desktop: true, mobile: true, bottom: true },
    (key) => {
      if (key === 'chat') {
        if (chatDetached) return;
        togglePanel(chatRef.current, chatSplitRef.current.size);
        return;
      }
      setWorkbenchPage('workspace');
    },
    true,
  );

  if (chatDetached) {
    return (
      <div className="wb-card h-full overflow-hidden">
        <WhiteboardBoundary>
          <WhiteboardCanvas />
        </WhiteboardBoundary>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0">
      {chatCollapsed && <ChatRail onClick={() => expandPanel(chatRef.current, chatSplitRef.current.size)} />}
      <PanelGroup direction="horizontal" autoSaveId="t3wb:whiteboard" className="min-w-0 flex-1">
        <Panel
          ref={chatRef}
          id="wb-chat"
          order={1}
          defaultSize={chatSplitRef.current.size}
          minSize={15}
          collapsible
          collapsedSize={0}
          onResize={(sz) => {
            if (!syncingRef.current && sz >= 10) onChatSplit({ size: sz });
          }}
          onCollapse={() => {
            setChatCollapsed(true);
            if (!syncingRef.current) onChatSplit({ collapsed: true });
          }}
          onExpand={() => {
            setChatCollapsed(false);
            if (!syncingRef.current) onChatSplit({ collapsed: false });
          }}
        >
          <div className="wb-card h-full">
            <ShellChat onCollapse={() => chatRef.current?.collapse()} />
          </div>
        </Panel>
        <ResizeHandle hidden={chatCollapsed} />
        <Panel id="wb-board" order={2} minSize={40}>
          <div className="wb-card h-full overflow-hidden">
            <WhiteboardBoundary>
              <WhiteboardCanvas />
            </WhiteboardBoundary>
          </div>
        </Panel>
      </PanelGroup>
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* Collapsed-state affordances                                              */
/* ------------------------------------------------------------------------ */

function DrawerReopenPill({ onClick }: { onClick: () => void }) {
  const { state } = useWorkbenchState();
  const open = state.annotations.filter((a) => a.status !== 'resolved').length;
  const keys = useHotkeyLabel('toggleBottomPanel');
  return (
    <button
      type="button"
      onClick={onClick}
      title={withHotkey('Leiste einblenden', keys)}
      className="wb-dropdown-glass absolute bottom-3 left-1/2 z-30 inline-flex h-8 -translate-x-1/2 items-center gap-2 rounded-[10px] px-3 text-[12px] font-medium text-fg transition-colors active:scale-[0.97] hover:bg-white/[0.12]"
    >
      <ChevronUp size={13} className="text-accent-ink" />
      Kommentare & Queue
      {open > 0 && <span className="rounded-full bg-accent/16 px-1.5 text-[10.5px] text-accent-ink">{open}</span>}
    </button>
  );
}

function ChatRail({ onClick }: { onClick: () => void }) {
  const keys = useHotkeyLabel('focusChat');
  return (
    <button
      type="button"
      onClick={onClick}
      title={withHotkey('Chat einblenden', keys)}
      className="wb-card mr-1.5 flex h-full w-9 shrink-0 flex-col items-center gap-2 pt-2.5 text-muted hover:text-fg"
    >
      <PanelLeftOpen size={14} />
      <MessageSquare size={14} />
      <span className="text-[11px] font-medium [writing-mode:vertical-rl]">Chat</span>
    </button>
  );
}

/* ------------------------------------------------------------------------ */
/* 21:9 – four panels visible at once                                       */
/* ------------------------------------------------------------------------ */

function UltrawideLayout({
  active,
  chatSplitRef,
  onChatSplit,
}: {
  active: boolean;
  chatSplitRef: MutableRefObject<ChatSplitState>;
  onChatSplit: (patch: Partial<ChatSplitState>) => void;
}) {
  const { ultrawideArrangement, setUltrawideArrangement } = useWorkbenchState();
  const outerRef = useRef<ImperativePanelGroupHandle>(null);
  const vertRef = useRef<ImperativePanelGroupHandle>(null);
  const topRef = useRef<ImperativePanelGroupHandle>(null);
  const chatRef = useRef<ImperativePanelHandle>(null);
  const bottomRef = useRef<ImperativePanelHandle>(null);
  const desktopRef = useRef<ImperativePanelHandle>(null);
  const mobileRef = useRef<ImperativePanelHandle>(null);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const [desktopHidden, setDesktopHidden] = useState(false);
  const [mobileHidden, setMobileHidden] = useState(false);
  const [maximized, setMaximized] = useState<SurfaceType | null>(null);
  const saved = useRef<{ outer: number[]; vert: number[]; top: number[] } | null>(null);
  /** True while we move the chat panel ourselves: its callbacks must not overwrite the shared chat width/visibility. */
  const chatSyncingRef = useRef(false);

  // Reset transient maximize state when the user switches the 21:9 arrangement.
  useEffect(() => {
    saved.current = null;
    setMaximized(null);
    if (ultrawideArrangement === 'no_bottom') {
      setBottomCollapsed(false);
      return;
    }
    // Choosing an arrangement with a bottom bar must actually show it, even if
    // its persisted layout had the bar collapsed.
    const raf = requestAnimationFrame(() => {
      const panel = bottomRef.current;
      if (!panel) return;
      if (panel.isCollapsed()) panel.expand();
      setBottomCollapsed(panel.isCollapsed());
    });
    return () => cancelAnimationFrame(raf);
  }, [ultrawideArrangement]);

  const restore = useCallback(() => {
    const s = saved.current;
    saved.current = null;
    setMaximized(null);
    if (!s) return;
    chatSyncingRef.current = true;
    outerRef.current?.setLayout(s.outer);
    vertRef.current?.setLayout(s.vert);
    topRef.current?.setLayout(s.top);
  }, []);

  const toggleMaximize = useCallback(
    (surface: SurfaceType) => {
      if (maximized === surface) {
        restore();
        return;
      }
      if (!saved.current) {
        saved.current = {
          outer: outerRef.current?.getLayout() ?? (ultrawideArrangement === 'bottom_wide' ? [23, 77] : [23, 52, 25]),
          vert: vertRef.current?.getLayout() ?? [72, 28],
          top: topRef.current?.getLayout() ?? [68, 32],
        };
      }
      chatSyncingRef.current = true;
      if (ultrawideArrangement === 'bottom_wide') {
        outerRef.current?.setLayout([0, 100]);
        vertRef.current?.setLayout([100, 0]);
        topRef.current?.setLayout(surface === 'desktop' ? [100, 0] : [0, 100]);
      } else if (ultrawideArrangement === 'no_bottom') {
        outerRef.current?.setLayout(surface === 'desktop' ? [0, 100, 0] : [0, 0, 100]);
      } else {
        // mobile_full: bottom bar only under the desktop preview
        if (surface === 'desktop') {
          outerRef.current?.setLayout([0, 100, 0]);
          vertRef.current?.setLayout([100, 0]);
        } else {
          outerRef.current?.setLayout([0, 0, 100]);
        }
      }
      setMaximized(surface);
    },
    [maximized, restore, ultrawideArrangement],
  );

  // Without a bottom bar, Ctrl+J brings it back under the desktop preview.
  const toggleBottom = useCallback(() => {
    if (ultrawideArrangement === 'no_bottom') setUltrawideArrangement('mobile_full');
    else togglePanel(bottomRef.current);
  }, [ultrawideArrangement, setUltrawideArrangement]);
  const focus = useCallback(
    (t: FocusTarget) => {
      if (maximized) restore();
      if (t === 'chat' && chatRef.current?.isCollapsed()) chatRef.current.expand();
      focusPanel(t);
    },
    [maximized, restore],
  );
  useShellShortcuts(active, toggleBottom, focus);

  // Sync shared chat width & collapsed state when returning from Whiteboard or after layout restore.
  useLayoutEffect(() => {
    if (!active) return;
    const p = chatRef.current;
    if (!p) return;
    if (maximized) return;
    chatSyncingRef.current = true;
    const { size, collapsed } = chatSplitRef.current;
    if (collapsed) {
      p.collapse();
      setChatCollapsed(true);
    } else {
      if (p.isCollapsed()) p.expand();
      if (Math.abs(p.getSize() - size) > 0.2) p.resize(size);
      setChatCollapsed(false);
    }
    const raf = requestAnimationFrame(() => {
      chatSyncingRef.current = false;
    });
    return () => {
      cancelAnimationFrame(raf);
      chatSyncingRef.current = false;
    };
  }, [active, ultrawideArrangement, chatSplitRef, maximized]);

  // Eye toggles. Desktop and Handy never both disappear: hiding one re-shows the other.
  const applyToggle = (key: PanelKey) => {
    if (key === 'chat') return togglePanel(chatRef.current, chatSplitRef.current.size);
    if (key === 'bottom') {
      // "Leiste unter Desktop": bar and desktop share a column – one of them stays.
      const bar = bottomRef.current;
      if (ultrawideArrangement === 'mobile_full' && bar && !bar.isCollapsed() && desktopRef.current?.isCollapsed()) {
        desktopRef.current.expand();
      }
      return toggleBottom();
    }
    const panel = (key === 'desktop' ? desktopRef : mobileRef).current;
    const other = (key === 'desktop' ? mobileRef : desktopRef).current;
    if (!panel) return;
    if (panel.isCollapsed()) {
      panel.expand();
      return;
    }
    if (other?.isCollapsed()) other.expand();
    if (key === 'desktop' && ultrawideArrangement === 'mobile_full' && bottomRef.current?.isCollapsed()) {
      bottomRef.current.expand();
    }
    panel.collapse();
  };
  const toggleVisibility = usePublishVisibility(
    {
      chat: chatCollapsed,
      desktop: desktopHidden,
      mobile: mobileHidden,
      bottom: ultrawideArrangement === 'no_bottom' || bottomCollapsed,
    },
    (key) => {
      if (maximized) {
        restore();
        requestAnimationFrame(() => applyToggle(key));
      } else {
        applyToggle(key);
      }
    },
    active,
  );
  const desktopVis = {
    ref: desktopRef,
    collapsible: true,
    collapsedSize: 0,
    onCollapse: () => setDesktopHidden(true),
    onExpand: () => setDesktopHidden(false),
  } as const;
  const mobileVis = {
    ref: mobileRef,
    collapsible: true,
    collapsedSize: 0,
    onCollapse: () => setMobileHidden(true),
    onExpand: () => setMobileHidden(false),
  } as const;

  const chatPanel = (
    <Panel
      ref={chatRef}
      id="chat"
      order={1}
      defaultSize={chatSplitRef.current.size}
      minSize={15}
      collapsible
      collapsedSize={0}
      onResize={(sz) => {
        if (active && !maximized && !chatSyncingRef.current && sz >= 10) onChatSplit({ size: sz });
      }}
      onCollapse={() => {
        setChatCollapsed(true);
        if (active && !maximized && !chatSyncingRef.current) onChatSplit({ collapsed: true });
      }}
      onExpand={() => {
        setChatCollapsed(false);
        if (active && !maximized && !chatSyncingRef.current) onChatSplit({ collapsed: false });
      }}
    >
      <div className="wb-card h-full">
        <ShellChat onCollapse={() => chatRef.current?.collapse()} />
      </div>
    </Panel>
  );

  const bottomPanel = (
    <Panel
      ref={bottomRef}
      id="bottom"
      order={2}
      defaultSize={28}
      minSize={5}
      collapsible
      collapsedSize={0}
      onCollapse={() => setBottomCollapsed(true)}
      onExpand={() => setBottomCollapsed(false)}
    >
      <BottomWorkspacePanel onCollapse={toggleBottom} onExpandRequest={() => bottomRef.current?.resize(28)} />
    </Panel>
  );

  return (
    <div className="flex h-full min-h-0">
      {chatCollapsed && <ChatRail onClick={() => expandPanel(chatRef.current, chatSplitRef.current.size)} />}

      {ultrawideArrangement === 'bottom_wide' && (
        <PanelGroup
          key="bottom_wide"
          ref={outerRef}
          direction="horizontal"
          autoSaveId="t3wb:21x9:outer"
          className="min-w-0 flex-1"
        >
          {chatPanel}
          <ResizeHandle hidden={chatCollapsed} />
          <Panel id="work" order={2} minSize={40}>
            <PanelGroup ref={vertRef} direction="vertical" autoSaveId="t3wb:21x9:vertical">
              <Panel id="previews" order={1} defaultSize={72} minSize={30}>
                <div className="relative h-full">
                  <PanelGroup ref={topRef} direction="horizontal" autoSaveId="t3wb:21x9:top">
                    <Panel id="desktop" order={1} defaultSize={68} minSize={25} {...desktopVis}>
                      <ShellDesktop
                        maximized={maximized === 'desktop'}
                        onToggleMaximize={() => toggleMaximize('desktop')}
                        onHide={() => toggleVisibility('desktop')}
                      />
                    </Panel>
                    <ResizeHandle />
                    <Panel id="mobile" order={2} defaultSize={32} minSize={15} {...mobileVis}>
                      <ShellMobile
                        maximized={maximized === 'mobile'}
                        onToggleMaximize={() => toggleMaximize('mobile')}
                        onHide={() => toggleVisibility('mobile')}
                      />
                    </Panel>
                  </PanelGroup>
                  {bottomCollapsed && !maximized && <DrawerReopenPill onClick={toggleBottom} />}
                </div>
              </Panel>
              <ResizeHandle hidden={bottomCollapsed} />
              {bottomPanel}
            </PanelGroup>
          </Panel>
        </PanelGroup>
      )}

      {ultrawideArrangement === 'mobile_full' && (
        <PanelGroup
          key="mobile_full"
          ref={outerRef}
          direction="horizontal"
          autoSaveId="t3wb:21x9:mobile-full:outer"
          className="min-w-0 flex-1"
        >
          {chatPanel}
          <ResizeHandle hidden={chatCollapsed} />
          <Panel id="desktop-col" order={2} defaultSize={52} minSize={25} collapsible collapsedSize={0}>
            <PanelGroup ref={vertRef} direction="vertical" autoSaveId="t3wb:21x9:mobile-full:vertical">
              <Panel id="desktop-top" order={1} defaultSize={72} minSize={30} {...desktopVis}>
                <div className="relative h-full">
                  <ShellDesktop
                    maximized={maximized === 'desktop'}
                    onToggleMaximize={() => toggleMaximize('desktop')}
                    onHide={() => toggleVisibility('desktop')}
                  />
                  {bottomCollapsed && !maximized && <DrawerReopenPill onClick={toggleBottom} />}
                </div>
              </Panel>
              <ResizeHandle hidden={bottomCollapsed} />
              {bottomPanel}
            </PanelGroup>
          </Panel>
          <ResizeHandle />
          <Panel id="mobile-full" order={3} defaultSize={25} minSize={16} {...mobileVis}>
            <ShellMobile
              maximized={maximized === 'mobile'}
              onToggleMaximize={() => toggleMaximize('mobile')}
              onHide={() => toggleVisibility('mobile')}
            />
          </Panel>
        </PanelGroup>
      )}

      {ultrawideArrangement === 'no_bottom' && (
        <PanelGroup
          key="no_bottom"
          ref={outerRef}
          direction="horizontal"
          autoSaveId="t3wb:21x9:no-bottom:outer"
          className="min-w-0 flex-1"
        >
          {chatPanel}
          <ResizeHandle hidden={chatCollapsed} />
          <Panel id="desktop-nobottom" order={2} defaultSize={52} minSize={25} {...desktopVis}>
            <ShellDesktop
              maximized={maximized === 'desktop'}
              onToggleMaximize={() => toggleMaximize('desktop')}
              onHide={() => toggleVisibility('desktop')}
            />
          </Panel>
          <ResizeHandle />
          <Panel id="mobile-nobottom" order={3} defaultSize={25} minSize={16} {...mobileVis}>
            <ShellMobile
              maximized={maximized === 'mobile'}
              onToggleMaximize={() => toggleMaximize('mobile')}
              onHide={() => toggleVisibility('mobile')}
            />
          </Panel>
        </PanelGroup>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* 16:9 – chat + tabbed preview stage + collapsible drawer                  */
/* ------------------------------------------------------------------------ */

function StandardLayout({
  active,
  chatSplitRef,
  onChatSplit,
}: {
  active: boolean;
  chatSplitRef: MutableRefObject<ChatSplitState>;
  onChatSplit: (patch: Partial<ChatSplitState>) => void;
}) {
  const { state, updateConfig, splitZoomFactor } = useWorkbenchState();
  const tab = state.config.standardViewportTab;

  const chatRef = useRef<ImperativePanelHandle>(null);
  const bottomRef = useRef<ImperativePanelHandle>(null);
  const stageRef = useRef<ImperativePanelGroupHandle>(null);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  /** What maximizing hid, so leaving it brings back exactly that. */
  const beforeMaximize = useRef<{ tab: StandardViewportTab; surface: SurfaceType; bottomCollapsed: boolean } | null>(null);
  /** True while we move the chat panel ourselves: its callbacks must not overwrite the shared chat width/visibility. */
  const chatSyncingRef = useRef(false);
  const [splitLayout, setSplitLayout] = usePersistentState<number[]>('16x9:split', [62, 38]);
  const tabRef = useRef(tab);
  tabRef.current = tab;

  // Both previews stay mounted (no webview reloads on tab switch);
  // the tab only changes how the stage group is divided.
  useLayoutEffect(() => {
    const g = stageRef.current;
    if (!g) return;
    if (tab === 'desktop') g.setLayout([100, 0]);
    else if (tab === 'mobile') g.setLayout([0, 100]);
    else g.setLayout(splitLayout.length === 2 && splitLayout[0]! > 0 && splitLayout[1]! > 0 ? splitLayout : [62, 38]);
    // splitLayout intentionally omitted: only re-apply on tab change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const setTab = useCallback(
    (t: StandardViewportTab) => {
      if (t !== tabRef.current) void updateConfig({ standardViewportTab: t });
    },
    [updateConfig],
  );

  const toggleBottom = useCallback(() => togglePanel(bottomRef.current), []);

  const toggleMaximize = useCallback(
    (surface: SurfaceType) => {
      if (maximized) {
        const before = beforeMaximize.current;
        beforeMaximize.current = null;
        if (!before?.bottomCollapsed) bottomRef.current?.expand();
        // Keep a tab the user picked while maximized.
        if (before && tabRef.current === before.surface) setTab(before.tab);
        // The chat follows from the shared chat state (sync effect below).
        setMaximized(false);
        return;
      }
      beforeMaximize.current = {
        tab: tabRef.current,
        surface,
        bottomCollapsed: bottomRef.current?.isCollapsed() ?? false,
      };
      chatSyncingRef.current = true;
      chatRef.current?.collapse();
      bottomRef.current?.collapse();
      setTab(surface);
      setMaximized(true);
    },
    [maximized, setTab],
  );

  const focus = useCallback(
    (t: FocusTarget) => {
      if (t === 'chat') {
        if (chatRef.current?.isCollapsed()) chatRef.current.expand();
      } else if (tabRef.current !== 'split_zoom') {
        setTab(t);
      }
      focusPanel(t);
    },
    [setTab],
  );
  useShellShortcuts(active, toggleBottom, focus);

  // Sync shared chat width & collapsed state when returning from Whiteboard or after layout restore.
  useLayoutEffect(() => {
    if (!active) return;
    const p = chatRef.current;
    if (!p || maximized) return;
    chatSyncingRef.current = true;
    const { size, collapsed } = chatSplitRef.current;
    if (collapsed) {
      p.collapse();
      setChatCollapsed(true);
    } else {
      if (p.isCollapsed()) p.expand();
      if (Math.abs(p.getSize() - size) > 0.2) p.resize(size);
      setChatCollapsed(false);
    }
    const raf = requestAnimationFrame(() => {
      chatSyncingRef.current = false;
    });
    return () => {
      cancelAnimationFrame(raf);
      chatSyncingRef.current = false;
    };
  }, [active, chatSplitRef, maximized]);

  // Eye toggles: in 16:9 the preview tab decides what is visible; hiding one shows the other.
  const toggleVisibility = usePublishVisibility(
    { chat: chatCollapsed, desktop: tab === 'mobile', mobile: tab === 'desktop', bottom: bottomCollapsed },
    (key) => {
      const current = tabRef.current;
      if (key === 'chat') togglePanel(chatRef.current, chatSplitRef.current.size);
      else if (key === 'bottom') toggleBottom();
      else if (key === 'desktop') setTab(current === 'mobile' ? 'split_zoom' : 'mobile');
      else setTab(current === 'desktop' ? 'split_zoom' : 'desktop');
    },
    active,
  );

  return (
    <div className="flex h-full min-h-0">
      {chatCollapsed && <ChatRail onClick={() => expandPanel(chatRef.current, chatSplitRef.current.size)} />}
      <PanelGroup direction="horizontal" autoSaveId="t3wb:16x9:outer" className="min-w-0 flex-1">
        <Panel
          ref={chatRef}
          id="chat"
          order={1}
          defaultSize={chatSplitRef.current.size}
          minSize={15}
          collapsible
          collapsedSize={0}
          onResize={(sz) => {
            if (active && !maximized && !chatSyncingRef.current && sz >= 10) onChatSplit({ size: sz });
          }}
          onCollapse={() => {
            setChatCollapsed(true);
            if (active && !maximized && !chatSyncingRef.current) onChatSplit({ collapsed: true });
          }}
          onExpand={() => {
            setChatCollapsed(false);
            setMaximized(false);
            if (active && !chatSyncingRef.current) onChatSplit({ collapsed: false });
          }}
        >
          <div className="wb-card h-full">
            <ShellChat onCollapse={() => chatRef.current?.collapse()} />
          </div>
        </Panel>
        <ResizeHandle hidden={chatCollapsed} />
        <Panel id="work" order={2} minSize={45}>
          <PanelGroup direction="vertical" autoSaveId="t3wb:16x9:vertical">
            <Panel id="stage" order={1} defaultSize={70} minSize={35}>
              <div className="wb-card flex h-full min-h-0 flex-col">
                <div className="relative min-h-0 flex-1">
                  <PanelGroup
                    ref={stageRef}
                    direction="horizontal"
                    onLayout={(sizes) => {
                      if (tabRef.current === 'split_zoom' && sizes.length === 2 && sizes[0]! > 0 && sizes[1]! > 0) {
                        setSplitLayout(sizes);
                      }
                    }}
                  >
                    <Panel id="stage-desktop" order={1} defaultSize={100} minSize={25} collapsible collapsedSize={0}>
                      <div className={cn('h-full', tab === 'mobile' && 'invisible')}>
                        <ShellDesktop
                          zoomOverride={tab === 'split_zoom' ? splitZoomFactor : undefined}
                          maximized={maximized && tab !== 'mobile'}
                          onToggleMaximize={() => toggleMaximize('desktop')}
                          onHide={() => toggleVisibility('desktop')}
                        />
                      </div>
                    </Panel>
                    <ResizeHandle hidden={tab !== 'split_zoom'} />
                    <Panel id="stage-mobile" order={2} defaultSize={0} minSize={20} collapsible collapsedSize={0}>
                      <div className={cn('h-full', tab === 'desktop' && 'invisible')}>
                        <ShellMobile
                          active={tab !== 'desktop'}
                          maximized={maximized && tab !== 'desktop'}
                          onToggleMaximize={() => toggleMaximize('mobile')}
                          onHide={() => toggleVisibility('mobile')}
                        />
                      </div>
                    </Panel>
                  </PanelGroup>
                  {bottomCollapsed && !maximized && <DrawerReopenPill onClick={toggleBottom} />}
                </div>
              </div>
            </Panel>
            <ResizeHandle hidden={bottomCollapsed} />
            <Panel
              ref={bottomRef}
              id="bottom"
              order={2}
              defaultSize={30}
              minSize={5}
              collapsible
              collapsedSize={0}
              onCollapse={() => setBottomCollapsed(true)}
              onExpand={() => {
                setBottomCollapsed(false);
                setMaximized(false);
              }}
            >
              <BottomWorkspacePanel onCollapse={toggleBottom} onExpandRequest={() => bottomRef.current?.resize(28)} />
            </Panel>
          </PanelGroup>
        </Panel>
      </PanelGroup>
    </div>
  );
}

// A panel that lives in its own window ("gelöst") shows a placeholder here – never a second webview.
function ShellChat(props: Parameters<typeof ChatPanel>[0]) {
  return useDetachedPanels().includes('chat') ? <DetachedPlaceholder panel="chat" /> : <ChatPanel {...props} />;
}

/**
 * A preview panel hidden via the eye toggle keeps its page (and a whole renderer process, ~70–150 MB)
 * alive. After a short grace period (quick toggles stay instant) it is unmounted to free that memory;
 * showing it again loads the page fresh.
 */
function usePreviewParked(key: 'desktop' | 'mobile'): boolean {
  const hidden = usePanelVisibility().hidden[key];
  const [parked, setParked] = useState(false);
  useEffect(() => {
    if (!hidden) {
      setParked(false);
      return;
    }
    const t = window.setTimeout(() => setParked(true), 15_000);
    return () => window.clearTimeout(t);
  }, [hidden]);
  return hidden && parked;
}

function ShellDesktop(props: Parameters<typeof DesktopPreviewPanel>[0]) {
  const parked = usePreviewParked('desktop');
  if (useDetachedPanels().includes('desktop')) return <DetachedPlaceholder panel="desktop" />;
  return parked && !props.maximized ? <div className="h-full" /> : <DesktopPreviewPanel {...props} />;
}

function ShellMobile(props: Parameters<typeof MobilePreviewPanel>[0]) {
  const parked = usePreviewParked('mobile');
  if (useDetachedPanels().includes('mobile')) return <DetachedPlaceholder panel="mobile" />;
  return parked && !props.maximized ? <div className="h-full" /> : <MobilePreviewPanel {...props} />;
}
