import { useEffect, useState } from 'react';
import { Bot, FileEdit, FilePen, FileSearch, Gauge, SquareTerminal, Wrench } from 'lucide-react';
import { useAiActivity } from '../state/aiActivity';
import { isUiFile, type ServiceStatusInfo } from '@visual-workbench/core';
import type { AiActivityStepView, PerfSnapshot } from '../../preload/api';
import { cn } from '../lib/format';
import { Button } from './ui';

/*
 * Where the AI works right now – fed by main/t3Activity.ts (T3's database, no tokens).
 * Pill: one line in the preview toolbar while the AI works on the UI (never for commands, tests, server code).
 * Tab: the run as a timeline of steps, edits with a small screenshot taken right after the change.
 */

const KIND_ICON: Record<AiActivityStepView['kind'], typeof Bot> = {
  edit: FileEdit,
  write: FilePen,
  read: FileSearch,
  command: SquareTerminal,
  tool: Wrench,
};

/** The pill stays this long after a UI edit, so quick edits don't make it flicker. */
const PILL_AFTER_EDIT_MS = 20_000;

export function AiActivityPill() {
  const { running, steps } = useAiActivity();
  const current = running ? steps.find((s) => (s.kind === 'edit' || s.kind === 'write') && isUiFile(s.file)) : undefined;
  const until = !current ? 0 : current.status === 'running' ? Infinity : (Date.parse(current.at) || 0) + PILL_AFTER_EDIT_MS;
  const [, rerender] = useState(0);
  useEffect(() => {
    const left = until - Date.now();
    if (left <= 0 || !Number.isFinite(left)) return;
    const timer = setTimeout(() => rerender((n) => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [until]);
  if (!current || until <= Date.now()) return null;
  const Icon = KIND_ICON[current.kind];
  return (
    <span
      title={current.file ?? current.label}
      className="inline-flex h-6 max-w-[240px] shrink-0 items-center gap-1.5 rounded-full bg-[#7c3aed]/20 px-2 text-[11px] font-medium text-[#c4b5fd]"
    >
      <span className="relative flex size-2 shrink-0">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#a78bfa] opacity-60" />
        <span className="relative inline-flex size-2 rounded-full bg-[#a78bfa]" />
      </span>
      <Icon size={12} className="shrink-0" />
      <span className="truncate">{current.label}</span>
    </span>
  );
}

export function AiStepsTabBadge() {
  const { running } = useAiActivity();
  if (!running) return null;
  return <span className="size-2 animate-pulse rounded-full bg-[#a78bfa]" />;
}

function time(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function AiStepsTab() {
  const { running, steps, thumbs } = useAiActivity();
  const [onlyEdits, setOnlyEdits] = useState(false);
  const list = onlyEdits ? steps.filter((s) => s.kind === 'edit' || s.kind === 'write') : steps;
  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-[12px] text-muted">
          <span className={cn('size-2 rounded-full', running ? 'animate-pulse bg-[#a78bfa]' : 'bg-white/20')} />
          {running ? 'KI arbeitet – jeder Schritt erscheint hier live' : 'Keine KI aktiv – letzte Schritte'}
          <label className="ml-auto flex items-center gap-1.5">
            <input type="checkbox" checked={onlyEdits} onChange={(e) => setOnlyEdits(e.target.checked)} />
            nur Änderungen
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {list.length === 0 && <div className="p-4 text-center text-[12px] text-faint">Noch keine KI-Schritte in diesem Projekt.</div>}
          <ol className="flex flex-col gap-1">
            {list.map((s) => {
              const Icon = KIND_ICON[s.kind];
              const thumb = thumbs[s.id];
              return (
                <li key={s.id} className="flex items-start gap-2 rounded-[10px] px-2 py-1.5 hover:bg-white/[0.04]">
                  <Icon size={14} className={cn('mt-0.5 shrink-0', s.kind === 'edit' || s.kind === 'write' ? 'text-[#a78bfa]' : 'text-muted')} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[12.5px]">
                      <span className="truncate text-fg">{s.label}</span>
                      {s.status === 'running' && <span className="shrink-0 text-[10.5px] text-[#c4b5fd]">läuft</span>}
                      {s.status === 'failed' && <span className="shrink-0 text-[10.5px] text-danger">fehlgeschlagen</span>}
                      <span className="ml-auto shrink-0 font-mono text-[10.5px] text-faint">{time(s.at)}</span>
                    </div>
                    {s.file && <div className="truncate font-mono text-[10.5px] text-faint" title={s.file}>{s.file}</div>}
                  </div>
                  {thumb && <img src={thumb} alt="" className="h-12 shrink-0 rounded-md border border-line object-cover" />}
                </li>
              );
            })}
          </ol>
        </div>
      </div>
      <PerfBox />
    </div>
  );
}

/** Leistungs-Wächter: measured only when this box is open (one sample every 3 s). */
function PerfBox() {
  const [perf, setPerf] = useState<PerfSnapshot | null>(null);
  const [live, setLive] = useState(false);
  useEffect(() => {
    const api = window.workbench;
    if (!api?.getPerf) return;
    let alive = true;
    const load = () => void api.getPerf!().then((p) => alive && setPerf(p)).catch(() => undefined);
    load();
    if (!live) return () => void (alive = false);
    const id = window.setInterval(load, 3000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [live]);
  if (!window.workbench?.getPerf) return null;
  const t = perf?.timings ?? {};
  const row = (label: string, key: string) =>
    t[key] ? (
      <div className="flex justify-between gap-2">
        <span>{label}</span>
        <span className="font-mono text-fg">{(t[key]!.last / 1000).toFixed(2)} s</span>
      </div>
    ) : null;
  return (
    <aside className="hidden w-[220px] shrink-0 flex-col gap-1.5 border-l border-line p-3 text-[11.5px] text-muted md:flex">
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-fg">
        <Gauge size={13} /> Leistung
      </div>
      {perf && (
        <>
          <div className="flex justify-between gap-2">
            <span>CPU (alle Prozesse)</span>
            <span className="font-mono text-fg">{perf.totalCpuPercent.toFixed(1)} %</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>RAM</span>
            <span className="font-mono text-fg">{perf.totalMemMB} MB</span>
          </div>
          {row('Start', 'startup')}
          {row('Versionswechsel', 'versionOpen')}
          {row('Version (KI)', 'versionSwitch')}
        </>
      )}
      <ServiceList services={perf?.services} />
      <Button size="sm" variant="ghost" onClick={() => setLive((v) => !v)}>
        {live ? 'Messung stoppen' : 'Live messen'}
      </Button>
    </aside>
  );
}

/** Dienste vom Service-Supervisor (kommt mit der Leistungsmessung, kein eigenes Polling). */
function ServiceList({ services }: { services?: ServiceStatusInfo[] | undefined }) {
  if (!services?.length) return null;
  const bad = services.filter((s) => s.status === 'failed');
  return (
    <div className="flex justify-between gap-2" title={services.map((s) => `${s.name}: ${s.status}${s.error ? ` (${s.error})` : ''}`).join('\n')}>
      <span>Dienste</span>
      <span className={bad.length ? 'font-mono text-danger' : 'font-mono text-fg'}>
        {bad.length ? `${bad.length} Fehler` : `${services.length} ok`}
      </span>
    </div>
  );
}
