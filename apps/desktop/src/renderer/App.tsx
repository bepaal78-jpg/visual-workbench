import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, Info, Loader2, X } from 'lucide-react';
import { hasHotkeyModifier, matchesHotkey, resolveAllHotkeys } from '@visual-workbench/core';
import { WorkbenchProvider, useWorkbench } from './state/WorkbenchContext';
import { HeaderBar } from './components/HeaderBar';
import { WorkspaceShell } from './components/WorkspaceShell';
import { SettingsModal, type SettingsPageId } from './components/SettingsModal';
import { CommandPalette } from './components/CommandPalette';
import { GuideDialog, guideWasSeen } from './components/GuideDialog';
import { ServerOpenDialog } from './components/servers/ServerPanels';
import { ChatPanel } from './components/ChatPanel';
import { DesktopPreviewPanel } from './components/DesktopPreviewPanel';
import { MobilePreviewPanel } from './components/MobilePreviewPanel';
import { Button } from './components/ui';
import { BuildToolsCard } from './components/BuildToolsCard';
import { UpdateOverlay } from './components/UpdateOverlay';
import { DetachButton } from './components/DetachButton';
import { DETACHED_PANEL, PANEL_WINDOW_LABELS } from './state/windowPanels';
import { showPanel, usePanelVisibility } from './state/panelVisibility';
import { setWorkbenchPage } from './state/workbenchPage';
import { cn, isTypingTarget } from './lib/format';

export function App() {
  return (
    <WorkbenchProvider>
      <AppShell />
    </WorkbenchProvider>
  );
}

function AppShell() {
  const { state, loadError, retryLoad } = useWorkbench();
  const [settingsModal, setSettingsModal] = useState<{ open: boolean; page: SettingsPageId | null }>({
    open: false,
    page: null,
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Opens by itself on the very first start; later via the ? button or the command palette.
  const [guideOpen, setGuideOpen] = useState(() => !DETACHED_PANEL && !guideWasSeen());

  useEffect(() => {
    const onOpenSettings = (ev: Event) => {
      const page = (ev as CustomEvent<SettingsPageId | undefined>).detail ?? null;
      setSettingsModal({ open: true, page });
    };
    window.addEventListener('wb-open-settings', onOpenSettings);
    return () => window.removeEventListener('wb-open-settings', onOpenSettings);
  }, []);

  if (!state) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-canvas text-muted">
        {loadError ? (
          <>
            <CircleAlert size={22} className="text-danger" />
            <div className="text-sm text-fg">Workbench konnte nicht geladen werden</div>
            <pre className="max-w-xl rounded-md border border-line bg-surface px-3 py-2 font-mono text-[11px] whitespace-pre-wrap text-danger">
              {loadError}
            </pre>
            <Button variant="primary" onClick={retryLoad}>
              Erneut versuchen
            </Button>
          </>
        ) : (
          <>
            <Loader2 size={20} className="animate-spin" />
            <div className="text-xs">Visual Workbench wird gestartet …</div>
          </>
        )}
      </div>
    );
  }

  if (DETACHED_PANEL) return <DetachedShell panel={DETACHED_PANEL} />;

  const openSettings = (page?: SettingsPageId) => setSettingsModal({ open: true, page: page ?? null });

  return (
    <div className="flex h-full min-h-0 flex-col bg-page text-fg">
      <GlobalShortcuts
        onShowShortcuts={() => openSettings('keybindings')}
        onOpenSettings={() =>
          setSettingsModal((prev) => (prev.open ? { open: false, page: null } : { open: true, page: null }))
        }
        onTogglePalette={() => setPaletteOpen((o) => !o)}
      />
      <UiContextReporter />
      <HeaderBar
        onShowShortcuts={() => openSettings('keybindings')}
        onShowGuide={() => setGuideOpen(true)}
        onOpenSettings={() => openSettings()}
      />
      <main className="min-h-0 flex-1 px-1.5 pb-1.5">
        <WorkspaceShell />
      </main>
      <Toasts />
      <UpdateOverlay>
        <BuildToolsCard hold={guideOpen || settingsModal.open} />
      </UpdateOverlay>
      {paletteOpen && (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          onShowShortcuts={() => openSettings('keybindings')}
          onShowGuide={() => setGuideOpen(true)}
          onOpenSettings={() => openSettings()}
        />
      )}
      <GuideDialog
        open={guideOpen}
        onClose={() => setGuideOpen(false)}
        onShowShortcuts={() => openSettings('keybindings')}
        onOpenSettings={() => openSettings()}
      />
      <SettingsModal
        open={settingsModal.open}
        initialPage={settingsModal.page}
        onClose={() => setSettingsModal((prev) => ({ ...prev, open: false }))}
      />
      <ServerOpenDialog />
    </div>
  );
}

/** Tells the main process what the user sees, so the AI (workbench_get_state) knows the current view. */
function UiContextReporter() {
  const { api, state, resolvedLayout, ultrawideArrangement, interactionMode } = useWorkbench();
  const { hidden } = usePanelVisibility();
  useEffect(
    () =>
      api.onShowSurface?.((surface) => {
        setWorkbenchPage('workspace');
        showPanel(surface);
      }),
    [api],
  );
  const view = resolvedLayout === 'ultrawide_21_9' ? `21:9 ${ultrawideArrangement}` : `16:9 ${state?.config.standardViewportTab ?? ''}`.trim();
  const hiddenPanels = (Object.keys(hidden) as (keyof typeof hidden)[]).filter((k) => hidden[k]).join(',');
  useEffect(() => {
    const t = window.setTimeout(() => {
      void api.reportUiContext?.({
        layout: resolvedLayout,
        view,
        hiddenPanels: hiddenPanels ? hiddenPanels.split(',') : [],
        interactionMode,
      })?.catch(() => undefined);
    }, 300);
    return () => window.clearTimeout(t);
  }, [api, hiddenPanels, interactionMode, resolvedLayout, view]);
  return null;
}

/** A "gelöstes" window: only one panel, full size, same state as the main window. */
function DetachedShell({ panel }: { panel: NonNullable<typeof DETACHED_PANEL> }) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-page text-fg">
      <GlobalShortcuts
        onShowShortcuts={() => undefined}
        onOpenSettings={() => undefined}
        onTogglePalette={() => undefined}
      />
      {panel === 'chat' && (
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line bg-canvas px-2 text-[11px] text-muted select-none">
          <span className="font-medium text-fg">{PANEL_WINDOW_LABELS.chat}</span>
          <span>· eigenes Fenster</span>
          <DetachButton panel="chat" className="ml-auto" />
        </div>
      )}
      <main className="min-h-0 flex-1">
        {panel === 'chat' ? <ChatPanel /> : panel === 'desktop' ? <DesktopPreviewPanel /> : <MobilePreviewPanel active />}
      </main>
      <Toasts />
    </div>
  );
}

/** Globale Tastenkürzel aus `state.config.hotkeys` (anpassbar in den Einstellungen). */
function GlobalShortcuts({
  onShowShortcuts,
  onOpenSettings,
  onTogglePalette,
}: {
  onShowShortcuts: () => void;
  onOpenSettings: () => void;
  onTogglePalette: () => void;
}) {
  const ctx = useWorkbench();
  const ref = useRef({ ctx, onShowShortcuts, onOpenSettings, onTogglePalette });
  ref.current = { ctx, onShowShortcuts, onOpenSettings, onTogglePalette };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const { ctx: c, onShowShortcuts: show, onOpenSettings: openSet, onTogglePalette: togglePal } = ref.current;
      const typing = isTypingTarget(e.target);
      const hotkeys = resolveAllHotkeys(c.state?.config.hotkeys);
      const hits = (combo: string, allowWhileTyping = hasHotkeyModifier(combo)) =>
        combo !== '' && (!typing || allowWhileTyping) && matchesHotkey(e, combo);

      if (hits(hotkeys.commandPalette)) {
        e.preventDefault();
        togglePal();
        return;
      }

      if (hits(hotkeys.openSettings)) {
        e.preventDefault();
        openSet();
        return;
      }

      if (hits(hotkeys.reloadPreviews)) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('wb-reload-previews'));
        return;
      }

      if (hits(hotkeys.toggleDarkPreview) && c.state) {
        e.preventDefault();
        void c.updateConfig({ darkModePreview: !c.state.config.darkModePreview });
        return;
      }

      if (hits(hotkeys.sendAnnotations, false)) {
        const selected = c.state?.annotations.some((a) => a.selectedForPrompt);
        if (selected) {
          e.preventDefault();
          void c.sendAnnotationsToOpenChat();
        }
        return;
      }

      if (hits(hotkeys.toggleAnnotate)) {
        e.preventDefault();
        c.toggleInteractionMode();
        return;
      }

      if (hits(hotkeys.showShortcuts)) {
        e.preventDefault();
        show();
        return;
      }

      if (hotkeys.cancelAnnotate && !typing && c.interactionMode === 'annotate' && matchesHotkey(e, hotkeys.cancelAnnotate)) {
        e.preventDefault();
        c.setInteractionMode('interact');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return null;
}

function Toasts() {
  const { toasts, dismissToast } = useWorkbench();
  return (
    <div className="pointer-events-none fixed top-14 right-3 z-[100] flex w-80 flex-col gap-2">
      {toasts.map((t) => (
        <ToastItem key={t.id} id={t.id} tone={t.tone} text={t.text} onDismiss={dismissToast} />
      ))}
    </div>
  );
}

function ToastItem({
  id,
  tone,
  text,
  onDismiss,
}: {
  id: number;
  tone: 'info' | 'ok' | 'error';
  text: string;
  onDismiss: (id: number) => void;
}) {
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(id), tone === 'error' ? 8000 : 3500);
    return () => window.clearTimeout(timer);
  }, [id, tone, onDismiss]);

  const Icon = tone === 'error' ? CircleAlert : tone === 'ok' ? CircleCheck : Info;
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'pointer-events-auto flex animate-wb-fade-in items-start gap-2 rounded-md border bg-elevated px-3 py-2 text-xs shadow-xl',
        tone === 'error' ? 'border-danger/40' : tone === 'ok' ? 'border-ok/40' : 'border-line-strong',
      )}
    >
      <Icon
        size={14}
        className={cn('mt-px shrink-0', tone === 'error' ? 'text-danger' : tone === 'ok' ? 'text-ok' : 'text-accent')}
      />
      <span className="min-w-0 flex-1 break-words text-fg">{text}</span>
      <button type="button" aria-label="Schließen" onClick={() => onDismiss(id)} className="-m-1 rounded p-1 text-faint hover:text-fg">
        <X size={12} />
      </button>
    </div>
  );
}
