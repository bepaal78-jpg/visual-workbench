import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Copy, RotateCw, TerminalSquare } from 'lucide-react';
import { chatToolById, type ChatTermEvent } from '@visual-workbench/core';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import { Button, EmptyState } from '../ui';

const THEME = {
  background: '#000000',
  foreground: '#f1f3f7',
  cursor: '#f1f3f7',
  cursorAccent: '#000000',
  selectionBackground: 'rgba(120, 140, 255, 0.35)',
  black: '#1a1a1a',
  red: '#ff6b6b',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#7aa2ff',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e5e7eb',
  brightBlack: '#6b7280',
  brightRed: '#ff8787',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#a5bfff',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#ffffff',
};

type Status = { kind: 'starting' } | { kind: 'running' } | { kind: 'exited'; code: number | null } | { kind: 'error'; detail: string };

/**
 * One terminal chat tool (Claude Code, Codex, …) running in the project. The process lives in the
 * main process; this view can unmount and re-attach without losing the session.
 */
export function TerminalChat({ toolId, active, restartToken }: { toolId: string; active: boolean; restartToken: number }) {
  const { api, notify } = useWorkbenchState();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const idRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  const [status, setStatus] = useState<Status>({ kind: 'starting' });
  const [where, setWhere] = useState('');
  const def = chatToolById(toolId);
  const supported = Boolean(api.openChatTerm && api.onChatTerm);

  const fit = useCallback(() => {
    const host = hostRef.current;
    const term = termRef.current;
    const fitter = fitRef.current;
    if (!host || !term || !fitter || host.clientWidth < 40 || host.clientHeight < 40) return;
    try {
      fitter.fit();
    } catch {
      return;
    }
    if (idRef.current) void api.resizeChatTerm?.(idRef.current, term.cols, term.rows);
  }, [api]);

  const start = useCallback(
    async (restart: boolean) => {
      const term = termRef.current;
      if (!term || !api.openChatTerm) return;
      setStatus({ kind: 'starting' });
      fit();
      const info = await api.openChatTerm({ toolId, cols: term.cols, rows: term.rows, restart });
      if (termRef.current !== term) return;
      if (!info.ok) {
        idRef.current = null;
        setStatus({ kind: 'error', detail: info.detail });
        return;
      }
      idRef.current = info.id;
      setWhere(info.where);
      term.reset();
      if (info.buffer) term.write(info.buffer);
      setStatus(info.alive ? { kind: 'running' } : { kind: 'exited', code: info.exitCode });
      if (activeRef.current) {
        void api.focusChatTerm?.(info.id);
        term.focus();
      }
      fit();
    },
    [api, fit, toolId],
  );

  // Terminal + session: created once per tool/project (the parent keys this component by both).
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !supported) return;
    const term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: false,
      macOptionIsMeta: true,
      theme: THEME,
    });
    const fitter = new FitAddon();
    term.loadAddon(fitter);
    term.open(host);
    termRef.current = term;
    fitRef.current = fitter;

    // Copy/paste like other terminals: Ctrl+C copies when text is selected, Ctrl+V / Ctrl+Shift+V pastes.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const mod = ev.ctrlKey || ev.metaKey;
      const key = ev.key.toLowerCase();
      if (mod && key === 'c' && (ev.shiftKey || term.hasSelection())) {
        if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      if (mod && key === 'v') {
        ev.preventDefault();
        void navigator.clipboard
          .readText()
          .then((text) => text && term.paste(text))
          .catch(() => {});
        return false;
      }
      return true;
    });
    const input = term.onData((data) => {
      if (idRef.current) void api.writeChatTerm?.(idRef.current, data);
    });
    const off = api.onChatTerm!((ev: ChatTermEvent) => {
      if (ev.id !== idRef.current) return;
      if (ev.type === 'data') term.write(ev.data);
      else setStatus({ kind: 'exited', code: ev.exitCode });
    });
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fit);
    });
    ro.observe(host);
    void start(false);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      off();
      input.dispose();
      termRef.current = null;
      fitRef.current = null;
      idRef.current = null;
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported]);

  // Restart on request from the header.
  const lastRestart = useRef(restartToken);
  useEffect(() => {
    if (restartToken === lastRestart.current) return;
    lastRestart.current = restartToken;
    void start(true);
  }, [restartToken, start]);

  useEffect(() => {
    activeRef.current = active;
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      fit();
      termRef.current?.focus();
      if (idRef.current) void api.focusChatTerm?.(idRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [active, api, fit]);

  if (!supported) {
    return (
      <EmptyState
        icon={<TerminalSquare size={20} />}
        title="Terminal nicht verfügbar"
        description="Terminal-Chats gibt es nur in der Desktop-App."
      />
    );
  }

  const copyInstall = (cmd: string) => {
    void navigator.clipboard.writeText(cmd).then(
      () => notify('ok', 'Befehl kopiert'),
      () => {},
    );
  };

  // A local Windows terminal (path like C:\…) needs the Windows install line; servers keep the POSIX one.
  const installCmd = (/^[A-Za-z]:\\/.test(where) || (!where && navigator.platform.startsWith('Win')) ? def?.installWin : undefined) ?? def?.install;
  return (
    <div className="relative flex h-full min-h-0 flex-col bg-black">
      <div ref={hostRef} data-no-i18n className="wb-term min-h-0 flex-1 overflow-hidden px-2 pt-1.5" title={where || undefined} />
      {status.kind === 'exited' && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line bg-surface px-3 py-2 text-[12.5px] text-muted">
          <span className="min-w-0 flex-1 truncate" title={status.code !== null && status.code !== 0 ? `Code ${status.code}` : undefined}>
            {status.code !== null && status.code !== 0 ? `${def?.name ?? toolId} wurde beendet (Code ${status.code}).` : `${def?.name ?? toolId} wurde beendet.`}
          </span>
          <Button size="sm" icon={<RotateCw size={13} />} onClick={() => void start(true)}>
            Neu starten
          </Button>
        </div>
      )}
      {status.kind === 'error' && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/90 p-6">
          <div className="flex max-w-sm flex-col items-center gap-3 text-center">
            <TerminalSquare size={22} className="text-muted" />
            <div className="text-[13.5px] font-semibold text-fg">{status.detail}</div>
            {installCmd && (
              <button
                type="button"
                onClick={() => copyInstall(installCmd)}
                className="group flex max-w-full items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-left font-mono text-[12px] text-fg hover:border-line-strong"
                data-no-i18n
              >
                <span className="min-w-0 truncate">{installCmd}</span>
                <Copy size={13} className="shrink-0 text-muted group-hover:text-fg" />
              </button>
            )}
            {def?.website && !def.install && <div className="text-[12px] text-muted" data-no-i18n>{def.website}</div>}
            <Button size="sm" icon={<RotateCw size={13} />} onClick={() => void start(true)}>
              Erneut versuchen
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
