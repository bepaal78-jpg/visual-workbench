import { useEffect, useState, type ReactNode } from 'react';
import { ArrowRightLeft, ChevronDown, CircleHelp, Crosshair, MessageSquare, Monitor, MonitorSmartphone, PanelBottom, PenTool, Pin, PinOff, Play, RotateCw, Settings, Smartphone, Square } from 'lucide-react';
import { formatHotkeyParts, resolveAllHotkeys } from '@visual-workbench/core';
import { useWorkbenchState } from '../state/WorkbenchContext';
import {
  basename,
  cn,
  DEV_STATUS_LABELS,
  DEV_STATUS_TONE,
  FRAMEWORK_LABELS,
  hostOf,
  normPath,
} from '../lib/format';
import { ProjectSwitcherPopover } from './ProjectSwitcherPopover';
import { setWorkbenchPage, useWorkbenchPage, type WorkbenchPage } from '../state/workbenchPage';
import { DetachMenu } from './DetachButton';
import { UpdateBadge } from './UpdateBadge';
import { PANEL_LABELS, usePanelVisibility, type PanelKey } from '../state/panelVisibility';
import { Badge, Button, IconButton, NoProjectIcon, ProjectMonogram, Select, StatusDot, rovingIndex } from './ui';

export function HeaderBar({
  onShowShortcuts,
  onShowGuide,
  onOpenSettings,
}: {
  onShowShortcuts: () => void;
  onShowGuide?: () => void;
  onOpenSettings?: () => void;
}) {
  const {
    api,
    state,
    run,
    isBridge,
    updateConfig,
    resolvedLayout,
    ultrawideArrangement,
    setUltrawideArrangement,
    selectTarget,
    applyProjectFollow,
    interactionMode,
    setInteractionMode,
  } = useWorkbenchState();
  const marking = interactionMode === 'annotate';
  const remote = state.remoteProject ?? null;
  const followHint = state.projectFollowHint ?? null;
  const pinned = state.config.projectFollowMode === 'pinned';
  const [projectsOpen, setProjectsOpen] = useState(false);
  // The chat column (e.g. "Open another project") opens the same switcher.
  useEffect(() => {
    const open = () => setProjectsOpen(true);
    window.addEventListener('wb:open-projects', open);
    return () => window.removeEventListener('wb:open-projects', open);
  }, []);
  const { config, devServer } = state;
  // "Project follows the open chat" only applies to the T3 chat; other tools never switch projects.
  const followsChat = !config.chatTool || config.chatTool === 't3';
  const hotkeys = resolveAllHotkeys(config.hotkeys);
  const markHotkeyLabel = formatHotkeyParts(hotkeys.toggleAnnotate).join('+');
  const cancelHotkeyLabel = formatHotkeyParts(hotkeys.cancelAnnotate).join('+');
  const settingsHotkeyLabel = formatHotkeyParts(hotkeys.openSettings).join('+');
  const shortcutsHotkeyLabel = formatHotkeyParts(hotkeys.showShortcuts).join('+');
  const targets = state.detectedTargets ?? [];
  const activeEntry = config.projectPath
    ? (state.knownProjects ?? []).find((p) => normPath(p.path) === normPath(config.projectPath))
    : undefined;
  const projectLabel =
    activeEntry?.title ||
    (remote?.remotePath ? basename(remote.remotePath) : config.projectPath ? basename(config.projectPath) : '');
  const status = devServer.status;
  const busy = status === 'starting' || status === 'reloading';
  const running = status === 'running' || status === 'reloading';
  const host = hostOf(devServer.desktopUrl);

  return (
    <header className="wb-titlebar relative flex h-12 shrink-0 items-center gap-2 bg-page px-3 select-none">
      {/* 1. Brand & project context */}
      <div className="flex shrink-0 items-center gap-1.5">
        <img
          src="./icon.svg"
          alt="Visual Workbench"
          className="h-7 w-7 rounded-[8px] ring-1 ring-white/15"
        />
      </div>

      <span className="h-5 w-px shrink-0 bg-line" />

      <div className="flex min-w-0 shrink-0 items-center gap-1">
        {/* T3 project switcher */}
        <Button
          variant="subtle"
          size="md"
          data-projects-trigger
          icon={projectLabel ? <ProjectMonogram title={projectLabel} /> : <NoProjectIcon size={15} className="text-muted" />}
          trailing={<ChevronDown size={14} className="text-muted" />}
          onClick={() => setProjectsOpen((o) => !o)}
          title={remote ? `${projectLabel} · ${remote.label} (${remote.remotePath})` : config.projectPath || 'Projekt wählen oder erstellen'}
          aria-expanded={projectsOpen}
          className={cn('max-w-[230px] px-2 text-fg', projectsOpen && 'bg-white/[0.12] text-fg')}
        >
          <span className="truncate text-[12.5px] font-medium" data-no-i18n={projectLabel ? true : undefined}>
            {projectLabel || 'Projekt wählen'}
          </span>
        </Button>
        <ProjectSwitcherPopover open={projectsOpen} onClose={() => setProjectsOpen(false)} />

        {/* project follows the open T3 chat – or stays pinned */}
        {followsChat && (
          <IconButton
            size="md"
            active={pinned}
            label={
              pinned
                ? 'Projekt angepinnt – Chats wechseln das Projekt nicht. Klicken: Projekt folgt wieder dem Chat.'
                : 'Projekt folgt dem offenen Chat (außer ein Dev-Server läuft). Klicken: Projekt anpinnen.'
            }
            onClick={() => void updateConfig({ projectFollowMode: pinned ? 'follow' : 'pinned' })}
          >
            {pinned ? <Pin size={13} /> : <PinOff size={13} />}
          </IconButton>
        )}

        {/* Multi-app / target switcher when several apps/scripts are detected */}
        {targets.length > 1 && (
          <Select
            value={state.activeTargetId ?? targets[0]!.id}
            onChange={(e) => void selectTarget(e.target.value)}
            className="h-8 max-w-[190px] text-[12px]"
            title="Mehrere Apps/Ziele im Projekt erkannt – hier wechseln"
          >
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {FRAMEWORK_LABELS[t.framework]}
              </option>
            ))}
          </Select>
        )}
      </div>

      {/* dev server pill */}
      <div
        className={cn(
          'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[10px] p-0.5 pl-2.5',
          status === 'error' ? 'bg-danger/12' : 'bg-white/[0.04]',
        )}
        title={[devServer.errorMessage, config.projectPath ? `Framework: ${FRAMEWORK_LABELS[config.framework]}` : null, host ? `Adresse: ${host}` : null].filter(Boolean).join('\n') || undefined}
      >
        <StatusDot tone={DEV_STATUS_TONE[status]} pulse={busy || status === 'running'} />
        <span className="text-[12px] font-medium whitespace-nowrap text-muted">{DEV_STATUS_LABELS[status]}</span>
        <span className="ml-0.5 flex items-center gap-0.5">
          {running || busy ? (
            <IconButton
              size="sm"
              tone="danger"
              label="Dev-Server stoppen"
              onClick={() => void run('Dev-Server stoppen', () => api.stopDev())}
            >
              <Square size={10} />
            </IconButton>
          ) : (
            <IconButton
              size="sm"
              label="Dev-Server starten"
              disabled={!config.projectPath}
              onClick={() => void run('Dev-Server starten', () => api.startDev())}
            >
              <Play size={11} />
            </IconButton>
          )}
          <IconButton
            size="sm"
            label="Dev-Server neu laden"
            disabled={!config.projectPath || busy}
            onClick={() => void run('Dev-Server neu starten', () => api.restartDev())}
          >
            <RotateCw size={11} className={busy ? 'animate-spin' : undefined} />
          </IconButton>
        </span>
      </div>

      {followHint && (
        <button
          type="button"
          onClick={() => void applyProjectFollow()}
          title={
            running || busy
              ? 'Der offene Chat gehört zu einem anderen Projekt. Klicken: Dev-Server stoppen und zum Projekt des Chats wechseln.'
              : 'Der offene Chat gehört zu einem anderen Projekt. Klicken: dorthin wechseln.'
          }
          className="inline-flex h-8 max-w-[240px] shrink-0 items-center gap-1.5 rounded-[10px] bg-white/[0.10] px-2.5 text-[12px] font-medium text-fg transition-colors active:scale-[0.97] hover:bg-white/[0.15]"
        >
          <ArrowRightLeft size={12} />
          <span className="truncate">
            Chat: <span className="font-medium" data-no-i18n>{followHint.title}</span> – wechseln
          </span>
        </button>
      )}

      <span className="h-5 w-px shrink-0 bg-line" />

      {/* 2. Primary view switch */}
      <PageTabs />

      {/* 3. Right: mode, layout & app actions */}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <UpdateBadge />
        {!isBridge && (
          <Badge tone="warn" title="window.workbench fehlt – UI läuft mit simuliertem Backend">
            Browser-Vorschau · Mock
          </Badge>
        )}

        <Button
          size="md"
          variant={marking ? 'primary' : 'default'}
          aria-pressed={marking}
          aria-label={marking ? 'Markieren aktiv' : 'Markieren'}
          data-mark-toggle
          icon={<Crosshair size={13} />}
          onClick={() => setInteractionMode(marking ? 'interact' : 'annotate')}
          title={
            marking
              ? `Markieren beenden (${[markHotkeyLabel, cancelHotkeyLabel].filter(Boolean).join(' oder ') || 'Klick'}) – Klicks gehen wieder an die App`
              : `Bereiche in Desktop oder Handy markieren${markHotkeyLabel ? ` (${markHotkeyLabel})` : ''}`
          }
        >
          <span className="max-lg:hidden">{marking ? 'Markieren aktiv' : 'Markieren'}</span>
        </Button>

        <span className="h-5 w-px shrink-0 bg-line" />

        <div className="flex items-center gap-1">
          <PanelEyeToggles />
          {resolvedLayout === 'ultrawide_21_9' && (
            <IconButton
              size="md"
              active={ultrawideArrangement === 'bottom_wide'}
              label={ultrawideArrangement === 'bottom_wide' ? 'Untere Leiste: ganze Breite (klicken: nur unter Desktop)' : 'Untere Leiste: nur unter Desktop (klicken: ganze Breite)'}
              onClick={() => setUltrawideArrangement(ultrawideArrangement === 'bottom_wide' ? 'mobile_full' : 'bottom_wide')}
            >
              <PanelBottom size={14} />
            </IconButton>
          )}
          <DetachMenu />
        </div>

        <span className="h-5 w-px shrink-0 bg-line" />

        <div className="flex items-center gap-1">
          <IconButton
            size="md"
            label={onShowGuide ? 'Anleitung' : shortcutsHotkeyLabel ? `Tastenkürzel (${shortcutsHotkeyLabel})` : 'Tastenkürzel'}
            onClick={onShowGuide ?? onShowShortcuts}
          >
            <CircleHelp size={15} />
          </IconButton>
          <IconButton
            size="md"
            label={settingsHotkeyLabel ? `Einstellungen (${settingsHotkeyLabel})` : 'Einstellungen'}
            onClick={() => (onOpenSettings ? onOpenSettings() : onShowShortcuts())}
          >
            <Settings size={15} />
          </IconButton>
        </div>
      </div>
    </header>
  );
}

const EYE_PANELS: { key: PanelKey; icon: React.ReactNode }[] = [
  { key: 'chat', icon: <MessageSquare size={13} /> },
  { key: 'desktop', icon: <Monitor size={13} /> },
  { key: 'mobile', icon: <Smartphone size={13} /> },
  { key: 'bottom', icon: <PanelBottom size={13} /> },
];

/** Eye toggles: show/hide every workspace panel (state published by the mounted layout). */
function PanelEyeToggles() {
  const { hidden, toggle } = usePanelVisibility();
  if (!toggle) return null;
  const hiddenCount = EYE_PANELS.filter((p) => hidden[p.key]).length;
  return (
    <div
      role="group"
      aria-label="Fenster ein-/ausblenden"
      title={hiddenCount ? `${hiddenCount} Fenster ausgeblendet` : 'Alle Fenster sichtbar'}
      className="inline-flex h-8 items-center gap-0.5 rounded-[10px] bg-white/[0.04] p-0.5"
    >
      {EYE_PANELS.map((p) => {
        const isHidden = hidden[p.key];
        return (
          <button
            key={p.key}
            type="button"
            aria-pressed={!isHidden}
            data-eye-toggle={p.key}
            aria-label={PANEL_LABELS[p.key]}
            title={`${PANEL_LABELS[p.key]} ${isHidden ? 'einblenden' : 'ausblenden'}`}
            onClick={() => toggle(p.key)}
            className={cn(
              'relative inline-flex h-7 w-7 items-center justify-center rounded-[8px] transition-colors active:scale-[0.97]',
              isHidden ? 'text-faint hover:bg-white/[0.06] hover:text-muted' : 'bg-white/[0.12] text-fg hover:bg-white/[0.16]',
            )}
          >
            {p.icon}
            {isHidden && (
              <span className="pointer-events-none absolute inset-x-1 top-1/2 h-px -rotate-45 bg-current" aria-hidden />
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Top-level pages: live previews ↔ the project's whiteboard (the dot = the AI drew something new). */
function PageTabs() {
  const { page, unseenAi } = useWorkbenchPage();
  const tab = (id: WorkbenchPage, label: string, icon: ReactNode, title: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={page === id}
      aria-label={label}
      tabIndex={page === id ? 0 : -1}
      title={title}
      onClick={() => setWorkbenchPage(id)}
      className={cn(
        'relative inline-flex h-7 items-center gap-1.5 rounded-[8px] px-2.5 text-[12px] font-medium transition-colors active:scale-[0.97]',
        page === id ? 'bg-white/[0.12] text-fg' : 'text-muted hover:bg-white/[0.05] hover:text-fg',
      )}
    >
      {icon}
      <span className="max-lg:hidden">{label}</span>
      {id === 'whiteboard' && unseenAi && page !== 'whiteboard' && (
        <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-ai" aria-label="Neu von der KI" />
      )}
    </button>
  );
  return (
    <div
      role="tablist"
      aria-label="Seite"
      onKeyDown={(e) => {
        const next = rovingIndex(e.key, page === 'workspace' ? 0 : 1, 2);
        if (next === null) return;
        e.preventDefault();
        setWorkbenchPage(next === 0 ? 'workspace' : 'whiteboard');
        e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
      }}
      className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-[10px] bg-white/[0.04] p-0.5"
    >
      {tab('workspace', 'Vorschau', <MonitorSmartphone size={13} />, 'Vorschau: Desktop, Handy und Markierungen')}
      {tab('whiteboard', 'Whiteboard', <PenTool size={13} />, 'Whiteboard dieses Projekts – Notizen, Übersichten und Flussdiagramme (auch von der KI)')}
    </div>
  );
}
