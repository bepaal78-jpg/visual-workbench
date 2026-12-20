import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, FolderOpen, FolderSearch, LayoutGrid, Monitor, RotateCw, Server } from 'lucide-react';
import { CHAT_TOOLS, chatToolById, type ChatToolDef, type ChatToolDetection } from '@visual-workbench/core';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import { T3EmbedPanel } from '../T3EmbedPanel';
import { cn } from '../../lib/format';
import { Button, IconButton, MENU_ITEM, POPOVER_SURFACE } from '../ui';
import { openServerDialog } from '../servers/ServerPanels';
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
/** Opens the project switcher in the header (it lists local folders and server projects). */
export function openProjectSwitcher(): void {
  window.dispatchEvent(new CustomEvent('wb:open-projects'));
}

export function ChatHost() {
  const { api, state, openProjectDialog } = useWorkbenchState();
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
  const location: ChatLocation | null = remote
    ? { kind: 'server', label: remote.label, path: remote.remotePath }
    : state.config.projectPath
      ? { kind: 'local', label: 'Dieser Computer', path: state.config.projectPath }
      : null;
  const noProject = def?.kind === 'terminal' && !projectKey && !showChooser;

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {def && (
        <ChatToolBar
          current={def.id}
          location={location}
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
        {noProject && def && <NoProject def={def} onOpenFolder={() => void openProjectDialog()} />}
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


type ChatLocation = { kind: 'local' | 'server'; label: string; path: string };

/** A terminal tool needs a project folder to start in. */
function NoProject({ def, onOpenFolder }: { def: ChatToolDef; onOpenFolder: () => void }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center p-6" data-chat-no-project>
      <div className="flex max-w-[300px] flex-col items-center gap-3 text-center">
        <FolderOpen size={28} className="text-muted" />
        <div className="text-[14px] font-semibold text-fg">Noch kein Projekt geöffnet</div>
        <p className="text-[12.5px] leading-relaxed text-muted">
          {`${def.name} startet im Ordner deines Projekts. Öffne einen Ordner auf diesem Computer oder wähle ein Projekt.`}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="primary" size="sm" icon={<FolderOpen size={14} />} onClick={onOpenFolder}>
            Ordner öffnen
          </Button>
          <Button size="sm" icon={<FolderSearch size={14} />} onClick={openProjectSwitcher}>
            Projekt wählen
          </Button>
        </div>
        <button type="button" className="text-[12px] text-accent-ink hover:underline" onClick={() => openServerDialog()} data-chat-open-server>
          Projekt liegt auf einem Server?
        </button>
      </div>
    </div>
  );
}

/** Where the terminal tool runs: this computer, or the server the project lives on. */
function LocationChip({ location, toolName }: { location: ChatLocation; toolName: string }) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  // Rendered in a portal at a fixed, viewport-clamped spot: the chat column clips (overflow hidden).
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const toggle = () => {
    if (open) return setOpen(false);
    const r = boxRef.current?.getBoundingClientRect();
    const width = Math.min(288, window.innerWidth - 16);
    if (r) setPos({ width, top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) });
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!boxRef.current?.contains(t) && !popRef.current?.contains(t)) setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener('resize', onResize);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);
  const server = location.kind === 'server';
  const Icon = server ? Server : Monitor;
  return (
    <div ref={boxRef} className="relative min-w-0" data-chat-location={location.kind}>
      <button
        type="button"
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Wo das Werkzeug läuft"
        className="flex h-7 min-w-0 items-center gap-1 rounded-lg px-1.5 text-[11.5px] text-muted outline-none hover:bg-white/[0.07] hover:text-fg focus-visible:bg-white/[0.07]"
      >
        <Icon size={12} className="shrink-0" />
        <span className="truncate" data-no-i18n={server || undefined}>
          {location.label}
        </span>
        <ChevronDown size={12} className="shrink-0" />
      </button>
      {open && pos && createPortal(
        <div
          ref={popRef}
          role="dialog"
          className={cn(POPOVER_SURFACE, 'fixed z-[60] p-3')}
          style={{ left: pos.left, top: pos.top, width: pos.width }}
        >
          <div className="flex items-center gap-2 text-[12.5px] font-semibold text-fg">
            <Icon size={14} className="shrink-0" />
            {server ? <span data-no-i18n>{location.label}</span> : <span>Dieser Computer</span>}
          </div>
          <p className="mt-1.5 text-[12px] leading-relaxed text-muted">
            {server
              ? `Das Projekt liegt auf diesem Server. ${toolName} läuft deshalb dort, direkt in den Dateien. Die Vorschau läuft auf diesem Computer.`
              : `${toolName} läuft auf diesem Computer, direkt im Projektordner.`}
          </p>
          <div className="mt-2 truncate rounded-md bg-white/[0.05] px-2 py-1 font-mono text-[11px] text-muted" title={location.path} data-no-i18n>
            {location.path}
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-muted">
            Ein anderes Projekt öffnen – einen Ordner auf diesem Computer oder ein Projekt auf einem Server – wechselt auch den Ort.
          </p>
          <button
            type="button"
            className={cn(MENU_ITEM, 'mt-1.5 w-full')}
            onClick={() => {
              setOpen(false);
              openProjectSwitcher();
            }}
          >
            <FolderSearch size={14} />
            <span className="flex-1 text-left">Anderes Projekt öffnen …</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

function ChatToolBar({
  current,
  location,
  detection,
  menuOpen,
  setMenuOpen,
  onPick,
  onMore,
  onRestart,
}: {
  current: string;
  location: ChatLocation | null;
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
      {location && def.kind === 'terminal' && <LocationChip location={location} toolName={def.name} />}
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
