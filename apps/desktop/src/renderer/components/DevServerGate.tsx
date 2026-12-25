import { useEffect, useState } from 'react';
import { AlertTriangle, Bot, RotateCw, ScrollText } from 'lucide-react';
import { useWorkbenchLogs, useWorkbenchState } from '../state/WorkbenchContext';
import { FRAMEWORK_LABELS } from '../lib/format';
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

/** Sends the dev server's error + last error lines to the chat on the left. */
export function useSendDevErrorToAi(): () => Promise<void> {
  const { state, sendToChat, notify } = useWorkbenchState();
  const logs = useWorkbenchLogs();
  const { devServer, config } = state;
  return async () => {
    const lines = logs.filter((l) => l.isError).slice(-30).map((l) => l.text).join('\n');
    const content = [
      `Der Dev-Server (${FRAMEWORK_LABELS[devServer.framework]}, \`${devServer.command || config.devCommand || '?'}\`) meldet einen Fehler.`,
      devServer.errorMessage ? `\nFehlermeldung:\n${devServer.errorMessage}` : '',
      lines ? `\nLetzte Fehler-Logs:\n\`\`\`\n${lines}\n\`\`\`` : '',
      '\nBitte analysiere die Ursache, behebe sie und prüfe danach Desktop & Handy.',
    ].join('');
    const ok = await sendToChat({ content, annotationIds: [] });
    if (ok) notify('ok', 'Fehler an den Chat gesendet.');
  };
}

/**
 * Shown instead of a white preview while the dev server starts (elapsed time + live log line) or
 * after it crashed (reason + restart). The preview appears by itself once the page answers.
 */
export function DevServerGate({ compact = false }: { compact?: boolean }) {
  const { api, state, run, setBottomTab } = useWorkbenchState();
  const logs = useWorkbenchLogs();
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

  const sendErrorToAi = useSendDevErrorToAi();
  const installing = devServer.phase === 'installing';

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
            <Button variant="primary" size="xs" icon={<RotateCw size={11} />} onClick={() => void run('Dev-Server neu starten', () => api.restartDev())}>
              Neu starten
            </Button>
            <Button size="xs" icon={<Bot size={11} />} onClick={() => void sendErrorToAi()}>
              Fehler an KI senden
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
      title={installing ? `Pakete werden installiert … ${secs} s` : `Dev-Server startet … ${secs} s`}
      description={
        <>
          <span className="block">
            {installing
              ? 'Fehlende Pakete werden einmalig installiert, danach startet der Dev-Server von selbst.'
              : secs > 20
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
