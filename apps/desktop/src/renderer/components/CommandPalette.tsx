import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BookOpen, FolderPlus, Keyboard, Pin, Search, Settings } from 'lucide-react';
import { formatHotkeyParts, resolveAllHotkeys, translateText, type KnownProjectEntry } from '@visual-workbench/core';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { usePersistentState } from '../hooks/usePersistentState';
import { cn, normPath } from '../lib/format';
import { Kbd, NoProjectIcon, ProjectMonogram, useDialogFocus } from './ui';

/*
 * Command palette modelled on T3 Code's `ui/command.tsx` + `CommandPalette`
 * (MIT, (c) T3 Tools Inc.): centered dialog-glass popup, search input with
 * icon, "Projekte" group, rows with monogram + meta line + shortcut, and the
 * keyboard-hint footer. While open, Strg+1..9 opens the n-th project.
 */

type Row =
  | { kind: 'project'; entry: KnownProjectEntry; shortcut: number | null }
  | { kind: 'action'; id: 'add' | 'settings' | 'shortcuts' | 'guide'; label: string; icon: ReactNode; keys?: string[] };

const NO_PROJECTS: KnownProjectEntry[] = [];

const SOURCE_LABEL: Record<KnownProjectEntry['source'], string> = {
  't3-code': 'Chat',
  recent: 'Zuletzt',
  discovered: 'Lokal',
};

export function CommandPalette({
  onClose,
  onShowShortcuts,
  onShowGuide,
  onOpenSettings,
}: {
  onClose: () => void;
  onShowShortcuts: () => void;
  onShowGuide?: () => void;
  onOpenSettings?: () => void;
}) {
  const { state, openProjectPath, openProjectDialog } = useWorkbenchState();
  const [pinned] = usePersistentState<string[]>('pinnedProjects', []);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  useDialogFocus(dialogRef);
  const listRef = useRef<HTMLDivElement | null>(null);

  const projects = state.knownProjects ?? NO_PROJECTS;
  const activeNorm = normPath(state.config.projectPath);

  const hotkeys = useMemo(() => resolveAllHotkeys(state.config.hotkeys), [state.config.hotkeys]);

  const rows = useMemo<Row[]>(() => {
    const pinnedSet = new Set(pinned.map((p) => p.toLowerCase()));
    const q = query.trim().toLowerCase();
    const sorted = projects.some((p) => p.t3Kind)
      ? projects
      : [...projects].sort(
          (x, y) => Number(pinnedSet.has(y.path.toLowerCase())) - Number(pinnedSet.has(x.path.toLowerCase())),
        );
    // Shortcut numbers follow the unfiltered order, like T3's project jump keys.
    const numbered = sorted.map((entry, i) => ({ entry, shortcut: i < 9 ? i + 1 : null }));
    const matches = q
      ? numbered.filter(({ entry }) => entry.title.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q))
      : numbered;
    const actions: Row[] = [
      { kind: 'action', id: 'add', label: 'Projekt hinzufügen', icon: <FolderPlus /> },
      {
        kind: 'action',
        id: 'settings',
        label: 'Einstellungen öffnen',
        icon: <Settings />,
        keys: formatHotkeyParts(hotkeys.openSettings),
      },
      {
        kind: 'action',
        id: 'shortcuts',
        label: 'Tastenkürzel anzeigen',
        icon: <Keyboard />,
        keys: formatHotkeyParts(hotkeys.showShortcuts),
      },
      ...(onShowGuide ? [{ kind: 'action' as const, id: 'guide' as const, label: 'Anleitung öffnen', icon: <BookOpen /> }] : []),
    ];
    const filteredActions = q
      ? actions.filter(
          (a) =>
            a.kind === 'action' &&
            (a.label.toLowerCase().includes(q) || translateText(a.label, 'en').toLowerCase().includes(q)),
        )
      : actions;
    return [...matches.map((m) => ({ kind: 'project' as const, ...m })), ...filteredActions];
  }, [projects, pinned, query, hotkeys, onShowGuide]);

  const shortcutRef = useRef(rows);
  shortcutRef.current = rows;

  useEffect(() => {
    setHighlight((h) => Math.min(h, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${highlight}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  const activate = (row: Row | undefined) => {
    if (!row) return;
    onClose();
    if (row.kind === 'project') void openProjectPath(row.entry.path);
    else if (row.id === 'add') void openProjectDialog();
    else if (row.id === 'settings') onOpenSettings?.();
    else if (row.id === 'guide') onShowGuide?.();
    else onShowShortcuts();
  };
  const activateRef = useRef(activate);
  activateRef.current = activate;

  // Capture phase so Strg+1..3 (panel focus) does not also fire while the palette is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        const n = Number(e.key);
        activateRef.current(shortcutRef.current.find((r) => r.kind === 'project' && r.shortcut === n));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const projectRows = rows.filter((r) => r.kind === 'project');
  const actionRows = rows.filter((r) => r.kind === 'action');

  const renderRow = (row: Row) => {
    const index = rows.indexOf(row);
    const isHighlighted = index === highlight;
    const common = {
      id: `${listId}-${index}`,
      role: 'option',
      'aria-selected': isHighlighted,
      tabIndex: -1,
      'data-index': index,
      onMouseMove: () => setHighlight(index),
      onClick: () => activate(row),
      className: cn(
        'flex min-h-8 w-full cursor-default items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-fg outline-none select-none',
        isHighlighted && 'bg-white/[0.09]',
      ),
    };
    if (row.kind === 'action') {
      return (
        <button key={row.id} type="button" {...common}>
          <span className="flex size-4 shrink-0 items-center justify-center text-muted [&_svg]:size-4">{row.icon}</span>
          <span className="min-w-0 flex-1 truncate">{row.label}</span>
          {row.keys && row.keys.length > 0 && (
            <span className="ms-2 flex shrink-0 items-center gap-0.5">
              {row.keys.map((k, idx) => (
                <Kbd key={`${k}-${idx}`}>{k}</Kbd>
              ))}
            </span>
          )}
        </button>
      );
    }
    const { entry, shortcut } = row;
    const isActive = normPath(entry.path) === activeNorm;
    const isPinned = entry.t3Kind
      ? Boolean(entry.t3Pinned)
      : pinned.some((p) => p.toLowerCase() === entry.path.toLowerCase());
    const sourceLabel = entry.remoteLabel
      ? `Chat · ${entry.remoteLabel}`
      : entry.t3Kind
        ? entry.t3Kind === 'tracked'
          ? `Chat · in ${entry.t3ParentTitle ?? 'Projekt'}`
          : 'Chat'
        : SOURCE_LABEL[entry.source];
    return (
      <button key={entry.id + entry.path} type="button" title={entry.path} {...common}>
        {entry.t3Kind === 'scratch' ? (
          <span className="flex size-5 shrink-0 items-center justify-center text-muted">
            <NoProjectIcon size={16} />
          </span>
        ) : (
          <ProjectMonogram title={entry.title} />
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate" data-no-i18n>{entry.title}</span>
          <span className="flex min-w-0 items-center gap-1 text-xs text-muted/70">
            {isActive && <span className="shrink-0 text-accent">Aktuell ·</span>}
            <span className="shrink-0">{sourceLabel}</span>
            <span className="shrink-0">·</span>
            <span className="truncate" data-no-i18n>{entry.path}</span>
          </span>
        </span>
        {isPinned && <Pin className="size-3 shrink-0 text-muted/70" />}
        {shortcut !== null && (
          <span className="ms-2 flex shrink-0 items-center gap-0.5">
            <Kbd>Strg</Kbd>
            <Kbd>{shortcut}</Kbd>
          </span>
        )}
      </button>
    );
  };

  return createPortal(
    <div className="wb-dialog-backdrop fixed inset-0 z-[2000] animate-wb-fade-in" onMouseDown={onClose}>
      <div className="flex h-full justify-center px-4 pt-[max(10vh,calc(25vh-6rem))]">
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="Befehlspalette"
          onMouseDown={(e) => e.stopPropagation()}
          className="wb-dialog-glass outline-none flex h-fit max-h-[26.25rem] w-full max-w-xl animate-wb-fade-in flex-col rounded-2xl"
        >
          <div className="relative flex items-center px-2 pt-2">
            <Search className="pointer-events-none absolute left-5 size-4 text-muted/70" />
            <input
              autoFocus
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={rows.length > 0 ? `${listId}-${highlight}` : undefined}
              aria-label="Projekte und Befehle durchsuchen"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlight(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlight((h) => Math.min(rows.length - 1, h + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlight((h) => Math.max(0, h - 1));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  activate(rows[highlight]);
                } else if (e.key === 'Backspace' && query === '') {
                  e.preventDefault();
                  onClose();
                }
              }}
              placeholder="Projekte und Befehle durchsuchen…"
              className="h-10 w-full bg-transparent ps-9 pe-2 text-base text-fg outline-none placeholder:text-muted/70"
            />
          </div>
          <div ref={listRef} id={listId} role="listbox" aria-label="Projekte und Befehle" className="min-h-0 flex-1 overflow-y-auto p-2">
            {rows.length === 0 && <div className="py-10 text-center text-sm text-muted">Keine Treffer.</div>}
            {projectRows.length > 0 && (
              <div>
                <div className="px-2 py-1.5 text-xs font-medium text-muted">Projekte</div>
                {projectRows.map(renderRow)}
              </div>
            )}
            {actionRows.length > 0 && (
              <div className={projectRows.length > 0 ? 'pt-1.5' : undefined}>
                <div className="px-2 py-1.5 text-xs font-medium text-muted">Aktionen</div>
                {actionRows.map(renderRow)}
              </div>
            )}
          </div>
          <div className="flex justify-between gap-2 rounded-b-[calc(1rem-1px)] border-t border-white/[0.07] bg-white/[0.025] px-4 py-2.5 text-sm font-medium text-muted">
            <div className="flex items-center gap-4">
              <FooterHint keys={['↑', '↓']} label="Navigieren" />
              <FooterHint keys={['Enter']} label="Auswählen" />
              <FooterHint keys={['⌫']} label="Zurück" />
            </div>
            <FooterHint keys={['Esc']} label="Schließen" />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function FooterHint({ keys, label }: { keys: string[]; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="flex items-center gap-0.5">
        {keys.map((k) => (
          <Kbd key={k} className="bg-white/[0.08] text-fg">
            {k}
          </Kbd>
        ))}
      </span>
      {label}
    </span>
  );
}
