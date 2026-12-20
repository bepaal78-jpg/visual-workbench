import { useEffect, useState } from 'react';
import { AlertTriangle, RotateCw, ScrollText } from 'lucide-react';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { Button, EmptyState } from './ui';

/** Local dev URL (localhost / 127.0.0.1) – only those depend on the dev server being up. */
export function isLocalDevUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url);
}

/** True while the preview of `url` cannot show anything yet (server starting / crashed). */
export function useDevServerGate(url: string): boolean {
  const { state } = useWorkbenchState();
  const st = state.devServer.status;
  return Boolean(url) && isLocalDevUrl(url) && (st === 'starting' || st === 'error');
}

/**
 * Shown instead of a white preview while the dev server starts (elapsed time + live log line) or
 * after it crashed (reason + restart). The preview appears by itself once the page answers.
 */
export function DevServerGate({ compact = false }: { compact?: boolean }) {
  const { api, state, run, logs, setBottomTab } = useWorkbenchState();
  const { devServer } = state;
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (devServer.status !== 'starting') return;
    setStartedAt(Date.now());
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [devServer.status, devServer.command]);

  const lastLine =
    [...logs]
      .reverse()
      .find((l) => l.text.trim() && !l.text.startsWith('▶'))
      ?.text.trim()
      .slice(0, 140) ?? '';
  const showLogs = (
    <Button size="xs" icon={<ScrollText size={11} />} onClick={() => setBottomTab('devserver')}>
      Log
    </Button>
  );

  if (devServer.status === 'error') {
    return (
      <EmptyState
        className={compact ? 'p-3' : undefined}
        icon={<AlertTriangle size={18} />}
        title="Dev-Server abgestürzt"
        description={devServer.errorMessage ?? 'Der Prozess wurde unerwartet beendet.'}
        action={
          <>
            <Button variant="primary" size="xs" icon={<RotateCw size={11} />} onClick={() => void run('Dev-Server starten', () => api.startDev())}>
              Neu starten
            </Button>
            {showLogs}
          </>
        }
      />
    );
  }

  const secs = Math.max(0, Math.round((now - startedAt) / 1000));
  return (
    <EmptyState
      className={compact ? 'p-3' : undefined}
      icon={<RotateCw size={18} className="animate-spin" />}
      title={`Dev-Server startet … ${secs} s`}
      description={
        <>
          <span className="block">
            {secs > 20
              ? 'Erster Start kompiliert einmal – danach laufen Änderungen per Hot-Reload ohne Build.'
              : 'Vorschau erscheint automatisch, sobald die Seite antwortet.'}
          </span>
          {lastLine && <span className="mt-1.5 block truncate font-mono text-[11px] text-muted/80">{lastLine}</span>}
        </>
      }
      action={showLogs}
    />
  );
}
