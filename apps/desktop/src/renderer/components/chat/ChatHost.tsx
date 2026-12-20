import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, LayoutGrid, RotateCw, Server } from 'lucide-react';
import { CHAT_TOOLS, chatToolById, type ChatToolDetection } from '@visual-workbench/core';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import { T3EmbedPanel } from '../T3EmbedPanel';
import { cn } from '../../lib/format';
import { IconButton, MENU_ITEM, POPOVER_SURFACE } from '../ui';
import { ChatToolChooser } from './ChatToolChooser';
import { TerminalChat } from './TerminalChat';
import { ToolGlyph } from './ToolGlyph';

/** Installed tools where the project's agents run (device or server); refreshed on project change. */
export function useChatToolDetection(): { detection: ChatToolDetection | null; refresh: () => void; loading: boolean } {
  const { api, state } = useWorkbenchState();
  const [detection, setDetection] = useState<ChatToolDetection | null>(null);
  const [loading, setLoading] = useState(false);
  const where = state.remoteProject ? `${state.remoteProject.environmentId}` : 'local';
  const run = useCallback(
    (refresh: boolean) => {
      if (!api.detectChatTools) return;
      setLoading(true);
      api
        .detectChatTools(refresh)
        .then(setDetection)
        .catch(() => setDetection(null))
        .finally(() => setLoading(false));
    },
    [api],
  );
  useEffect(() => run(false), [run, where]);
  return { detection, refresh: useCallback(() => run(true), [run]), loading };
}

/** Max terminal views kept mounted (background sessions keep running in main either way). */
const MAX_VIEWS = 6;

/**
 * Left chat panel: the chosen chat tool. T3 Code is the embedded web UI, every other tool is a
 * terminal running its CLI in the project. First start (no tool chosen) shows the chooser.
 */
export function ChatHost() {
  const { api, state } = useWorkbenchState();
  const tool = state.config.chatTool;
  const def = chatToolById(tool);
  const [choosing, setChoosing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [restart, setRestart] = useState<Record<string, number>>({});
  const detect = useChatToolDetection();

  const remote = state.remoteProject ?? null;
  const projectKey = remote ? `${remote.environmentId}:${remote.remotePath}` : state.config.projectPath;
  const viewKey = def?.kind === 'terminal' && projectKey ? `${def.id}|${projectKey}|${def.id === 'custom' ? state.config.chatCustomCommand ?? '' : ''}` : null;

  // Terminal views stay mounted while switching tools, so their screens stay as they were.
  const [views, setViews] = useState<string[]>([]);
  useEffect(() => {
    if (!viewKey) return;
    setViews((prev) => (prev.includes(viewKey) ? prev : [...prev.filter((k) => k !== viewKey), viewKey].slice(-MAX_VIEWS)));
  }, [viewKey]);
  // The embedded T3 UI is only loaded once it was chosen.
  const [t3Mounted, setT3Mounted] = useState(tool === 't3');
  useEffect(() => {
    if (tool === 't3') setT3Mounted(true);
  }, [tool]);
  // Leaving the terminal tools: "send to chat" should not target a hidden terminal.
  useEffect(() => {
    if (def?.kind !== 'terminal') void api.focusChatTerm?.(null);
  }, [api, def?.kind]);

  const pick = useCallback(
    (id: string, customCommand?: string) => {
      setChoosing(false);
      setMenuOpen(false);
      void api.updateConfig({ chatTool: id, ...(customCommand !== undefined ? { chatCustomCommand: customCommand } : {}) });
    },
    [api],
  );

  const showChooser = !def || choosing;
  const where = remote ? remote.label : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {def && (
        <ChatToolBar
          current={def.id}
          where={where}
          detection={detect.detection}
          menuOpen={menuOpen}
          setMenuOpen={setMenuOpen}
          onPick={(id) => (id === 'custom' && !state.config.chatCustomCommand ? (setMenuOpen(false), setChoosing(true)) : pick(id))}
          onMore={() => {
            setMenuOpen(false);
            setChoosing(true);
          }}
          onRestart={def.kind === 'terminal' && viewKey ? () => setRestart((r) => ({ ...r, [viewKey]: (r[viewKey] ?? 0) + 1 })) : null}
        />
      )}
      <div className="relative min-h-0 flex-1">
        {t3Mounted && (
          <div className={cn('absolute inset-0', (tool !== 't3' || showChooser) && 'pointer-events-none invisible')} inert={tool !== 't3' || showChooser || undefined}>
            <T3EmbedPanel />
          </div>
        )}
        {views.map((key) => {
          const toolId = key.split('|')[0]!;
          const visible = key === viewKey && !showChooser;
          return (
            <div key={key} className={cn('absolute inset-0', !visible && 'pointer-events-none invisible')} inert={!visible || undefined}>
              <TerminalChat toolId={toolId} active={visible} restartToken={restart[key] ?? 0} />
            </div>
          );
        })}
        {showChooser && (
          <div className="absolute inset-0 overflow-y-auto bg-canvas">
            <ChatToolChooser
              current={tool ?? null}
              detection={detect.detection}
              detecting={detect.loading}
              onRefresh={detect.refresh}
              customCommand={state.config.chatCustomCommand ?? ''}
              onPick={pick}
              onCancel={def ? () => setChoosing(false) : null}
            />
          </div>
        )}
      </div>
    </div>
  );
}


function ChatToolBar({
  current,
  where,
  detection,
  menuOpen,
  setMenuOpen,
  onPick,
  onMore,
  onRestart,
}: {
  current: string;
  where: string | null;
  detection: ChatToolDetection | null;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  onPick: (id: string) => void;
  onMore: () => void;
  onRestart: (() => void) | null;
}) {
  const def = chatToolById(current)!;
  const boxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen, setMenuOpen]);
  // Installed tools first in the quick menu; the full list lives in the chooser.
  const quick = useMemo(
    () => CHAT_TOOLS.filter((t) => t.id === current || t.id === 't3' || t.id === 'shell' || (detection?.available[t.id] && t.id !== 'custom')),
    [current, detection],
  );
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-canvas px-1.5" data-chat-tool-bar>
      <div ref={boxRef} className="relative min-w-0">
        <button
          type="button"
          onClick={() => setMenuOpen(!menuOpen)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="Chat-Werkzeug wechseln"
          className="flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium text-fg outline-none hover:bg-white/[0.07] focus-visible:bg-white/[0.07]"
        >
          <ToolGlyph id={def.id} />
          <span className="truncate" data-no-i18n={def.id !== 'shell' && def.id !== 'custom' ? true : undefined}>
            {def.name}
          </span>
          <ChevronDown size={13} className="shrink-0 text-muted" />
        </button>
        {menuOpen && (
          <div role="menu" className={cn(POPOVER_SURFACE, 'absolute left-0 top-8 z-50 w-60 p-1')}>
            {quick.map((t) => (
              <button key={t.id} type="button" role="menuitem" className={MENU_ITEM} onClick={() => onPick(t.id)}>
                <ToolGlyph id={t.id} />
                <span className="min-w-0 flex-1 truncate" data-no-i18n={t.id !== 'shell' && t.id !== 'custom' ? true : undefined}>
                  {t.name}
                </span>
                {t.id === current && <Check size={14} className="text-accent-ink" />}
              </button>
            ))}
            <div className="my-1 h-px bg-line" />
            <button type="button" role="menuitem" className={MENU_ITEM} onClick={onMore}>
              <LayoutGrid size={14} />
              <span className="flex-1">Alle Werkzeuge …</span>
            </button>
          </div>
        )}
      </div>
      {where && def.kind === 'terminal' && (
        <span className="flex min-w-0 items-center gap-1 truncate text-[11.5px] text-muted" title="Läuft auf dem Server">
          <Server size={12} className="shrink-0" />
          <span className="truncate" data-no-i18n>
            {where}
          </span>
        </span>
      )}
      <div className="ml-auto flex items-center gap-0.5">
        {onRestart && (
          <IconButton label="Neu starten" size="xs" onClick={onRestart}>
            <RotateCw size={13} />
          </IconButton>
        )}
      </div>
    </div>
  );
}
