import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Cloud, Columns2, FileCode2, Layers, Loader2, Pencil, Radio, RefreshCw, X } from 'lucide-react';
import type { ProjectVersion, ProjectVersionList } from '../types/workbenchApi';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { getVersionView, relativeTime, setVersionView, useVersionView, type VersionRef } from '../state/versionView';
import { cn } from '../lib/format';
import { IconButton, POPOVER_SURFACE } from './ui';

const GROUP_LABELS: Record<ProjectVersion['group'], string> = {
  version: 'Versionen',
  related: 'Weitere Apps & Seiten',
  page: 'Seiten in diesem Projekt',
};

/**
 * URL-bar button: lists other versions of the open project (sibling folders on the server or
 * this PC, older builds, extra HTML pages) – click shows one in the previews, the column icon
 * shows it next to the live desktop preview.
 */
export function VersionSwitcher() {
  const { api, state, notify } = useWorkbenchState();
  const view = useVersionView();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ProjectVersionList | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const projectPath = state.config.projectPath;
  const available = !!api.listVersions && !!api.openVersion && !!projectPath;

  const load = useCallback(
    async (refresh = false) => {
      if (!api.listVersions) return;
      setLoading(true);
      try {
        setList(await api.listVersions(refresh));
      } catch (err) {
        setList({ current: null, versions: [], error: err instanceof Error ? err.message : String(err) });
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  // New project → forget the shown version, preload the list quietly.
  const lastProject = useRef(projectPath);
  useEffect(() => {
    setList(null);
    // Only a real project switch resets the (window-shared) view – not a window that just opened.
    if (lastProject.current !== projectPath) setVersionView({ active: null, compare: null });
    lastProject.current = projectPath;
    if (available) void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath]);

  // The preview navigated away from the version's server (link, URL bar, live reload) → not "active" anymore.
  const desktopUrl = state.desktopCurrentUrl;
  useEffect(() => {
    const active = getVersionView().active;
    if (!active || !desktopUrl) return;
    try {
      if (new URL(desktopUrl).origin !== new URL(active.url).origin) setVersionView({ active: null });
    } catch {
      /* ignore */
    }
  }, [desktopUrl]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const width = 360;
    setPos({ top: r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const grouped = useMemo(() => {
    const g: [ProjectVersion['group'], ProjectVersion[]][] = [];
    for (const key of ['version', 'related', 'page'] as const) {
      const items = (list?.versions ?? []).filter((v) => v.group === key);
      if (items.length) g.push([key, items]);
    }
    return g;
  }, [list]);

  if (!available) return null;

  const resolve = async (v: ProjectVersion): Promise<VersionRef | null> => {
    setBusyId(v.id);
    try {
      const res = await api.openVersion!(v.id);
      if (!res.ok) {
        notify('error', `${v.name}: ${res.error}`);
        return null;
      }
      if (res.kind === 'project') {
        notify('info', `${v.name} wird als Projekt geöffnet – Dev-Server startet …`);
        setOpen(false);
        return null;
      }
      return { id: v.id, name: res.name, url: res.url };
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusyId(null);
    }
  };

  const show = async (v: ProjectVersion) => {
    const ref = await resolve(v);
    if (!ref) return;
    setVersionView({ active: ref, compare: getVersionView().compare?.id === v.id ? null : getVersionView().compare });
    // Phone first: the desktop's route sync then keeps both on the version's server.
    await api.navigatePreview('mobile', ref.url).catch(() => undefined);
    await api.navigatePreview('desktop', ref.url).catch(() => undefined);
    setOpen(false);
  };

  const makeLive = async (v: ProjectVersion) => {
    if (!api.makeVersionLive) return;
    setBusyId(v.id);
    try {
      const res = await api.makeVersionLive(v.id);
      if (!res.ok) notify('error', `${v.name}: ${res.error}`);
      else {
        notify('info', `${v.name} ist jetzt Live – Dev-Server startet …`);
        setVersionView({ active: null, compare: null });
        setOpen(false);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const rename = async (id: string, name: string) => {
    if (!api.renameVersion) return;
    try {
      if (await api.renameVersion(id, name)) await load(true);
      else notify('error', 'Umbenennen ging nicht – Liste neu laden');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const compare = async (v: ProjectVersion) => {
    if (view.compare?.id === v.id) {
      setVersionView({ compare: null });
      return;
    }
    const ref = await resolve(v);
    if (!ref) return;
    setVersionView({ compare: ref });
    setOpen(false);
  };

  const backToLive = async () => {
    setVersionView({ active: null });
    const d = state.devServer.desktopUrl || state.config.desktopUrl;
    const m = state.devServer.mobileUrl || state.config.mobileUrl || d;
    if (m) await api.navigatePreview('mobile', m).catch(() => undefined);
    if (d) await api.navigatePreview('desktop', d).catch(() => undefined);
    setOpen(false);
  };

  const count = list?.versions.length ?? 0;
  const label = view.active ? view.active.name : 'Live';

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          setOpen((o) => !o);
          if (!list && !loading) void load(false);
        }}
        title={
          view.active
            ? `Zeigt Version „${view.active.name}“ – klicken zum Wechseln`
            : `Versionen & Seiten des Projekts${count ? ` (${count} gefunden)` : ''} – wechseln oder vergleichen`
        }
        aria-expanded={open}
        className={cn(
          'inline-flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-[8px] px-2.5 text-[12px] font-medium transition-colors active:scale-[0.97]',
          view.active ? 'bg-white/[0.12] text-fg hover:bg-white/[0.17]' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
        )}
      >
        {view.active ? <Layers size={12} /> : <Radio size={12} className="text-ok" />}
        <span className="truncate">{label}</span>
        {!view.active && count > 0 && <span className="rounded-full bg-white/[0.08] px-1.5 text-[10px] text-muted">{count}</span>}
        <ChevronDown size={12} className="shrink-0 text-muted" />
      </button>
      {view.active && (
        <IconButton size="xs" label="Zurück zur Live-Version" onClick={() => void backToLive()}>
          <X size={12} />
        </IconButton>
      )}
      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label="Versionen"
            data-version-switcher
            className={cn(POPOVER_SURFACE, 'fixed z-[1000] flex max-h-[min(560px,75vh)] w-[360px] flex-col overflow-hidden')}
            style={{ top: pos.top, left: pos.left }}
          >
            <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
              <Layers size={13} className="text-muted" />
              <span className="text-[12.5px] font-semibold">Versionen</span>
              <span className="truncate text-[11px] text-faint" data-no-i18n>{list?.current?.name}</span>
              <IconButton size="xs" className="ml-auto" label="Neu suchen" onClick={() => void load(true)} disabled={loading}>
                <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
              <Row
                active={!view.active}
                icon={<Radio size={13} className="text-ok" />}
                name={list?.current ? `Live · ${list.current.name}` : 'Live (aktueller Stand)'}
                editName={list?.current?.name}
                detail={[list?.current?.originalName, state.devServer.status === 'running' ? 'Dev-Server' : 'Dev-Server aus'].filter(Boolean).join(' · ')}
                onClick={() => void backToLive()}
                rename={api.renameVersion && list?.current ? (n) => void rename('__current__', n) : undefined}
              />
              {loading && !list && (
                <div className="flex items-center gap-2 px-2 py-3 text-[11.5px] text-muted">
                  <Loader2 size={13} className="animate-spin" /> Suche Versionen …
                </div>
              )}
              {list?.error && <div className="px-2 py-2 text-[11px] text-danger">{list.error}</div>}
              {list && !loading && !list.versions.length && !list.error && (
                <div className="px-2 py-3 text-[11.5px] leading-relaxed text-muted">
                  Keine weiteren Versionen gefunden. Erkannt werden Nachbarordner mit gleichem Namen (z. B. „{list.current?.name}-v1“, „…-neu“) und weitere HTML-Seiten im Projekt.
                </div>
              )}
              {grouped.map(([group, items]) => (
                <div key={group} className="mt-1.5">
                  <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-wide text-faint uppercase">{GROUP_LABELS[group]}</div>
                  {items.map((v) => (
                    <Row
                      key={v.id}
                      active={view.active?.id === v.id}
                      busy={busyId === v.id}
                      icon={v.group === 'page' ? <FileCode2 size={13} /> : v.remote ? <Cloud size={13} /> : <Layers size={13} />}
                      userName
                    name={v.name}
                      detail={[v.kind === 'project' ? [v.detail, 'öffnet als Projekt'].filter(Boolean).join(' · ') : v.detail, relativeTime(v.modifiedAt)].filter(Boolean).join(' · ')}
                      title={`${v.location}${v.kind === 'project' ? '\nBraucht einen eigenen Dev-Server – wird als Projekt geöffnet.' : ''}`}
                      onClick={() => void show(v)}
                      live={v.projectPath && api.makeVersionLive ? () => void makeLive(v) : undefined}
                      rename={api.renameVersion ? (n) => void rename(v.id, n) : undefined}
                      compare={
                        v.kind === 'static'
                          ? { on: view.compare?.id === v.id, onClick: () => void compare(v) }
                          : undefined
                      }
                    />
                  ))}
                </div>
              ))}
            </div>
            <div className="border-t border-line px-3 py-1.5 text-[10.5px] leading-snug text-faint">
              Klick = in Desktop & Handy anzeigen · <Radio size={10} className="inline" /> = als Live festlegen (der bisherige Live-Stand bleibt als Version) · <Pencil size={10} className="inline" /> = umbenennen · <Columns2 size={10} className="inline" /> = neben Live vergleichen
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function Row({
  active,
  busy,
  icon,
  name,
  userName,
  detail,
  title,
  onClick,
  live,
  rename,
  editName,
  compare,
}: {
  active: boolean;
  busy?: boolean;
  icon: React.ReactNode;
  name: string;
  userName?: boolean;
  detail?: string;
  title?: string;
  onClick: () => void;
  live?: () => void;
  rename?: (name: string) => void;
  /** Text the rename field starts with (default: name). */
  editName?: string;
  compare?: { on: boolean; onClick: () => void };
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  if (editing) {
    const done = (save: boolean) => {
      setEditing(false);
      if (save && rename && draft.trim() !== (editName ?? name)) rename(draft);
    };
    return (
      <div className="flex items-center gap-2.5 rounded-lg bg-white/[0.07] px-2 py-1.5">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/[0.05] text-muted">
          <Pencil size={12} />
        </span>
        <input
          autoFocus
          value={draft}
          placeholder="Leer = ursprünglicher Name"
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => done(true)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') done(true);
            if (e.key === 'Escape') done(false);
          }}
          className="min-w-0 flex-1 rounded-md bg-black/30 px-2 py-1 text-[12.5px] text-fg outline-none ring-1 ring-accent/50"
        />
      </div>
    );
  }
  return (
    <div
      className={cn(
        'group flex items-center gap-1 rounded-lg pr-1 transition-colors',
        active ? 'bg-white/[0.12]' : 'hover:bg-white/[0.07]',
      )}
    >
      <button type="button" onClick={onClick} title={title} disabled={busy} className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left">
        <span className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/[0.05]', active ? 'text-accent-ink' : 'text-muted')}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate text-[12.5px]', active ? 'font-semibold text-accent-ink' : 'text-fg')} data-no-i18n={userName || undefined}>{name}</span>
          {detail && <span className="block truncate text-[10.5px] text-faint">{detail}</span>}
        </span>
      </button>
      {rename && (
        <IconButton
          size="xs"
          label="Umbenennen"
          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          onClick={() => {
            setDraft(editName ?? name);
            setEditing(true);
          }}
        >
          <Pencil size={12} />
        </IconButton>
      )}
      {live && (
        <IconButton
          size="xs"
          label="Als Live festlegen (wird das aktuelle Projekt mit eigenem Dev-Server)"
          className="opacity-55 group-hover:opacity-100 focus-visible:opacity-100"
          onClick={live}
        >
          <Radio size={12} />
        </IconButton>
      )}
      {compare && (
        <IconButton
          size="xs"
          active={compare.on}
          label={compare.on ? 'Vergleich beenden' : 'Neben Live vergleichen (geteilte Ansicht)'}
          className={cn(!compare.on && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
          onClick={compare.onClick}
        >
          <Columns2 size={12} />
        </IconButton>
      )}
    </div>
  );
}
