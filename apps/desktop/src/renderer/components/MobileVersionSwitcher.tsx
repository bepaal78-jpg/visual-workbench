import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Cloud, FileCode2, Layers, Loader2, Radio, RefreshCw, X } from 'lucide-react';
import type { ProjectVersion, ProjectVersionList } from '../types/workbenchApi';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { relativeTime } from '../state/versionView';
import { cn } from '../lib/format';
import { IconButton, POPOVER_SURFACE } from './ui';

/**
 * The phone's own version: shows a built version ONLY in the phone preview while the desktop
 * stays as it is (live or another version). Version servers are short-lived → not persisted.
 */
interface MobileVersion {
  id: string;
  name: string;
  url: string;
}

let current: MobileVersion | null = null;
const listeners = new Set<() => void>();
function setMobileVersion(v: MobileVersion | null): void {
  current = v;
  for (const l of listeners) l();
}
function useMobileVersion(): MobileVersion | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}

const sameOrigin = (a: string, b: string): boolean => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
};

export function MobileVersionSwitcher() {
  const { api, state, notify } = useWorkbenchState();
  const shown = useMobileVersion();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ProjectVersionList | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const projectPath = state.config.projectPath;
  const available = !!api.listVersions && !!api.openVersionDirect && !!projectPath;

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

  // Another project → the phone shows live again.
  useEffect(() => {
    setList(null);
    setMobileVersion(null);
  }, [projectPath]);

  // The phone left the version's server (both switched by the main switcher, link, live reload) → not shown anymore.
  const mobileUrl = state.mobileCurrentUrl;
  useEffect(() => {
    if (current && mobileUrl && !sameOrigin(mobileUrl, current.url)) setMobileVersion(null);
  }, [mobileUrl]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const width = 320;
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

  if (!available) return null;

  const show = async (v: ProjectVersion) => {
    setBusyId(v.id);
    try {
      const res = await api.openVersionDirect!(v.id);
      if (!res.ok) return notify('error', `${v.name}: ${res.error}`);
      if (res.kind !== 'static') return;
      setMobileVersion({ id: v.id, name: res.name, url: res.url });
      await api.navigatePreview('mobile', res.url);
      setOpen(false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const backToLive = async () => {
    setMobileVersion(null);
    const d = state.devServer.desktopUrl || state.config.desktopUrl;
    const m = state.devServer.mobileUrl || state.config.mobileUrl || d;
    if (m) await api.navigatePreview('mobile', m).catch(() => undefined);
    setOpen(false);
  };

  const versions = list?.versions ?? [];

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-mobile-version
        onClick={() => {
          setOpen((o) => !o);
          if (!list && !loading) void load(false);
        }}
        title={shown ? `Handy zeigt „${shown.name}“ – Desktop unverändert. Klicken zum Wechseln` : 'Nur das Handy auf eine andere Version stellen'}
        aria-expanded={open}
        className={cn(
          'inline-flex h-6 max-w-[130px] shrink-0 items-center gap-1 rounded-[8px] px-2 text-[11.5px] font-medium transition-colors active:scale-[0.97]',
          shown ? 'bg-white/[0.12] text-fg hover:bg-white/[0.17]' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
        )}
      >
        {shown ? <Layers size={12} /> : <Radio size={12} className="text-ok" />}
        <span className="truncate">{shown ? `Handy: ${shown.name}` : 'Live'}</span>
        <ChevronDown size={11} className="shrink-0 opacity-70" />
      </button>
      {shown && (
        <IconButton size="xs" label="Handy zurück auf Live" onClick={() => void backToLive()}>
          <X size={12} />
        </IconButton>
      )}
      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label="Version nur fürs Handy"
            className={cn(POPOVER_SURFACE, 'fixed z-[1000] flex max-h-[min(480px,70vh)] w-[320px] flex-col overflow-hidden')}
            style={{ top: pos.top, left: pos.left }}
          >
            <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
              <Layers size={13} className="text-muted" />
              <span className="text-[12.5px] font-semibold">Version nur fürs Handy</span>
              <IconButton size="xs" className="ml-auto" label="Neu suchen" onClick={() => void load(true)} disabled={loading}>
                <RefreshCw size={12} className={loading ? 'animate-spin' : undefined} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
              <Item active={!shown} icon={<Radio size={13} className="text-ok" />} name="Live (aktueller Stand)" onClick={() => void backToLive()} />
              {loading && !list && (
                <div className="flex items-center gap-2 px-2 py-3 text-[11.5px] text-muted">
                  <Loader2 size={13} className="animate-spin" /> Suche Versionen …
                </div>
              )}
              {list?.error && <div className="px-2 py-2 text-[11px] text-danger">{list.error}</div>}
              {list && !loading && !versions.length && !list.error && (
                <div className="px-2 py-3 text-[11.5px] leading-relaxed text-muted">Keine weiteren Versionen gefunden.</div>
              )}
              {versions.map((v) => {
                const ok = v.kind === 'static';
                return (
                  <Item
                    key={v.id}
                    active={shown?.id === v.id}
                    busy={busyId === v.id}
                    disabled={!ok}
                    icon={v.group === 'page' ? <FileCode2 size={13} /> : v.remote ? <Cloud size={13} /> : <Layers size={13} />}
                    userName
                    name={v.name}
                    detail={ok ? [v.detail, relativeTime(v.modifiedAt)].filter(Boolean).join(' · ') : 'kein fertiger Build – nur über den Desktop-Schalter (für beide)'}
                    onClick={() => void show(v)}
                  />
                );
              })}
            </div>
            <div className="border-t border-line px-3 py-1.5 text-[10.5px] leading-snug text-faint">
              Ändert nur das Handy – der Desktop zeigt weiter, was er gerade zeigt.
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function Item({
  active,
  busy,
  disabled,
  icon,
  name,
  userName,
  detail,
  onClick,
}: {
  active: boolean;
  busy?: boolean;
  disabled?: boolean;
  icon: React.ReactNode;
  name: string;
  userName?: boolean;
  detail?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled || busy}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors',
        active ? 'bg-white/[0.12] text-fg' : 'hover:bg-white/[0.06]',
        disabled && 'cursor-not-allowed opacity-45 hover:bg-transparent',
      )}
    >
      <span className="shrink-0 text-muted">{busy ? <Loader2 size={13} className="animate-spin" /> : icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] font-medium" data-no-i18n={userName || undefined}>{name}</span>
        {detail && <span className="block truncate text-[10.5px] text-faint">{detail}</span>}
      </span>
    </button>
  );
}
