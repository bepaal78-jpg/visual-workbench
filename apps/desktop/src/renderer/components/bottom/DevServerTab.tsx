import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Play, RotateCw, Search, Square, TriangleAlert, ArrowDownToLine, Terminal } from 'lucide-react';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import {
  cn,
  DEV_STATUS_LABELS,
  DEV_STATUS_TONE,
  displayUrl,
  formatDuration,
  formatRelative,
  formatTime,
  FRAMEWORK_LABELS,
} from '../../lib/format';
import { Badge, Button, IconTile, Segmented, StatusDot, TextInput } from '../ui';

type LogFilter = 'all' | 'stderr' | 'errors';

export function DevServerTab() {
  const { api, state, logs, run, sendToChat, notify } = useWorkbenchState();
  const { devServer, config } = state;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LogFilter>('all');
  const [follow, setFollow] = useState(true);
  const [, setTick] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  // refresh "vor x s" labels
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 5000);
    return () => window.clearInterval(id);
  }, []);

  const visibleLogs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return logs.filter((l) => {
      if (filter === 'stderr' && l.stream !== 'stderr') return false;
      if (filter === 'errors' && !l.isError) return false;
      if (q && !l.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [filter, logs, query]);

  useEffect(() => {
    if (!follow) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleLogs.length, follow]);

  const errorLogs = useMemo(() => logs.filter((l) => l.isError).slice(-30), [logs]);
  const hasError = devServer.status === 'error' || !!devServer.errorMessage || errorLogs.length > 0;
  const running = devServer.status === 'running' || devServer.status === 'reloading';
  const busy = devServer.status === 'starting' || devServer.status === 'reloading';

  const sendErrorToAi = async () => {
    const lines = errorLogs.map((l) => l.text).join('\n');
    const content = [
      `Der Dev-Server (${FRAMEWORK_LABELS[devServer.framework]}, \`${devServer.command || config.devCommand || '?'}\`) meldet einen Fehler.`,
      devServer.errorMessage ? `\nFehlermeldung:\n${devServer.errorMessage}` : '',
      lines ? `\nLetzte Fehler-Logs:\n\`\`\`\n${lines}\n\`\`\`` : '',
      '\nBitte analysiere die Ursache, behebe sie und prüfe danach Desktop & Handy.',
    ].join('');
    const ok = await sendToChat({ content, annotationIds: [] });
    if (ok) notify('ok', 'Fehler an den Chat gesendet.');
  };

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      {/* status column */}
      <div className="flex shrink-0 flex-col gap-3 overflow-y-auto border-b border-line p-4 lg:w-[340px] lg:border-r lg:border-b-0">
        <div className="flex items-center gap-3">
          <IconTile tone={DEV_STATUS_TONE[devServer.status]} size={36}>
            <Terminal size={16} />
          </IconTile>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <StatusDot tone={DEV_STATUS_TONE[devServer.status]} pulse={busy} />
              <span className="text-[14px] font-semibold">{DEV_STATUS_LABELS[devServer.status]}</span>
            </div>
            <div className="mt-1 flex flex-wrap gap-1">
              <Badge tone="accent">{FRAMEWORK_LABELS[devServer.framework]}</Badge>
              {running && (devServer.framework === 'web-vite' || devServer.framework === 'web-nextjs' || devServer.framework === 'expo-react-native' || devServer.framework === 'flutter') ? (
                <Badge tone="ok">HMR aktiv</Badge>
              ) : running ? (
                <Badge tone="neutral">Auto-Reload</Badge>
              ) : null}
            </div>
          </div>
        </div>
        <dl className="grid grid-cols-[92px_1fr] gap-x-2 gap-y-1.5 rounded-[12px] bg-white/[0.025] p-3 text-[11.5px]">
          <dt className="text-faint">Command</dt>
          <dd className="truncate font-mono text-fg" title={devServer.command}>
            {devServer.command || config.devCommand || '–'}
          </dd>
          <dt className="text-faint">Projekt</dt>
          <dd className="truncate font-mono text-muted" title={devServer.projectPath}>
            {devServer.projectPath || '–'}
          </dd>
          <dt className="text-faint">Desktop-URL</dt>
          <dd className="truncate font-mono text-muted">{displayUrl(devServer.desktopUrl) || '–'}</dd>
          <dt className="text-faint">Mobile-URL</dt>
          <dd className="truncate font-mono text-muted">{displayUrl(devServer.mobileUrl) || '–'}</dd>
          <dt className="text-faint">Letzter Reload</dt>
          <dd className="text-muted">
            {formatRelative(devServer.lastReloadAt)}
            {devServer.lastReloadDurationMs != null && (
              <span className="text-faint"> · {formatDuration(devServer.lastReloadDurationMs)}</span>
            )}
          </dd>
        </dl>
        <div className="flex flex-wrap gap-1.5">
          {running || busy ? (
            <Button
              size="sm"
              variant="danger"
              icon={<Square size={11} />}
              onClick={() => void run('Dev-Server stoppen', () => api.stopDev())}
            >
              Stoppen
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              icon={<Play size={12} />}
              disabled={!config.projectPath}
              onClick={() => void run('Dev-Server starten', () => api.startDev())}
            >
              Starten
            </Button>
          )}
          <Button
            size="sm"
            icon={<RotateCw size={12} className={busy ? 'animate-spin' : undefined} />}
            disabled={!config.projectPath || busy}
            onClick={() => void run('Dev-Server neu starten', () => api.restartDev())}
          >
            Neu starten
          </Button>
        </div>

        {hasError && (
          <div className="rounded-[12px] bg-danger/[0.08] p-3">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-danger">
              <TriangleAlert size={13} />
              {errorLogs.length || 1} Fehler erkannt
            </div>
            <div className="mt-1 line-clamp-3 font-mono text-[10.5px] whitespace-pre-wrap text-danger/80">
              {devServer.errorMessage || errorLogs[errorLogs.length - 1]?.text}
            </div>
            <Button
              size="xs"
              variant="danger"
              className="mt-2"
              icon={<Bot size={11} />}
              onClick={() => void sendErrorToAi()}
            >
              Fehler an KI senden
            </Button>
          </div>
        )}
      </div>

      {/* logs */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2">
          <div className="relative w-56">
            <Search size={12} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
            <TextInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Logs durchsuchen…"
              className="pl-6"
            />
          </div>
          <Segmented
            size="xs"
            value={filter}
            onChange={setFilter}
            ariaLabel="Log-Filter"
            options={[
              { value: 'all', label: 'Alle' },
              { value: 'stderr', label: 'stderr' },
              { value: 'errors', label: 'Fehler' },
            ]}
          />
          <button
            type="button"
            aria-pressed={follow}
            onClick={() => setFollow((v) => !v)}
            title="Automatisch mitscrollen"
            className={cn(
              'ml-auto inline-flex h-7 items-center gap-1 rounded-[8px] px-2.5 text-[12px] font-medium transition-colors active:scale-[0.97]',
              follow ? 'bg-white/[0.12] text-fg' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
            )}
          >
            <ArrowDownToLine size={11} /> Folgen
          </button>
          <span className="font-mono text-[10.5px] text-faint">{visibleLogs.length}</span>
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-auto bg-canvas py-1 font-mono text-[11.5px] leading-[1.55]">
          {visibleLogs.length === 0 ? (
            <div className="px-3 py-2 text-faint">Keine Log-Einträge.</div>
          ) : (
            visibleLogs.map((l) => (
              <div
                key={l.id}
                className={cn(
                  'flex gap-3 px-3 whitespace-pre-wrap hover:bg-hover/40',
                  l.isError ? 'bg-danger/[0.06] text-danger' : l.stream === 'stderr' ? 'text-warn' : l.stream === 'system' ? 'text-accent' : 'text-fg/85',
                )}
              >
                <span className="shrink-0 text-faint select-none">{formatTime(l.timestamp)}</span>
                <span className="min-w-0 break-all">{l.text}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
