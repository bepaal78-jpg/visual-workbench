import { useBuildTools } from '../../hooks/useBuildTools';
import { BuildToolsPanel } from '../BuildToolsCard';
import { useEffect, useId, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  AlertTriangle,
  Cable,
  Download,
  FolderCode,
  Keyboard,
  LayoutPanelLeft,
  Monitor,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
  type LucideProps,
  Server as ServerIcon,
} from 'lucide-react';
import {
  BUILTIN_DESKTOP_PRESETS,
  CHAT_TOOLS,
  BUILTIN_MOBILE_PRESETS,
  DEFAULT_WORKBENCH_HOTKEYS,
  findHotkeyConflicts,
  formatHotkeyParts,
  keyboardEventToHotkey,
  resolveAllHotkeys,
  WORKBENCH_HOTKEY_META,
  type DeviceBridgeMode,
  type DevicePlatform,
  type FrameworkKind,
  type HotkeyGroup,
  type LayoutMode,
  type StandardViewportTab,
  type WorkbenchHotkeyId,
  type WorkbenchHotkeyMeta,
} from '@visual-workbench/core';
import {
  ULTRAWIDE_BREAKPOINT,
  useWorkbenchState,
  type UltrawideArrangement,
} from '../../state/WorkbenchContext';
import { cn, FRAMEWORK_LABELS } from '../../lib/format';
import { ServersSettingsBody } from '../servers/ServerPanels';
import { useAppUpdateState } from '../../hooks/useAppUpdateState';
import { Badge, Button, IconButton, Kbd, Segmented, Select, StatusDot, Switch, TextInput } from '../ui';

export type SettingsPageId = 'layout' | 'preview' | 'keybindings' | 'project' | 'servers' | 't3';

export interface SettingsNavGroup {
  group: string;
  items: {
    id: SettingsPageId;
    label: string;
    icon: ComponentType<LucideProps>;
    keywords: string[];
  }[];
}

export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    group: 'Allgemein',
    items: [
      {
        id: 'layout',
        label: 'Layout & Verhalten',
        icon: LayoutPanelLeft,
        keywords: ['language', 'sprache', 'english', 'deutsch', 'layout', 'monitor', '21:9', '16:9', 'zoom', 'autostart', 'chat folgen', 'spiegel', 'server', 'mirror', 'orientation', 'behavior'],
      },
      {
        id: 'preview',
        label: 'Vorschau & Geräte',
        icon: Monitor,
        keywords: ['desktop', 'handy', 'mobile', 'safe area', 'tastatur', 'dark mode', 'adb', 'usb', 'preset', 'format', 'route'],
      },
    ],
  },
  {
    group: 'Steuerung',
    items: [
      {
        id: 'keybindings',
        label: 'Tastenkürzel',
        icon: Keyboard,
        keywords: ['hotkey', 'shortcut', 'shortcuts', 'keyboard', 'tastenkürzel', 'markieren', 'taste', 'senden', 'fokus', 'palette'],
      },
    ],
  },
  {
    group: 'Projekt & Sync',
    items: [
      {
        id: 'project',
        label: 'Projekt & Dev-Server',
        icon: FolderCode,
        keywords: ['framework', 'command', 'url', 'dev-server', 'localhost', 'port'],
      },
      {
        id: 'servers',
        label: 'Server',
        icon: ServerIcon,
        keywords: ['server', 'ssh', 'vps', 'remote', 'umgebung', 'environment', 'host', 'schlüssel', 'key', 'laptop'],
      },
      {
        id: 't3',
        label: 'Chat & Updates',
        icon: Cable,
        keywords: ['t3', 'mcp', 'port', 'thread', 'verify', 'update', 'version', 'verbindung'],
      },
    ],
  },
];

export const SETTINGS_PAGE_LABELS: Record<SettingsPageId, string> = {
  layout: 'Layout & Verhalten',
  preview: 'Vorschau & Geräte',
  keybindings: 'Tastenkürzel',
  project: 'Projekt & Dev-Server',
  servers: 'Server',
  t3: 'Chat & Updates',
};

const HOTKEY_GROUP_LABELS: Record<HotkeyGroup, { title: string; description: string }> = {
  markieren: {
    title: 'Markieren & Feedback',
    description: 'Steuerung des Markierungs-Overlays und schneller Versand an den offenen Chat.',
  },
  navigation: {
    title: 'Panels & Fokus',
    description: 'Direktsprung zwischen Chat, Desktop- und Handy-Vorschau.',
  },
  ansicht: {
    title: 'Ansicht & Vorschau',
    description: 'Untere Leiste, gleichzeitiger Reload und Dark-Mode-Emulation.',
  },
  allgemein: {
    title: 'Allgemein',
    description: 'Befehlspalette, Einstellungen und Hilfe.',
  },
};

const HOTKEY_GROUP_ORDER: HotkeyGroup[] = ['markieren', 'ansicht', 'navigation', 'allgemein'];

/* ------------------------------------------------------------------------ */
/* Shared T3-Code-style settings primitives                                 */
/* ------------------------------------------------------------------------ */

export function SettingsSection({
  title,
  description,
  headerAction,
  children,
}: {
  title: string;
  description?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section data-settings-section className="space-y-2.5">
      <div className="flex min-h-7 flex-wrap items-start justify-between gap-x-4 gap-y-1 px-1">
        <h2 data-settings-title className="flex min-h-7 items-center gap-2 text-[15px] font-semibold text-fg">{title}</h2>
        {headerAction && <div className="flex min-h-7 items-center justify-end gap-2">{headerAction}</div>}
        {description && <p className="w-full text-xs text-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export function SettingsGroup({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'relative rounded-[14px] border border-white/[0.08] bg-white/[0.02] text-fg',
        '[&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-white/[0.06]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function SettingsRow({
  title,
  description,
  control,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
}) {
  const labelId = useId();
  return (
    <div data-settings-row className={cn('@container px-4', children ? 'pt-3.5 pb-3.5' : 'py-3.5')}>
      <div className="flex flex-col gap-3 @min-[30rem]:grid @min-[30rem]:grid-cols-[minmax(0,1fr)_auto] @min-[30rem]:items-center @min-[30rem]:gap-6">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 id={labelId} className="flex min-h-5 min-w-0 items-center gap-2 text-sm font-medium text-fg">{title}</h3>
          {description && <p className="max-w-2xl text-xs leading-normal text-pretty text-muted">{description}</p>}
        </div>
        {control && (
          <div
            role="group"
            aria-labelledby={labelId}
            data-settings-control
            className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[30rem]:w-auto @min-[30rem]:justify-end"
          >
            {control}
          </div>
        )}
      </div>
      {children && <div className="mt-3">{children}</div>}
    </div>
  );
}

/** Empty is fine (auto); otherwise it must be an http(s) URL. */
function urlProblem(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? null : 'Nur http:// oder https:// Adressen.';
  } catch {
    return 'Keine gültige Adresse (Beispiel: http://localhost:5173/).';
  }
}

function FieldError({ message }: { message: string | null }) {
  if (!message) return null;
  return <p className="mt-1 text-[11.5px] text-danger">{message}</p>;
}

export function SettingsFooter({ children }: { children: ReactNode }) {
  return <div className="flex items-center justify-end gap-2 px-4 py-2.5">{children}</div>;
}

export function HotkeyCaps({ combo, emptyLabel = 'Nicht belegt' }: { combo: string; emptyLabel?: string }) {
  if (!combo) {
    return <span className="text-xs text-muted/70 italic">{emptyLabel}</span>;
  }
  const parts = formatHotkeyParts(combo);
  return (
    <span className="inline-flex items-center gap-1">
      {parts.map((part, idx) => (
        <Kbd key={`${part}-${idx}`}>{part}</Kbd>
      ))}
    </span>
  );
}

/* ------------------------------------------------------------------------ */
/* 1. Layout & Verhalten                                                    */
/* ------------------------------------------------------------------------ */

function CustomChatCommandRow({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <SettingsRow
      title="Eigener Chat-Befehl"
      description="Wird im Projektordner gestartet, z. B. qwen oder goose session."
      control={
        <TextInput
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => draft.trim() !== value && onSave(draft.trim())}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="w-56 font-mono"
        />
      }
    />
  );
}

export function LayoutAndBehaviorSection() {
  const {
    state,
    updateConfig,
    windowWidth,
    resolvedLayout,
    screenFormat,
    ultrawideArrangement,
    setUltrawideArrangement,
    splitZoomFactor,
    setSplitZoomFactor,
  } = useWorkbenchState();
  const c = state.config;

  return (
    <>
      <SettingsSection title="Layout & Monitor">
        <SettingsGroup>
          <SettingsRow
            title="Sprache"
            description="Sprache der Workbench-Oberfläche."
            control={
              <Segmented<'en' | 'de'>
                value={c.language === 'de' ? 'de' : 'en'}
                onChange={(v) => void updateConfig({ language: v })}
                options={[
                  { value: 'en', label: 'English' },
                  { value: 'de', label: 'Deutsch' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Chat-Werkzeug"
            description="Was links in der Chat-Spalte läuft. Kommandozeilen-Agenten laufen im Projektordner, bei Server-Projekten auf dem Server."
            control={
              <Select
                value={c.chatTool ?? ''}
                onChange={(e) => void updateConfig({ chatTool: e.target.value || undefined })}
                className="min-w-40"
              >
                {!c.chatTool && <option value="">Beim Start fragen</option>}
                {CHAT_TOOLS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            }
          />
          {c.chatTool === 'custom' && <CustomChatCommandRow value={c.chatCustomCommand ?? ''} onSave={(v) => void updateConfig({ chatCustomCommand: v })} />}
          <SettingsRow
            title="Layout-Modus"
            description="Auto wählt 21:9 (4 Panels) auf Breitbild-Monitoren, sonst Tabs + Drawer (16:9 und 16:10-Laptops)."
            control={
              <Segmented<LayoutMode>
                value={c.layoutMode}
                onChange={(v) => void updateConfig({ layoutMode: v })}
                options={[
                  { value: 'auto', label: 'Auto' },
                  { value: 'ultrawide_21_9', label: '21:9' },
                  { value: 'standard_16_9', label: '16:9' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Aktives Layout"
            description={
              <>
                Fenster <span className="font-mono">{windowWidth}px</span> · Bildschirm{' '}
                <span className="font-mono">{screenFormat}</span> · 4 Panels ab{' '}
                <span className="font-mono">{ULTRAWIDE_BREAKPOINT}px</span> und Breitformat
              </>
            }
            control={<Badge mono>{resolvedLayout === 'ultrawide_21_9' ? '21:9' : screenFormat}</Badge>}
          />
          <SettingsRow
            title="21:9 Untere Leiste"
            description="Wo die untere Leiste (Logs, Queue, Einstellungen) im Ultrawide-Layout angezeigt wird."
            control={
              <Segmented<UltrawideArrangement>
                value={ultrawideArrangement}
                onChange={setUltrawideArrangement}
                options={[
                  { value: 'no_bottom', label: 'Ohne' },
                  { value: 'mobile_full', label: 'Nur unter Desktop' },
                  { value: 'bottom_wide', label: 'Ganze Breite' },
                ]}
              />
            }
          />
          <SettingsRow
            title="16:9 Standard-Ansicht"
            description="Ansicht, mit der das 16:9-Layout startet."
            control={
              <Select
                value={c.standardViewportTab}
                onChange={(e) => void updateConfig({ standardViewportTab: e.target.value as StandardViewportTab })}
                className="min-w-40"
              >
                <option value="desktop">Desktop</option>
                <option value="mobile">Handy</option>
                <option value="split_zoom">Nebeneinander (Zoom)</option>
              </Select>
            }
          />
          <SettingsRow
            title="Auto-Zoom im Nebeneinander-Modus"
            description="Skalierung von Desktop und Handy, wenn beide nebeneinander stehen."
            control={
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={0.35}
                  max={1}
                  step={0.05}
                  value={splitZoomFactor}
                  onChange={(e) => setSplitZoomFactor(Number(e.target.value))}
                  className="w-36 accent-[var(--color-accent)]"
                />
                <span className="w-10 text-right font-mono text-xs text-muted tabular-nums">{splitZoomFactor.toFixed(2)}×</span>
              </div>
            }
          />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="Workflow & Sync">
        <SettingsGroup>
          <SettingsRow
            title="Dev-Server beim Öffnen starten"
            description="Startet den passenden Dev-Server automatisch, sobald ein Projekt geöffnet wird."
            control={
              <Switch
                checked={c.autoStartDevServer ?? true}
                onChange={(v) => void updateConfig({ autoStartDevServer: v })}
              />
            }
          />
          <SettingsRow
            title="Projekt folgt dem Chat"
            description="Wechselst du links den Chat, öffnet die Workbench dessen Projekt (auch Server-Projekte). Läuft gerade ein Dev-Server oder ist das Projekt angepinnt, erscheint oben ein Hinweis."
            control={
              <Segmented<'follow' | 'pinned'>
                value={c.projectFollowMode ?? 'follow'}
                onChange={(v) => void updateConfig({ projectFollowMode: v })}
                options={[
                  { value: 'follow', label: 'Folgen' },
                  { value: 'pinned', label: 'Angepinnt' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Server-Projekte ausführen auf"
            description="Dieses Gerät: Dev-Server läuft lokal. Server: Dev-Server läuft auf dem VPS per SSH-Tunnel."
            control={
              <Segmented<'device' | 'server'>
                value={c.remoteDevServerOn ?? 'device'}
                onChange={(v) => void updateConfig({ remoteDevServerOn: v })}
                options={[
                  { value: 'device', label: 'Dieses Gerät' },
                  { value: 'server', label: 'Server' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Ungenutzte Spiegel löschen"
            description="Lokale Kopien von Server-Projekten, die so lange nicht geöffnet wurden, werden automatisch entfernt."
            control={
              <Select
                value={String(c.mirrorCleanupDays ?? 14)}
                onChange={(e) => void updateConfig({ mirrorCleanupDays: Number(e.target.value) })}
                className="min-w-40"
              >
                <option value="1">nach 1 Tag</option>
                <option value="7">nach 7 Tagen</option>
                <option value="14">nach 14 Tagen</option>
                <option value="30">nach 30 Tagen</option>
                <option value="0">nie</option>
              </Select>
            }
          />
        </SettingsGroup>
      </SettingsSection>
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* 2. Vorschau & Geräte                                                     */
/* ------------------------------------------------------------------------ */

const EMPTY_DEVICE = {
  name: '',
  width: 390,
  height: 844,
  dpr: 3,
  platform: 'android' as DevicePlatform,
  notch: true,
  island: false,
  safeAreaTop: 32,
  safeAreaBottom: 20,
};

/** HTTPS address the previews run under, so sign-in providers (Google, Firebase, Supabase, Auth0 …) accept the origin. */
function SignInOriginRow() {
  const { api, notify } = useWorkbenchState();
  const [saved, setSaved] = useState<{ origin: string; activeOrigin: string } | null>(null);
  const [draft, setDraft] = useState('');
  useEffect(() => {
    void api.getPreviewOrigin?.().then((v) => {
      setSaved(v);
      setDraft(v.origin);
    });
  }, [api]);
  if (!api.getPreviewOrigin) return null;
  const pending = saved !== null && saved.origin !== saved.activeOrigin;
  const save = async () => {
    try {
      const v = await api.setPreviewOrigin!(draft);
      setSaved(v);
      setDraft(v.origin);
      notify('ok', v.origin ? `Login-Adresse ${v.origin} gespeichert` : 'Login-Adresse entfernt');
    } catch (err) {
      notify('error', err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err));
    }
  };
  return (
    <SettingsRow
      title="HTTPS-Adresse für Logins"
      description={
        <>
          Für Google-Login, Firebase, Supabase, Auth0 & Co.: Die Vorschau läuft unter dieser Adresse statt
          localhost. Dieselbe Adresse beim Anbieter als erlaubten Ursprung eintragen (Google Cloud Console →
          „Autorisierte JavaScript-Quellen“). Sie zeigt nur auf deinen eigenen PC.
          {saved?.activeOrigin ? ` Aktiv: ${saved.activeOrigin}.` : ' Aktuell aus.'}
        </>
      }
      control={
        <>
          <TextInput
            className="w-64"
            placeholder="https://preview.example.com"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save();
            }}
          />
          {saved !== null && draft.trim() !== saved.origin ? (
            <Button size="sm" variant="primary" onClick={() => void save()}>
              Speichern
            </Button>
          ) : pending && api.relaunchApp ? (
            <Button size="sm" variant="primary" icon={<RefreshCw size={13} />} onClick={() => void api.relaunchApp?.()}>
              Neu starten
            </Button>
          ) : null}
        </>
      }
    />
  );
}

export function PreviewAndDevicesSection() {
  const tools = useBuildTools();
  const {
    api,
    state,
    run,
    notify,
    allMobileProfiles,
    customDevices,
    addCustomDevice,
    removeCustomDevice,
    updateConfig,
  } = useWorkbenchState();
  const c = state.config;
  const [d, setD] = useState(EMPTY_DEVICE);
  const [scanning, setScanning] = useState(false);
  const valid =
    d.name.trim().length > 0 &&
    d.width >= 200 &&
    d.height >= 200 &&
    d.width <= 2000 &&
    d.height <= 3000 &&
    d.dpr > 0 &&
    d.dpr <= 6 &&
    d.safeAreaTop >= 0 &&
    d.safeAreaBottom >= 0 &&
    d.safeAreaTop + d.safeAreaBottom < d.height / 2;

  const create = () => {
    if (!valid) return;
    const isIos = d.platform === 'ios';
    addCustomDevice({
      name: d.name.trim(),
      platform: d.platform,
      width: Math.round(d.width),
      height: Math.round(d.height),
      dpr: d.dpr,
      userAgent: isIos
        ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1'
        : 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
      hasNotch: d.notch && !d.island,
      hasDynamicIsland: d.island,
      safeAreaTop: d.safeAreaTop,
      safeAreaBottom: d.safeAreaBottom,
    });
    notify('ok', `Preset „${d.name.trim()}“ angelegt`);
    setD(EMPTY_DEVICE);
  };

  const scan = async () => {
    setScanning(true);
    await run('ADB-Geräte suchen', () => api.refreshAdb());
    setScanning(false);
  };

  const num = (v: string) => Number(v) || 0;

  return (
    <>
      <SettingsSection title="Desktop- & Handy-Vorschau">
        <SettingsGroup>
          <SettingsRow
            title="Desktop-Format"
            description="Standard-Viewport-Auflösung der Desktop-Vorschau."
            control={
              <Select
                value={c.activeDesktopPresetId}
                onChange={(e) => void updateConfig({ activeDesktopPresetId: e.target.value })}
                className="min-w-48"
              >
                {BUILTIN_DESKTOP_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {BUILTIN_DESKTOP_PRESETS.filter((o) => o.name === p.name).length > 1 ? `${p.name} ${p.width}×${p.height}` : p.name}
                  </option>
                ))}
              </Select>
            }
          />
          <SettingsRow
            title="Native Desktop-Apps"
            description="Auto dockt echte Electron-/Desktop-Fenster direkt in die Vorschau ein; Web zeigt die Web-URL."
            control={
              <Segmented<'auto' | 'web'>
                value={c.desktopPreviewMode ?? 'auto'}
                onChange={(v) => void updateConfig({ desktopPreviewMode: v })}
                options={[
                  { value: 'auto', label: 'Auto (App)' },
                  { value: 'web', label: 'Nur Web' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Handy-Modus"
            description="Integrierter Viewport-Simulator oder echtes Android-Gerät per USB/ADB."
            control={
              <Segmented<DeviceBridgeMode>
                value={c.mobileBridgeMode}
                onChange={(v) => void updateConfig({ mobileBridgeMode: v })}
                options={[
                  { value: 'simulator', label: 'Simulator' },
                  { value: 'adb', label: 'Echtes Gerät (ADB)' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Aktives Handy-Gerät"
            description="Emuliertes Smartphone- oder Tablet-Profil im Simulator."
            control={
              <Select
                value={c.activeMobileProfileId}
                onChange={(e) => void updateConfig({ activeMobileProfileId: e.target.value })}
                className="min-w-48"
              >
                {(allMobileProfiles.length ? allMobileProfiles : BUILTIN_MOBILE_PRESETS).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.width}×{p.height})
                  </option>
                ))}
              </Select>
            }
          />
          <SettingsRow
            title="Ausrichtung"
            control={
              <Segmented<'portrait' | 'landscape'>
                value={c.mobileOrientation}
                onChange={(v) => void updateConfig({ mobileOrientation: v })}
                options={[
                  { value: 'portrait', label: 'Hochformat' },
                  { value: 'landscape', label: 'Querformat' },
                ]}
              />
            }
          />
          <SettingsRow
            title="Routen-Sync (Desktop ↔ Handy)"
            description="Hält URL-Pfad und Navigation zwischen Desktop- und Handy-Vorschau synchron."
            control={<Switch checked={c.routeSync} onChange={(v) => void updateConfig({ routeSync: v })} />}
          />
          <SettingsRow
            title="Safe-Area-Overlay"
            description="Zeigt Notch-, Statusbar- und Gesture-Bar-Bereiche im Handy-Rahmen."
            control={<Switch checked={c.showSafeAreas} onChange={(v) => void updateConfig({ showSafeAreas: v })} />}
          />
          <SettingsRow
            title="Virtuelle Tastatur"
            description="Simuliert eingeblendete Bildschirmtastatur zur Prüfung des Layouts."
            control={
              <Switch
                checked={c.showVirtualKeyboard}
                onChange={(v) => void updateConfig({ showVirtualKeyboard: v })}
              />
            }
          />
          <SettingsRow
            title="Dark-Mode-Emulation"
            description="Aktiviert prefers-color-scheme: dark in der Handy-Vorschau."
            control={
              <Switch checked={c.darkModePreview} onChange={(v) => void updateConfig({ darkModePreview: v })} />
            }
          />
          <SignInOriginRow />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection
        title="USB / ADB"
        description={`${state.adbDevices.length} Gerät(e) gefunden`}
        headerAction={
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className={scanning ? 'animate-spin' : undefined} />}
            onClick={() => void scan()}
          >
            Suchen
          </Button>
        }
      >
        <SettingsGroup>
          {state.adbDevices.length === 0 && (
            <SettingsRow title="Keine Geräte" description="Gerät per USB verbinden und USB-Debugging erlauben." />
          )}
          {state.adbDevices.map((dev) => (
            <SettingsRow
              key={dev.serial}
              title={
                <span className="inline-flex items-center gap-2">
                  <StatusDot tone={dev.state === 'device' ? 'ok' : 'warn'} />
                  {dev.model || dev.serial}
                </span>
              }
              description={<span className="font-mono">{dev.serial}</span>}
              control={state.activeAdbSerial === dev.serial ? <Badge tone="ok">aktiv</Badge> : undefined}
            />
          ))}
        </SettingsGroup>
      </SettingsSection>

      {tools && (
        <SettingsSection title="Apps fürs Handy bauen">
          <SettingsGroup>
            <SettingsRow title="Bau-Werkzeuge" description="Java, Android SDK und was dein Projekt sonst zum Bauen braucht. Liegt in einem eigenen Ordner der Workbench und ändert nichts am System.">
              <BuildToolsPanel status={tools} />
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      <SettingsSection title="Eigene Geräte-Presets">
        <SettingsGroup>
          <SettingsRow
            title="Name"
            control={
              <TextInput
                className="w-56"
                placeholder="z. B. Galaxy A55"
                value={d.name}
                onChange={(e) => setD({ ...d, name: e.target.value })}
              />
            }
          />
          <SettingsRow
            title="Größe"
            description="Breite × Höhe in CSS-Pixeln."
            control={
              <div className="flex items-center gap-1.5">
                <TextInput
                  className="w-20"
                  type="number"
                  value={d.width}
                  onChange={(e) => setD({ ...d, width: num(e.target.value) })}
                />
                <span className="text-muted">×</span>
                <TextInput
                  className="w-20"
                  type="number"
                  value={d.height}
                  onChange={(e) => setD({ ...d, height: num(e.target.value) })}
                />
              </div>
            }
          />
          <SettingsRow
            title="Plattform"
            control={
              <Select
                value={d.platform}
                onChange={(e) => setD({ ...d, platform: e.target.value as DevicePlatform })}
                className="min-w-40"
              >
                <option value="android">Android</option>
                <option value="ios">iOS</option>
                <option value="tablet">Tablet</option>
                <option value="foldable">Foldable</option>
              </Select>
            }
          />
          <SettingsRow
            title="Pixeldichte (DPR)"
            control={
              <TextInput
                className="w-20"
                type="number"
                step={0.25}
                value={d.dpr}
                onChange={(e) => setD({ ...d, dpr: num(e.target.value) || 1 })}
              />
            }
          />
          <SettingsRow
            title="Safe Area"
            description="Oben / unten in CSS-Pixeln."
            control={
              <div className="flex items-center gap-1.5">
                <TextInput
                  className="w-20"
                  type="number"
                  value={d.safeAreaTop}
                  onChange={(e) => setD({ ...d, safeAreaTop: num(e.target.value) })}
                />
                <span className="text-muted">/</span>
                <TextInput
                  className="w-20"
                  type="number"
                  value={d.safeAreaBottom}
                  onChange={(e) => setD({ ...d, safeAreaBottom: num(e.target.value) })}
                />
              </div>
            }
          />
          <SettingsRow
            title="Notch / Punch-Hole"
            control={<Switch checked={d.notch} onChange={(v) => setD({ ...d, notch: v, island: v ? false : d.island })} />}
          />
          <SettingsRow
            title="Dynamic Island"
            control={<Switch checked={d.island} onChange={(v) => setD({ ...d, island: v, notch: v ? false : d.notch })} />}
          />
          <SettingsFooter>
            <Button size="sm" variant="primary" disabled={!valid} icon={<Plus />} onClick={create}>
              Preset anlegen
            </Button>
          </SettingsFooter>
        </SettingsGroup>

        {customDevices.length > 0 && (
          <SettingsGroup>
            {customDevices.map((p) => (
              <SettingsRow
                key={p.id}
                title={p.name}
                description={
                  <span className="font-mono">
                    {p.width}×{p.height} @{p.dpr}x
                  </span>
                }
                control={
                  <>
                    <Button
                      size="sm"
                      onClick={() => void updateConfig({ activeMobileProfileId: p.id, mobileBridgeMode: 'simulator' })}
                    >
                      Verwenden
                    </Button>
                    <IconButton size="sm" tone="danger" label="Preset löschen" onClick={() => removeCustomDevice(p.id)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </>
                }
              />
            ))}
          </SettingsGroup>
        )}
      </SettingsSection>
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* 3. Tastenkürzel (Interactive Keybinding Editor)                          */
/* ------------------------------------------------------------------------ */

export function KeybindingsSection({
  filterQuery = '',
  onCaptureChange,
}: {
  filterQuery?: string;
  onCaptureChange?: (recording: boolean) => void;
}) {
  const { state, updateConfig, notify } = useWorkbenchState();
  const [recordingId, setRecordingId] = useState<WorkbenchHotkeyId | null>(null);
  const resolved = useMemo(() => resolveAllHotkeys(state.config.hotkeys), [state.config.hotkeys]);
  const conflicts = useMemo(() => findHotkeyConflicts(resolved), [resolved]);

  const recordingRef = useRef(recordingId);
  recordingRef.current = recordingId;

  useEffect(() => {
    onCaptureChange?.(recordingId !== null);
    return () => onCaptureChange?.(false);
  }, [recordingId, onCaptureChange]);

  const saveHotkey = (id: WorkbenchHotkeyId, nextCombo: string) => {
    const nextMap = { ...(state.config.hotkeys ?? {}) };
    if (nextCombo === DEFAULT_WORKBENCH_HOTKEYS[id]) {
      delete nextMap[id];
    } else {
      nextMap[id] = nextCombo;
    }
    const entries = Object.keys(nextMap);
    void updateConfig({ hotkeys: entries.length === 0 ? {} : nextMap });
  };

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();

      // Plain Escape cancels recording (use "Standard" / quick Esc chip to bind Escape).
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingId(null);
        return;
      }

      const combo = keyboardEventToHotkey(e);
      if (!combo) return;

      const targetId = recordingRef.current;
      if (!targetId) return;
      saveHotkey(targetId, combo);
      setRecordingId(null);
      const label = WORKBENCH_HOTKEY_META.find((m) => m.id === targetId)?.label ?? targetId;
      notify('ok', `${label}: ${formatHotkeyParts(combo).join(' + ')}`);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingId, state.config.hotkeys]);

  const hasCustomHotkeys = Object.entries(state.config.hotkeys ?? {}).some(
    ([k, v]) => v !== undefined && v !== DEFAULT_WORKBENCH_HOTKEYS[k as WorkbenchHotkeyId],
  );

  const resetAll = () => {
    setRecordingId(null);
    void updateConfig({ hotkeys: {} });
    notify('info', 'Alle Tastenkürzel auf Standard zurückgesetzt');
  };

  const q = filterQuery.trim().toLowerCase();
  const visibleMeta = useMemo(
    () =>
      q
        ? WORKBENCH_HOTKEY_META.filter(
            (m) =>
              m.label.toLowerCase().includes(q) ||
              m.description.toLowerCase().includes(q) ||
              (resolved[m.id] ?? '').toLowerCase().includes(q),
          )
        : WORKBENCH_HOTKEY_META,
    [q, resolved],
  );

  const grouped = useMemo(() => {
    const map = new Map<HotkeyGroup, WorkbenchHotkeyMeta[]>();
    for (const group of HOTKEY_GROUP_ORDER) map.set(group, []);
    for (const item of visibleMeta) {
      map.get(item.group)?.push(item);
    }
    return map;
  }, [visibleMeta]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-white/[0.08] bg-white/[0.02] px-4 py-3">
        <div className="text-xs text-muted">
          Klicke auf ein Kürzel und drücke die gewünschte Tastenkombination (z. B.{' '}
          <Kbd>M</Kbd> oder <Kbd>Strg</Kbd>+<Kbd>M</Kbd>). <Kbd>Esc</Kbd> bricht die Aufnahme ab.
        </div>
        {hasCustomHotkeys && (
          <Button size="xs" variant="default" icon={<RotateCcw size={12} />} onClick={resetAll}>
            Alle zurücksetzen
          </Button>
        )}
      </div>

      {HOTKEY_GROUP_ORDER.map((group) => {
        const items = grouped.get(group) ?? [];
        if (items.length === 0) return null;
        const info = HOTKEY_GROUP_LABELS[group];
        return (
          <SettingsSection key={group} title={info.title} description={info.description}>
            <SettingsGroup>
              {items.map((item) => {
                const current = resolved[item.id];
                const isRecording = recordingId === item.id;
                const isModified = current !== item.defaultCombo;
                const collidingWith = (conflicts[current] ?? []).filter((id) => id !== item.id);
                const conflictLabels = collidingWith
                  .map((id) => WORKBENCH_HOTKEY_META.find((m) => m.id === id)?.label ?? id)
                  .join(', ');

                return (
                  <SettingsRow
                    key={item.id}
                    title={
                      <>
                        <span>{item.label}</span>
                        {collidingWith.length > 0 && (
                          <Badge tone="warn" title={`Doppelt belegt mit: ${conflictLabels}`}>
                            <AlertTriangle size={11} /> Konflikt
                          </Badge>
                        )}
                      </>
                    }
                    description={
                      collidingWith.length > 0 ? (
                        <span className="text-warn">
                          {item.description} Doppelt belegt mit: {conflictLabels}.
                        </span>
                      ) : (
                        item.description
                      )
                    }
                    control={
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setRecordingId(isRecording ? null : item.id)}
                          title={isRecording ? 'Aufnahme abbrechen (Esc)' : 'Klicken und neues Tastenkürzel drücken'}
                          className={cn(
                            'inline-flex h-8 min-w-[116px] items-center justify-center gap-1.5 rounded-[10px] border px-2.5 text-xs transition-all',
                            isRecording
                              ? 'border-accent bg-accent/15 text-accent-ink ring-2 ring-accent/30 animate-pulse'
                              : 'border-white/[0.08] bg-white/[0.04] hover:border-white/[0.16] hover:bg-white/[0.08]',
                          )}
                        >
                          {isRecording ? (
                            <span className="font-medium">Taste drücken …</span>
                          ) : (
                            <HotkeyCaps combo={current} emptyLabel="Deaktiviert" />
                          )}
                        </button>

                        {isModified && (
                          <IconButton
                            size="sm"
                            label={`Auf Standard zurücksetzen (${formatHotkeyParts(item.defaultCombo).join('+')})`}
                            onClick={() => {
                              setRecordingId(null);
                              saveHotkey(item.id, item.defaultCombo);
                            }}
                          >
                            <RotateCcw size={13} />
                          </IconButton>
                        )}

                        {current !== '' && (
                          <IconButton
                            size="sm"
                            label="Tastenkürzel deaktivieren"
                            onClick={() => {
                              setRecordingId(null);
                              saveHotkey(item.id, '');
                            }}
                          >
                            <X size={13} />
                          </IconButton>
                        )}
                      </div>
                    }
                  />
                );
              })}
            </SettingsGroup>
          </SettingsSection>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* 4. Projekt & Dev-Server                                                  */
/* ------------------------------------------------------------------------ */

const FRAMEWORKS = Object.keys(FRAMEWORK_LABELS) as FrameworkKind[];

export function ProjectConfigSection() {
  const { state, updateConfig } = useWorkbenchState();
  const c = state.config;
  const initial = {
    framework: c.framework,
    devCommand: c.devCommand ?? '',
    desktopUrl: c.desktopUrl ?? '',
    mobileUrl: c.mobileUrl ?? '',
  };
  const [form, setForm] = useState(initial);
  const key = JSON.stringify(initial);
  useEffect(() => setForm(JSON.parse(key) as typeof initial), [key]);
  const dirty = JSON.stringify(form) !== key;

  return (
    <SettingsSection title="Projekt & Dev-Server" description={c.projectPath || 'Kein Projekt geöffnet'}>
      <SettingsGroup>
        <SettingsRow
          title="Framework"
          description="Wird beim Öffnen automatisch erkannt."
          control={
            <Select
              value={form.framework}
              onChange={(e) => setForm({ ...form, framework: e.target.value as FrameworkKind })}
              className="min-w-40"
            >
              {FRAMEWORKS.map((f) => (
                <option key={f} value={f}>
                  {FRAMEWORK_LABELS[f]}
                </option>
              ))}
            </Select>
          }
        />
        <SettingsRow
          title="Dev-Command"
          control={
            <TextInput
              className="w-56 font-mono"
              placeholder="npm run dev"
              value={form.devCommand}
              onChange={(e) => setForm({ ...form, devCommand: e.target.value })}
            />
          }
        />
        <SettingsRow
          title="Desktop-URL"
          description="Leer lassen für automatische Erkennung."
          control={
            <div className="flex flex-col items-end">
              <TextInput
                className="w-56 font-mono"
                placeholder="http://localhost:5173/"
                aria-invalid={!!urlProblem(form.desktopUrl)}
                value={form.desktopUrl}
                onChange={(e) => setForm({ ...form, desktopUrl: e.target.value })}
              />
              <FieldError message={urlProblem(form.desktopUrl)} />
            </div>
          }
        />
        <SettingsRow
          title="Mobile-URL"
          description="Leer lassen, um die Desktop-URL zu verwenden."
          control={
            <TextInput
              className="w-56 font-mono"
              placeholder="http://localhost:8081/"
              aria-invalid={!!urlProblem(form.mobileUrl)}
              value={form.mobileUrl}
              onChange={(e) => setForm({ ...form, mobileUrl: e.target.value })}
            />
          }
          children={urlProblem(form.mobileUrl) ? <FieldError message={urlProblem(form.mobileUrl)} /> : undefined}
        />
        {dirty && (
          <SettingsFooter>
            <Button size="sm" variant="ghost" onClick={() => setForm(initial)}>
              Verwerfen
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!!urlProblem(form.desktopUrl) || !!urlProblem(form.mobileUrl)}
              onClick={() =>
                void updateConfig({
                  framework: form.framework,
                  devCommand: form.devCommand.trim() || undefined,
                  desktopUrl: form.desktopUrl.trim() || undefined,
                  mobileUrl: form.mobileUrl.trim() || undefined,
                })
              }
            >
              Speichern
            </Button>
          </SettingsFooter>
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}

/* ------------------------------------------------------------------------ */
/* 5. Chat & Updates                                                     */
/* ------------------------------------------------------------------------ */

export function ServersSection() {
  return (
    <SettingsSection
      title="Server"
      description="Projekte können auf diesem Computer oder auf einem eigenen Server (per SSH) liegen. Ein Server ist optional – ohne ihn arbeitest du mit lokalen Ordnern."
    >
      <ServersSettingsBody />
    </SettingsSection>
  );
}

export function T3AndSyncSection() {
  const { api, state, run, updateConfig, notify } = useWorkbenchState();
  const updateState = useAppUpdateState();
  const t3 = state.config.t3Code;
  const [form, setForm] = useState(t3);
  const mcpPortOk = Number.isInteger(form.mcpPort) && form.mcpPort >= 1 && form.mcpPort <= 65535;
  const [status, setStatus] = useState<{ connected: boolean; projectTitle: string; mcpPort: number } | null>(null);
  const dirty = JSON.stringify(form) !== JSON.stringify(t3);

  useEffect(() => setForm(t3), [t3]);

  const checkT3 = async () => {
    const res = await run('Chat-Verbindung prüfen', () => api.checkT3Connection());
    if (res) {
      setStatus(res);
      notify(res.connected ? 'ok' : 'info', res.connected ? `Verbunden mit „${res.projectTitle}“` : 'T3 Code nicht erreichbar');
    }
  };

  const checkUpdates = async () => {
    if (!api.checkForUpdates) return;
    const res = await api.checkForUpdates();
    if (res.status === 'uptodate') notify('ok', `Workbench ${res.current} ist aktuell.`);
    else if (res.status === 'ready') notify('ok', `Update ${res.latest} bereit zum Neustart.`);
    else if (res.status === 'error') notify('error', res.message);
  };

  return (
    <>
      <SettingsSection
        title="T3 Code"
        description={
          <>
            Threads erscheinen im Chat als{' '}
            <span className="font-mono text-fg/80">
              {form.threadPrefix || '[WB]'} {form.projectTitle || '…'}
            </span>
            {t3.projectId && (
              <>
                {' '}
                · ID <span className="font-mono">{t3.projectId}</span>
              </>
            )}
          </>
        }
        headerAction={
          <span className="inline-flex items-center gap-1.5 text-xs text-muted">
            <StatusDot tone={state.mcpConnected ? 'ok' : 'neutral'} /> MCP :{t3.mcpPort}
          </span>
        }
      >
        <SettingsGroup>
          <SettingsRow
            title="Thread-Präfix"
            description="Kennzeichnet Workbench-Threads in der Chat-Seitenleiste."
            control={
              <TextInput
                className="w-28 font-mono"
                value={form.threadPrefix}
                onChange={(e) => setForm({ ...form, threadPrefix: e.target.value })}
              />
            }
          />
          <SettingsRow
            title="Projekt in T3 Code"
            control={
              <TextInput
                className="w-56"
                value={form.projectTitle}
                onChange={(e) => setForm({ ...form, projectTitle: e.target.value })}
              />
            }
          />
          <SettingsRow
            title="Chat-Server-URL"
            control={
              <TextInput
                className="w-56 font-mono"
                value={form.serverUrl}
                onChange={(e) => setForm({ ...form, serverUrl: e.target.value })}
              />
            }
          />
          <SettingsRow
            title="MCP-Port"
            description="Port des Workbench-MCP-Servers, über den der Agent die Vorschau steuert."
            control={
              <TextInput
                className="w-24 font-mono"
                type="number"
                min={1}
                max={65535}
                aria-invalid={!mcpPortOk}
                value={form.mcpPort}
                onChange={(e) => setForm({ ...form, mcpPort: Number(e.target.value) || 0 })}
              />
            }
            children={mcpPortOk ? undefined : <FieldError message="Der Port muss zwischen 1 und 65535 liegen." />}
          />
          <SettingsRow
            title="Auto-Verify nach Änderung"
            description="Die KI prüft Desktop und Handy nach jeder Code-Änderung per Screenshot."
            control={<Switch checked={form.autoVerifyAfterEdit} onChange={(v) => setForm({ ...form, autoVerifyAfterEdit: v })} />}
          />
          <SettingsRow
            title="Verbindung"
            description={
              status ? (
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot tone={status.connected ? 'ok' : 'danger'} />
                  {status.connected ? `Verbunden · ${status.projectTitle} · MCP ${status.mcpPort}` : 'Nicht verbunden'}
                </span>
              ) : (
                'Prüft, ob T3 Code erreichbar ist.'
              )
            }
            control={
              <Button size="sm" icon={<RefreshCw />} onClick={() => void checkT3()}>
                Verbindung prüfen
              </Button>
            }
          />
          {dirty && (
            <SettingsFooter>
              <Button size="sm" variant="ghost" onClick={() => setForm(t3)}>
                Verwerfen
              </Button>
              <Button size="sm" variant="primary" disabled={!mcpPortOk} onClick={() => void updateConfig({ t3Code: form })}>
                Speichern
              </Button>
            </SettingsFooter>
          )}
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="App & Updates">
        <SettingsGroup>
          <SettingsRow
            title="Workbench-Version"
            description={updateState?.message ?? 'Prüft im Hintergrund auf neue Releases.'}
            control={
              <div className="flex items-center gap-2">
                {updateState && <Badge mono>v{updateState.current}</Badge>}
                {updateState?.status === 'ready' && api.restartToUpdate ? (
                  <Button size="sm" variant="primary" icon={<Download size={13} />} onClick={() => void api.restartToUpdate?.()}>
                    Update {updateState.latest} installieren
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={!api.checkForUpdates || updateState?.status === 'checking' || updateState?.status === 'downloading' || updateState?.status === 'installing'}
                    icon={<RefreshCw className={updateState?.status === 'checking' ? 'animate-spin' : undefined} size={13} />}
                    onClick={() => void checkUpdates()}
                  >
                    {updateState?.status === 'checking' ? 'Suche …' : 'Nach Updates suchen'}
                  </Button>
                )}
              </div>
            }
          />
        </SettingsGroup>
      </SettingsSection>
    </>
  );
}
