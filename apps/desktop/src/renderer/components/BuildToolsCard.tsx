import { useEffect, useState } from 'react';
import { Check, Download, Hammer, LoaderCircle, Minus, X } from 'lucide-react';
import { useWorkbenchState } from '../state/WorkbenchContext';
import { useBuildTools } from '../hooks/useBuildTools';
import type { BuildToolsStatus } from '../types/workbenchApi';
import { ProgressBar } from './UpdateOverlay';
import { Button } from './ui';

const LATER_KEY = 'wb:build-tools-later';
const LICENSE_URL = 'https://developer.android.com/studio/terms';

const size = (mb: number): string => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`);

/** What the click means: download size and the Android licences that are accepted with it. */
export function BuildToolsNote({ mb }: { mb: number }) {
  return (
    <>
      <span>{`Download ca. ${size(mb)}, ohne Admin-Rechte.`}</span>{' '}
      <span>Mit dem Klick akzeptierst du die</span>{' '}
      <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-fg">
        Android-SDK-Lizenzen
      </a>
      .
    </>
  );
}

function ToolList({ status }: { status: BuildToolsStatus }) {
  return (
    <ul className="space-y-1 text-[12px]">
      {status.tools.map((t) => (
        <li key={t.id} className="flex items-center gap-2">
          {t.ok ? <Check size={12} className="shrink-0 text-ok" /> : <Download size={12} className="shrink-0 text-faint" />}
          <span className={t.ok ? 'text-muted' : 'text-fg'}>{t.label}</span>
          {!t.ok && t.mb > 0 && <span className="ml-auto text-[11px] text-faint tabular-nums">{size(t.mb)}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Tools list, progress and the one button – in the first-start card and in the settings. */
export function BuildToolsPanel({ status }: { status: BuildToolsStatus }) {
  const { api } = useWorkbenchState();
  const act = (a: 'install' | 'cancel') => void api.buildTools?.(a).catch(() => undefined);
  return (
    <div className="space-y-2.5" data-build-tools>
      <ToolList status={status} />
      {status.running ? (
        <div className="space-y-2" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-[11.5px] text-muted">
            <LoaderCircle size={12} className="shrink-0 animate-spin" />
            <span className="min-w-0 flex-1">{status.detail}</span>
          </div>
          <ProgressBar progress={status.progress} />
          <Button size="xs" variant="subtle" data-build-tools-cancel onClick={() => act('cancel')}>
            Abbrechen
          </Button>
        </div>
      ) : status.missing.length > 0 ? (
        <>
          {status.error && (
            <p className="text-[11.5px] leading-snug text-danger" role="alert">
              {status.error}
            </p>
          )}
          {status.supported ? (
            <>
              <Button variant="primary" size="sm" className="w-full" icon={<Download size={13} />} data-build-tools-install onClick={() => act('install')}>
                Alles installieren
              </Button>
              <p className="text-[11px] leading-snug text-faint">
                <BuildToolsNote mb={status.missingMb} />
              </p>
            </>
          ) : (
            <p className="text-[11.5px] leading-snug text-muted">Die automatische Einrichtung gibt es bisher nur für Windows (x64).</p>
          )}
        </>
      ) : (
        <p className="text-[11.5px] text-ok">Alles da – Apps können gebaut werden.</p>
      )}
    </div>
  );
}

/** First start: offers to install everything for building phone apps. While it runs it can be minimized to a small pill. */
export function BuildToolsCard({ hold }: { hold: boolean }) {
  const status = useBuildTools();
  const [later, setLater] = useState(() => {
    try {
      return localStorage.getItem(LATER_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [ran, setRan] = useState(false);
  const [mini, setMini] = useState(false);
  const running = status?.running ?? false;
  const failed = !running && !!status && (!!status.error || status.missing.length > 0);
  useEffect(() => {
    if (running) setRan(true);
  }, [running]);
  // Minimized: a problem opens the card again, success only shows briefly.
  useEffect(() => {
    if (!mini || running || !ran) return;
    if (failed) return setMini(false);
    const t = window.setTimeout(() => {
      setRan(false);
      setMini(false);
    }, 5000);
    return () => window.clearTimeout(t);
  }, [mini, running, ran, failed]);
  const close = () => {
    setLater(true);
    setRan(false);
    try {
      localStorage.setItem(LATER_KEY, '1');
    } catch {
      /* storage off: only for this session */
    }
  };
  if (!status?.supported || hold) return null;
  const offer = status.missing.length > 0 && !later;
  if (!offer && !running && !ran) return null;
  if (mini && !failed) {
    return (
      <button
        type="button"
        onClick={() => setMini(false)}
        className="wb-update-card pointer-events-auto flex h-8 items-center gap-2 rounded-full border border-line bg-elevated/95 px-3 text-[11.5px] text-muted shadow-[0_8px_20px_-10px_rgb(0_0_0_/_0.8)] transition-colors hover:bg-hover hover:text-fg"
        aria-label="Apps fürs Handy bauen"
        title={running ? status.detail : 'Fertig eingerichtet.'}
        data-build-tools-mini
      >
        {running ? <LoaderCircle size={12} className="shrink-0 animate-spin" /> : <Check size={12} className="shrink-0 text-ok" />}
        {!running ? <span>Fertig eingerichtet.</span> : status.progress === undefined ? <Hammer size={12} /> : <span className="tabular-nums">{`${Math.round(status.progress * 100)} %`}</span>}
      </button>
    );
  }
  return (
    <div
      className="wb-update-card pointer-events-auto w-[320px] rounded-[12px] border border-line bg-elevated/95 p-3.5 shadow-[0_12px_32px_-12px_rgb(0_0_0_/_0.8)]"
      role="region"
      aria-label="Apps fürs Handy bauen"
      data-build-tools-card
    >
      <div className="mb-3 flex items-start gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-white/[0.06] text-fg">
          <Hammer size={15} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-fg">Apps fürs Handy bauen</div>
          <div className="text-[11.5px] leading-snug text-muted">
            {running ? 'Wird eingerichtet – du kannst weiterarbeiten.' : status.missing.length > 0 ? 'Dafür fehlen auf diesem PC noch ein paar Programme.' : 'Fertig eingerichtet.'}
          </div>
        </div>
        {running ? (
          <button type="button" onClick={() => setMini(true)} className="rounded-[6px] p-1 text-faint transition-colors hover:bg-hover hover:text-fg" aria-label="Minimieren" title="Minimieren" data-build-tools-minimize>
            <Minus size={14} />
          </button>
        ) : (
          <button type="button" onClick={close} className="rounded-[6px] p-1 text-faint transition-colors hover:bg-hover hover:text-fg" aria-label="Später" title="Später (steht auch in den Einstellungen)">
            <X size={14} />
          </button>
        )}
      </div>
      <BuildToolsPanel status={status} />
    </div>
  );
}
