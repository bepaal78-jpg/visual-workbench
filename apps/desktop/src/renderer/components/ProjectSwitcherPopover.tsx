import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Folder, FolderPlus, Pin, PinOff, Plus, RefreshCw, Search, Server } from 'lucide-react';
import { openServerDialog } from './servers/ServerPanels';
import type { KnownProjectEntry } from '@visual-workbench/core';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { cn, normPath } from '../lib/format';
import { usePersistentState } from '../hooks/usePersistentState';
import {
  Button,
  CheckBadge,
  IconButton,
  MENU_ITEM,
  NoProjectIcon,
  POPOVER_SURFACE,
  ProjectMonogram,
  SearchInput,
  Select,
  TextInput,
} from './ui';

/*
 * Project picker modelled on T3 Code's `SidebarProjectScopeMenu` combobox
 * (MIT, (c) T3 Tools Inc.): underline search, "Add project", then projects
 * with monogram + pin button; the open project carries a check badge.
 */

interface ProjectSwitcherPopoverProps {
  open: boolean;
  onClose: () => void;
}

const NO_PROJECTS: KnownProjectEntry[] = [];

type Item =
  | { kind: 'add' }
  | { kind: 'server' }
  | { kind: 'create' }
  | { kind: 'project'; entry: KnownProjectEntry };

export function ProjectSwitcherPopover({ open, onClose }: ProjectSwitcherPopoverProps) {
  const { state, openProjectPath, openProjectDialog, createNewProject, refreshProjects } = useWorkbenchState();
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [template, setTemplate] = useState<'web-html' | 'vite-react' | 'empty'>('web-html');
  const [busy, setBusy] = useState(false);
  const [pinned, setPinned] = usePersistentState<string[]>('pinnedProjects', []);
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (target.closest('[data-projects-trigger]')) return;
      // The template picker's list is rendered in a portal, outside of this popover.
      if (target.closest('[role="listbox"][data-wb-ui]')) return;
      onClose();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setCreating(false);
      setHighlight(0);
    }
  }, [open]);

  const projects = state.knownProjects ?? NO_PROJECTS;
  const pinnedSet = useMemo(() => new Set(pinned.map((p) => p.toLowerCase())), [pinned]);

  const items = useMemo<Item[]>(() => {
    const q = query.trim().toLowerCase();
    const matches = q
      ? projects.filter((p) => p.title.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
      : projects;
    // T3-synced entries arrive already in T3's sidebar order (pinned first, then recent activity).
    // Only the legacy catalog falls back to local pins.
    const t3Synced = matches.some((p) => p.t3Kind);
    const sorted = t3Synced
      ? matches
      : [...matches].sort(
          (x, y) => Number(pinnedSet.has(y.path.toLowerCase())) - Number(pinnedSet.has(x.path.toLowerCase())),
        );
    const head: Item[] = q ? [] : [{ kind: 'add' }, { kind: 'server' }, { kind: 'create' }];
    return [...head, ...sorted.map((entry) => ({ kind: 'project' as const, entry }))];
  }, [projects, query, pinnedSet]);

  useEffect(() => {
    setHighlight((h) => Math.min(h, Math.max(0, items.length - 1)));
  }, [items.length]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${highlight}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  if (!open) return null;

  const activeNorm = normPath(state.config.projectPath);

  const togglePin = (entry: KnownProjectEntry) =>
    setPinned((prev) => {
      const key = entry.path.toLowerCase();
      return prev.some((p) => p.toLowerCase() === key)
        ? prev.filter((p) => p.toLowerCase() !== key)
        : [...prev, entry.path];
    });

  const activate = (item: Item) => {
    switch (item.kind) {
      case 'add':
        onClose();
        void openProjectDialog();
        return;
      case 'server':
        onClose();
        openServerDialog();
        return;
      case 'create':
        setCreating((c) => !c);
        return;
      case 'project':
        onClose();
        void openProjectPath(item.entry.path);
        return;
    }
  };

  const handleCreate = async () => {
    if (!newName.trim() || busy) return;
    setBusy(true);
    const ok = await createNewProject({ name: newName.trim(), template }).finally(() => setBusy(false));
    if (ok) {
      setNewName('');
      setCreating(false);
      onClose();
    }
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => Math.min(items.length - 1, h + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = items[highlight];
      if (item) activate(item);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div
      ref={rootRef}
      role="dialog"
      data-no-drag
      aria-label="Projekt wählen"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }}
      className={cn(POPOVER_SURFACE, 'absolute top-10 left-2 z-50 flex w-[min(18rem,92vw)] flex-col overflow-hidden')}
    >
      <div className="flex items-end">
        <SearchInput
          autoFocus
          wrapperClassName="flex-1 pe-1"
          icon={<Search />}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setHighlight(0);
          }}
          onKeyDown={onSearchKey}
          placeholder="Projekte durchsuchen…"
          aria-label="Projekte durchsuchen"
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={items.length > 0 ? `${listId}-${highlight}` : undefined}
        />
        <IconButton size="xs" label="Projektliste aktualisieren" className="me-2 mb-1.5" onClick={() => void refreshProjects()}>
          <RefreshCw size={12} />
        </IconButton>
      </div>

      <div ref={listRef} id={listId} role="listbox" aria-label="Projekte" className="max-h-[min(23rem,70vh)] overflow-y-auto px-1 py-1">
        {items.map((item, index) => {
          const highlighted = index === highlight;
          const common = {
            index,
            id: `${listId}-${index}`,
            highlighted,
            onHover: () => setHighlight(index),
            onSelect: () => activate(item),
          };
          if (item.kind === 'add') {
            return <MenuRow key="add" {...common} icon={<FolderPlus className="size-4" />} label="Projekt hinzufügen" />;
          }
          if (item.kind === 'server') {
            return <MenuRow key="server" {...common} icon={<Server className="size-4" />} label="Projekt auf einem Server öffnen" />;
          }
          if (item.kind === 'create') {
            return <MenuRow key="create" {...common} icon={<Plus className="size-4" />} label="Neues Projekt erstellen" />;
          }
          const entry = item.entry;
          const fromT3 = Boolean(entry.t3Kind);
          const isPinned = fromT3 ? Boolean(entry.t3Pinned) : pinnedSet.has(entry.path.toLowerCase());
          const isActive = normPath(entry.path) === activeNorm;
          const isTracked = entry.t3Kind === 'tracked';
          const glyph =
            entry.t3Kind === 'scratch' ? (
              <NoProjectIcon size={16} className="text-muted" />
            ) : isTracked ? (
              <Folder className="size-3.5" />
            ) : (
              <ProjectMonogram title={entry.title} />
            );
          return (
            <MenuRow
              key={entry.id + entry.path}
              {...common}
              title={isTracked && entry.t3ParentTitle ? `${entry.path} (verfolgt von ${entry.t3ParentTitle})` : entry.path}
              selected={isActive}
              indent={isTracked}
              icon={isActive ? <CheckBadge>{glyph}</CheckBadge> : glyph}
              userLabel
              label={entry.remoteLabel ? `${entry.title} · ${entry.remoteLabel}` : entry.title}
              trailing={
                fromT3 ? (
                  isPinned ? <Pin className="size-3 shrink-0 text-muted/70" aria-label="Im Chat angeheftet" /> : null
                ) : (
                  <PinButton
                    pinned={isPinned}
                    visible={highlighted}
                    onToggle={() => togglePin(entry)}
                  />
                )
              }
            />
          );
        })}
        {items.length === 0 && (
          <div className="px-2 py-5 text-center text-sm text-muted">Keine passenden Projekte</div>
        )}
      </div>

      {creating && (
        <div className="flex flex-col gap-2 border-t border-line p-2.5">
          <div className="text-xs font-medium text-muted">Neues Projekt in Dokumente\Projekte</div>
          <TextInput
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreate();
              if (e.key === 'Escape') {
                e.preventDefault();
                setCreating(false);
              }
            }}
            placeholder="z. B. meine-neue-app"
          />
          <Select
            value={template}
            onChange={(e) => setTemplate(e.target.value as 'web-html' | 'vite-react' | 'empty')}
            className="w-full"
          >
            <option value="web-html">Web Starter (Sofort)</option>
            <option value="vite-react">React + Vite</option>
            <option value="empty">Leerer Ordner</option>
          </Select>
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setCreating(false)}>
              Abbrechen
            </Button>
            <Button size="xs" variant="primary" disabled={!newName.trim() || busy} onClick={() => void handleCreate()}>
              Erstellen & öffnen
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function MenuRow({
  index,
  id,
  icon,
  label,
  userLabel,
  title,
  trailing,
  selected,
  indent,
  highlighted,
  onHover,
  onSelect,
}: {
  index: number;
  id: string;
  icon: ReactNode;
  label: string;
  /** The label is a project name, not app text: never translate it. */
  userLabel?: boolean;
  title?: string;
  trailing?: ReactNode;
  selected?: boolean;
  indent?: boolean;
  highlighted: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected ?? false}
      data-index={index}
      data-highlighted={highlighted}
      title={title}
      onMouseMove={onHover}
      onClick={onSelect}
      className={cn(MENU_ITEM, 'group/item', selected && 'bg-white/[0.06]', indent && 'ps-6')}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate" data-no-i18n={userLabel || undefined}>{label}</span>
      {trailing}
    </div>
  );
}

/** T3 `ProjectPinButton`: icon-xs ghost-muted; Pin ↔ PinOff on hover; hidden until the row is highlighted. */
function PinButton({ pinned, visible, onToggle }: { pinned: boolean; visible: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-label={pinned ? 'Projekt lösen' : 'Projekt anheften'}
      title={pinned ? 'Lösen' : 'Anheften'}
      aria-pressed={pinned}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={cn(
        'group/pin -me-1 inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-muted transition-[opacity,background-color,color] hover:bg-white/[0.06] hover:text-fg',
        pinned || visible ? 'opacity-100' : 'opacity-0',
      )}
    >
      {pinned ? (
        <>
          <Pin className="size-3.5 group-hover/pin:hidden" />
          <PinOff className="hidden size-3.5 group-hover/pin:block" />
        </>
      ) : (
        <Pin className="size-3.5" />
      )}
    </button>
  );
}
