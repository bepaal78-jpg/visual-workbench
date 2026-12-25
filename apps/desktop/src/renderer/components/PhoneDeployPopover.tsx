import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Download, Globe, LoaderCircle, Package, QrCode, RefreshCw, SendToBack, Smartphone, Wifi, X } from 'lucide-react';
import { renderSVG } from 'uqr';
import { useWorkbenchState } from '../state/WorkbenchContext';
import type { AdbDeployResult, PhoneInstallStatus } from '../types/workbenchApi';
import { useBuildTools } from '../hooks/useBuildTools';
import { BuildToolsNote } from './BuildToolsCard';
import { cn, displayUrl } from '../lib/format';
import { Button, IconButton, StatusDot, TextInput } from './ui';

const SAVED_ADB_KEY = 't3wb:adb-last-device';

interface SavedAdbPref {
  address: string;
  model?: string;
  serial?: string;
}

function readSavedAdb(): SavedAdbPref | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED_ADB_KEY) || 'null') as Partial<SavedAdbPref> | null;
    if (raw && typeof raw.address === 'string' && raw.address.trim()) {
      return { address: raw.address.trim(), model: raw.model, serial: raw.serial };
    }
  } catch {
    /* ignore */
  }
  return null;
}

function writeSavedAdb(pref: SavedAdbPref): void {
  try {
    localStorage.setItem(SAVED_ADB_KEY, JSON.stringify(pref));
  } catch {
    /* ignore */
  }
}

function randomToken(len: number): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => chars[b % chars.length]).join('');
}

function makeQrSession(): { service: string; password: string; payload: string } {
  const service = `STUDIO-t3wb-${randomToken(6)}`;
  const password = randomToken(8);
  return { service, password, payload: `WIFI:T:ADB;S:${service};P:${password};;` };
}

/**
 * "Aufs Handy": put the current project on a real Android phone –
 * QR-code wireless pairing (Android 11+), saved auto-reconnect, live preview (adb reverse), or APK install.
 */
/** Live status of "Auf mein Handy laden" (the run continues in the main process when the panel closes). */
function usePhoneInstall(): PhoneInstallStatus | null {
  const { api, notify } = useWorkbenchState();
  const [status, setStatus] = useState<PhoneInstallStatus | null>(null);
  useEffect(() => {
    if (!api.phoneInstall) return;
    let alive = true;
    void api
      .phoneInstall({ status: true })
      .then((s) => alive && setStatus(s))
      .catch(() => undefined);
    const off = api.onPhoneInstall?.((s) => setStatus(s));
    return () => {
      alive = false;
      off?.();
    };
  }, [api]);
  const last = useRef<string>('');
  useEffect(() => {
    if (!status || status.running || !status.finishedAt) return;
    const key = `${status.finishedAt}:${status.step}`;
    if (last.current === '') {
      last.current = key; // state from before this window opened: no toast
      return;
    }
    if (last.current === key) return;
    last.current = key;
    if (status.step !== 'cancelled') notify(status.ok ? 'ok' : 'error', status.detail);
  }, [status, notify]);
  useEffect(() => {
    if (status?.running && last.current === '') last.current = 'running';
  }, [status]);
  return status;
}

export function PhoneDeployButton({ previewUrl }: { previewUrl: string }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const install = usePhoneInstall();
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-phone-deploy="toggle"
        title="Aufs echte Handy laden (QR-Code, Live-Vorschau oder APK)"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'inline-flex h-6 shrink-0 items-center gap-1 rounded-[8px] px-2 text-[11.5px] font-medium transition-colors active:scale-[0.97]',
          open ? 'bg-white/[0.12] text-fg' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
        )}
      >
        {install?.running ? <LoaderCircle size={11} className="animate-spin" /> : <SendToBack size={11} />}
        <span className="hidden @min-[400px]:inline">Aufs Handy</span>
      </button>
      {open && <DeployPanel anchor={btnRef.current} previewUrl={previewUrl} install={install} onClose={() => setOpen(false)} />}
    </>
  );
}

function DeployPanel({ anchor, previewUrl, install, onClose }: { anchor: HTMLElement | null; previewUrl: string; install: PhoneInstallStatus | null; onClose: () => void }) {
  const { api, state, notify } = useWorkbenchState();
  const tools = useBuildTools();
  const needsTools = !!tools?.supported && tools.missing.length > 0;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 80, left: 80 });
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<AdbDeployResult | null>(null);
  const [saved, setSaved] = useState<SavedAdbPref | null>(() => readSavedAdb());
  const [address, setAddress] = useState(() => readSavedAdb()?.address ?? '');
  const [pairAddress, setPairAddress] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [showQr, setShowQr] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [qr, setQr] = useState(() => makeQrSession());
  const [qrStatus, setQrStatus] = useState('Warte auf Scan…');

  const ready = state.adbDevices.filter((d) => d.state === 'device');
  const active = ready.find((d) => d.serial === state.activeAdbSerial) ?? ready[0] ?? null;
  const unauthorized = state.adbDevices.find((d) => d.state === 'unauthorized');
  const devRunning = state.devServer.status === 'running' || state.devServer.status === 'reloading';
  const supported = !!api.adbOpenOnDevice;

  const qrSvg = useMemo(
    () =>
      renderSVG(qr.payload, {
        whiteColor: '#ffffff',
        blackColor: '#000000',
        border: 2,
        ecc: 'M',
      }),
    [qr.payload],
  );

  // Fixed position (the header row scrolls horizontally and would clip an absolute popover).
  useLayoutEffect(() => {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const width = 332;
    setPos({ top: r.bottom + 6, left: Math.max(8, Math.min(window.innerWidth - width - 8, r.right - width)) });
  }, [anchor]);

  useEffect(() => {
    void api.refreshAdb().catch(() => undefined);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || anchor?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll `adb mdns services` while QR pairing is open so scanning connects automatically.
  useEffect(() => {
    if (!showQr || active || !api.adbConnect) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setQrStatus('Warte auf Scan…');

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await api.adbConnect!({
          mode: 'qr-pair',
          service: qr.service,
          password: qr.password,
        });
        // The phone shows up as connected before this answer arrives – its success still counts.
        if (cancelled && !res.ok) return;
        if (res.ok) {
          if (res.address) {
            const pref: SavedAdbPref = { address: res.address, model: res.model, serial: res.serial };
            writeSavedAdb(pref);
            setSaved(pref);
            setAddress(res.address);
          }
          setResult(res);
          setShowQr(false);
          notify('ok', res.detail);
          return;
        }
        if (res.pending) {
          setQrStatus('Warte auf Scan…');
        } else {
          setQrStatus(res.detail);
        }
      } catch (err) {
        if (!cancelled) setQrStatus((err as Error).message || 'Scan-Prüfung fehlgeschlagen');
      }
      if (!cancelled) timer = setTimeout(() => void tick(), 1600);
    };

    timer = setTimeout(() => void tick(), 900);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showQr, qr.service, qr.password, active]);

  const act = async (label: string, fn: () => Promise<AdbDeployResult>) => {
    setBusy(label);
    setResult(null);
    try {
      const res = await fn();
      if (res.ok && res.address) {
        const pref: SavedAdbPref = { address: res.address, model: res.model, serial: res.serial };
        writeSavedAdb(pref);
        setSaved(pref);
        setAddress(res.address);
      }
      setResult(res);
      notify(res.ok ? 'ok' : 'error', res.detail);
    } catch (err) {
      const res = { ok: false, detail: (err as Error).message || String(err) };
      setResult(res);
      notify('error', res.detail);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Aufs Handy laden"
      data-phone-deploy="panel"
      style={{ top: pos.top, left: pos.left, width: 332 }}
      className="wb-dropdown-glass fixed z-[100] max-h-[85vh] overflow-y-auto rounded-[14px] p-3.5 text-[12px]"
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="text-[14px] font-semibold text-fg">Aufs Handy laden</span>
        <IconButton size="xs" className="ml-auto" label="Schließen" onClick={onClose}>
          <X size={12} />
        </IconButton>
      </div>

      {/* device */}
      <div className="mb-3 flex items-center gap-2 rounded-[12px] bg-white/[0.04] px-2.5 py-2" data-phone-deploy="device">
        <StatusDot tone={active ? 'ok' : unauthorized ? 'warn' : 'neutral'} />
        <span className="min-w-0 flex-1 truncate">
          {active
            ? `${active.model || active.serial}${active.androidVersion ? ` · Android ${active.androidVersion}` : ''}`
            : unauthorized
              ? 'Am Handy „USB-Debugging zulassen“ tippen'
              : 'Kein Handy verbunden'}
        </span>
        <IconButton size="xs" label="Handys suchen" onClick={() => void api.refreshAdb().catch(() => undefined)}>
          <RefreshCw size={11} />
        </IconButton>
      </div>

      {!active && saved && (
        <Button
          size="sm"
          className="mb-2 w-full justify-start"
          disabled={!api.adbConnect || !!busy}
          icon={busy === 'reconnect' ? <LoaderCircle size={12} className="animate-spin" /> : <Wifi size={12} />}
          data-phone-deploy="reconnect"
          onClick={() => void act('reconnect', () => api.adbConnect!({ mode: 'reconnect' }))}
        >
          Erneut verbinden: {saved.model || saved.address}
        </Button>
      )}

      {!active && !unauthorized && (
        <p className="mb-3 text-[11px] leading-relaxed text-muted">
          Ohne Kabel: <b>Per QR-Code koppeln</b> (wird fürs nächste Mal gespeichert). Oder per USB mit aktivem <b>USB-Debugging</b>.
        </p>
      )}

      {/* one click: build → APK → wait for phone → install + start */}
      {api.phoneInstall ? (
        <div className="mb-3" data-phone-deploy="install-app">
          {install?.running ? (
            <div className="rounded-[12px] bg-white/[0.06] px-2.5 py-2" role="status" data-phone-deploy="install-status">
              <div className="flex items-center gap-2 text-fg">
                <LoaderCircle size={12} className="shrink-0 animate-spin" />
                <span className="min-w-0 flex-1 leading-snug">{install.detail}</span>
              </div>
              <Button size="xs" variant="subtle" className="mt-1.5" data-phone-deploy="install-cancel" onClick={() => void api.phoneInstall!({ cancel: true })}>
                Abbrechen
              </Button>
            </div>
          ) : (
            <>
              <Button
                variant="primary"
                size="sm"
                className="w-full justify-start"
                icon={<Smartphone size={12} />}
                data-phone-deploy="install-build"
                onClick={() => void api.phoneInstall!({ build: true, installTools: needsTools }).catch(() => undefined)}
              >
                {needsTools ? 'Alles installieren & bauen' : 'App bauen & auf mein Handy laden'}
              </Button>
              {needsTools && tools && (
                <p className="mt-1 mb-1 text-[11px] leading-snug text-muted" data-phone-deploy="needs-tools">
                  <span>{`Fehlt noch auf diesem PC: ${tools.tools.filter((t) => !t.ok).map((t) => t.label).join(', ')}.`}</span> <BuildToolsNote mb={tools.missingMb} />
                </p>
              )}
              <Button
                size="sm"
                variant="subtle"
                className="mt-1 w-full justify-start"
                icon={<Package size={12} />}
                data-phone-deploy="install-apk"
                onClick={() => void api.phoneInstall!({ build: false }).catch(() => undefined)}
              >
                Ohne Neubau: letzte APK installieren
              </Button>
              {install && install.step !== 'idle' && install.finishedAt ? (
                <p className={cn('mt-1 text-[11px] leading-snug', install.ok ? 'text-ok' : 'text-danger')} data-phone-deploy="install-result">
                  {install.detail}
                </p>
              ) : (
                <p className="mt-1 text-[11px] leading-snug text-faint">
                  Baut auf diesem PC (Debug-Build) und installiert die App, sobald dein Handy verbunden ist (USB oder WLAN). Der Server rechnet nicht mit.
                </p>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          <Button
            size="sm"
            className="w-full justify-start"
            disabled={!supported || !!busy || !active}
            icon={busy === 'apk' ? <LoaderCircle size={12} className="animate-spin" /> : <Download size={12} />}
            data-phone-deploy="install-apk"
            onClick={() => void act('apk', () => api.adbInstallApk!({}))}
          >
            Gebaute App (APK) installieren & starten
          </Button>
          <p className="mt-1 mb-3 text-[11px] text-faint">Nimmt die neueste APK aus dem Projektordner.</p>
        </>
      )}

      {/* live preview */}
      <Button
        variant="primary"
        size="sm"
        className="w-full justify-start"
        disabled={!supported || !!busy || !active || !previewUrl}
        icon={busy === 'web' ? <LoaderCircle size={12} className="animate-spin" /> : <Globe size={12} />}
        data-phone-deploy="open-web"
        onClick={() => void act('web', () => api.adbOpenOnDevice!({ url: previewUrl }))}
      >
        Live-Vorschau im Handy-Browser öffnen
      </Button>
      <p className="mt-1 mb-3 text-[11px] text-faint">
        {previewUrl
          ? `${displayUrl(previewUrl) || previewUrl} – Änderungen laden am Handy automatisch neu.`
          : devRunning
            ? 'Keine Vorschau-URL erkannt.'
            : 'Zuerst den Dev-Server starten.'}
      </p>

      {/* QR pairing */}
      <Button
        size="sm"
        variant={showQr ? 'default' : 'subtle'}
        className="mb-2 w-full justify-start"
        disabled={!api.adbConnect}
        icon={<QrCode size={12} />}
        data-phone-deploy="qr-toggle"
        onClick={() => {
          setShowQr((v) => {
            const next = !v;
            if (next) {
              setQr(makeQrSession());
              setResult(null);
            }
            return next;
          });
        }}
      >
        Per QR-Code koppeln {showQr ? '▴' : '▾'}
      </Button>
      {showQr && !active && (
        <div className="mb-3 rounded-[12px] bg-white/[0.04] p-3 text-center" data-phone-deploy="qr-box">
          <div
            className="mx-auto mb-2.5 h-44 w-44 overflow-hidden rounded-[10px] bg-white p-1.5 [&>svg]:h-full [&>svg]:w-full"
            dangerouslySetInnerHTML={{ __html: qrSvg }}
          />
          <div className="mb-1 flex items-center justify-center gap-1.5 text-[11.5px] font-medium text-fg">
            <LoaderCircle size={11} className="animate-spin text-accent" />
            <span>{qrStatus}</span>
          </div>
          <p className="mb-2 text-[10.5px] leading-relaxed text-faint">
            Handy: Einstellungen → Entwickleroptionen → Drahtloses Debugging → <b>Gerät per QR-Code koppeln</b>
          </p>
          <Button
            size="xs"
            icon={<RefreshCw size={10} />}
            onClick={() => setQr(makeQrSession())}
          >
            Neuer QR-Code
          </Button>
        </div>
      )}

      {/* Manual WLAN */}
      <button
        type="button"
        onClick={() => setShowManual((v) => !v)}
        className="flex w-full items-center gap-1.5 text-[11.5px] text-muted hover:text-fg"
      >
        <Wifi size={12} /> Manuell per IP:Port / Code {showManual ? '▴' : '▾'}
      </button>
      {showManual && (
        <div className="mt-2 space-y-1.5">
          <TextInput
            placeholder="IP:Port (Drahtloses Debugging)"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            className="h-7 font-mono text-[11.5px]"
          />
          <div className="flex gap-1.5">
            <TextInput
              placeholder="Kopplung IP:Port (einmalig)"
              value={pairAddress}
              onChange={(e) => setPairAddress(e.target.value)}
              className="h-7 font-mono text-[11.5px]"
            />
            <TextInput
              placeholder="Code"
              value={pairCode}
              inputMode="numeric"
              maxLength={6}
              onChange={(e) => setPairCode(e.target.value.replace(/\D/g, ''))}
              className="h-7 w-20 shrink-0 font-mono text-[11.5px]"
            />
          </div>
          <Button
            size="sm"
            className="w-full"
            disabled={!api.adbConnect || !!busy || !(address.trim() || (pairAddress.trim() && pairCode))}
            icon={busy === 'wlan' ? <LoaderCircle size={12} className="animate-spin" /> : <Wifi size={12} />}
            onClick={() =>
              void act('wlan', () =>
                api.adbConnect!({ mode: 'manual', address, pairAddress, pairCode }),
              )
            }
          >
            Verbinden
          </Button>
        </div>
      )}

      {result && (
        <p
          data-phone-deploy="result"
          className={cn('mt-3 rounded-[10px] px-2.5 py-2 text-[11px] leading-relaxed', result.ok ? 'bg-ok/10 text-ok' : 'bg-danger/10 text-danger')}
        >
          {result.detail}
        </p>
      )}
    </div>
  );
}
