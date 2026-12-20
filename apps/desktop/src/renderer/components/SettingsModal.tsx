import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, Settings, X } from 'lucide-react';
import { cn } from '../lib/format';
import { usePersistentState } from '../hooks/usePersistentState';
import { IconButton, Kbd, ModalShell, Z_INDEX } from './ui';
import {
  KeybindingsSection,
  LayoutAndBehaviorSection,
  PreviewAndDevicesSection,
  ProjectConfigSection,
  SETTINGS_NAV,
  SETTINGS_PAGE_LABELS,
  T3AndSyncSection,
  type SettingsPageId,
} from './settings/SettingsSections';

export type { SettingsPageId };

/**
 * Full-screen/modal Settings view modelled directly after T3 Code's Settings UI:
 * left sidebar with search (`/`, `Ctrl+F`) & grouped navigation, sticky header with
 * breadcrumb & close button, and dark grouped card rows (`SettingsGroup` / `SettingsRow`).
 */
export function SettingsModal({
  open,
  initialPage,
  onClose,
}: {
  open: boolean;
  initialPage?: SettingsPageId | null;
  onClose: () => void;
}) {
  const [storedPage, setStoredPage] = usePersistentState<SettingsPageId>('settingsModalPage', 'layout');
  const [query, setQuery] = useState('');
  const [recordingHotkey, setRecordingHotkey] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const page: SettingsPageId = SETTINGS_PAGE_LABELS[storedPage] ? storedPage : 'layout';

  useEffect(() => {
    if (!open) return;
    if (initialPage && SETTINGS_PAGE_LABELS[initialPage]) {
      setStoredPage(initialPage);
    }
    setQuery('');
  }, [open, initialPage, setStoredPage]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (recordingHotkey) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (!inInput && e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose, recordingHotkey]);

  const normalizedQuery = query.trim().toLowerCase();

  const matchingNavPages = useMemo(() => {
    if (!normalizedQuery) return null;
    const matched = new Set<SettingsPageId>();
    for (const g of SETTINGS_NAV) {
      for (const item of g.items) {
        if (
          item.label.toLowerCase().includes(normalizedQuery) ||
          item.keywords.some((kw) => kw.includes(normalizedQuery))
        ) {
          matched.add(item.id);
        }
      }
    }
    return matched;
  }, [normalizedQuery]);

  if (!open) return null;

  return createPortal(
    <ModalShell
      onClose={onClose}
      ariaLabel="Workbench-Einstellungen"
      zIndexClass={Z_INDEX.settings}
      disableBackdropClose={recordingHotkey}
      className="flex h-[min(88vh,780px)] w-full max-w-[1060px]"
    >
      <div ref={panelRef} className="flex h-full w-full min-w-0">
        {/* Left sidebar (T3 Code style) */}
        <aside className="flex w-56 shrink-0 flex-col border-r border-white/[0.08] bg-[#060608] sm:w-60">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-white/[0.06] px-3.5">
            <Settings size={15} className="text-muted" />
            <span className="text-[13.5px] font-semibold tracking-tight text-fg">Einstellungen</span>
          </div>

          <div className="px-2.5 pt-2.5 pb-1">
            <label className="flex h-8 items-center gap-2 rounded-[10px] border border-white/[0.07] bg-white/[0.04] px-2.5 focus-within:border-accent">
              <Search size={13} className="shrink-0 text-muted" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Suchen…"
                className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-muted/60"
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="text-muted hover:text-fg"
                  title="Suche leeren"
                >
                  <X size={12} />
                </button>
              ) : (
                <Kbd className="h-4 min-w-4 text-[10px]">/</Kbd>
              )}
            </label>
          </div>

          <nav className="flex-1 space-y-4 overflow-y-auto px-2.5 py-2.5" aria-label="Einstellungsbereiche">
            {SETTINGS_NAV.map((group) => {
              const items = matchingNavPages
                ? group.items.filter((it) => matchingNavPages.has(it.id))
                : group.items;
              if (items.length === 0) return null;
              return (
                <div key={group.group} className="space-y-0.5">
                  <div className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-wider text-muted/75 uppercase">
                    {group.group}
                  </div>
                  {items.map((item) => {
                    const Icon = item.icon;
                    const active = !normalizedQuery && item.id === page;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setQuery('');
                          setStoredPage(item.id);
                        }}
                        className={cn(
                          'flex h-8 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left text-[13px] transition-colors',
                          active
                            ? 'bg-white/[0.12] font-medium text-fg'
                            : 'text-fg/85 hover:bg-white/[0.06] hover:text-fg',
                        )}
                      >
                        <Icon className={cn('size-4 shrink-0', active ? 'text-accent-ink' : 'text-muted')} />
                        <span className="truncate">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {matchingNavPages && matchingNavPages.size === 0 && (
              <div className="px-2.5 py-2 text-xs text-muted">
                Zeige passende Tastenkürzel rechts…
              </div>
            )}
          </nav>
        </aside>

        {/* Main settings column */}
        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] ps-6 pe-3">
            <div className="flex min-w-0 items-center gap-1.5 text-[13.5px]">
              <span className="text-muted">Einstellungen</span>
              <span className="text-muted/40">/</span>
              <span className="truncate font-medium text-fg">
                {normalizedQuery ? `Suche: „${query.trim()}“` : SETTINGS_PAGE_LABELS[page]}
              </span>
            </div>
            <IconButton size="sm" label="Einstellungen schließen (Esc)" onClick={onClose}>
              <X size={16} />
            </IconButton>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 pb-4">
              {normalizedQuery ? (
                <>
                  {(!matchingNavPages || matchingNavPages.has('keybindings') || normalizedQuery.length >= 1) && (
                    <KeybindingsSection filterQuery={query} onCaptureChange={setRecordingHotkey} />
                  )}
                  {matchingNavPages?.has('layout') && <LayoutAndBehaviorSection />}
                  {matchingNavPages?.has('preview') && <PreviewAndDevicesSection />}
                  {matchingNavPages?.has('project') && <ProjectConfigSection />}
                  {matchingNavPages?.has('t3') && <T3AndSyncSection />}
                </>
              ) : (
                <>
                  {page === 'layout' && <LayoutAndBehaviorSection />}
                  {page === 'preview' && <PreviewAndDevicesSection />}
                  {page === 'keybindings' && <KeybindingsSection onCaptureChange={setRecordingHotkey} />}
                  {page === 'project' && <ProjectConfigSection />}
                  {page === 't3' && <T3AndSyncSection />}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </ModalShell>,
    document.body,
  );
}
