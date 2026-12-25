import { useState } from 'react';
import { Bot, EyeOff, ListTodo, Send, Settings, Terminal } from 'lucide-react';
import { ANNOTATION_KIND_META, isTerminalChatTool } from '@visual-workbench/core';
import { useWorkbenchLogs, useWorkbenchState, type BottomTab } from '../state/WorkbenchContext';
import { useElementSize } from '../hooks/useElementSize';
import { cn, DEV_STATUS_TONE } from '../lib/format';
import { IconButton, StatusDot } from './ui';
import { QueueTab } from './bottom/QueueTab';
import { DevServerTab } from './bottom/DevServerTab';
import { SettingsTab } from './bottom/SettingsTab';
import { AiStepsTab, AiStepsTabBadge } from './AiActivity';
import { useHotkeyLabel, withHotkey } from '../hooks/useHotkeyLabel';

interface BottomWorkspacePanelProps {
  onCollapse?: () => void;
  /** Pull the bar back up to a usable height (compact mode → tab click). */
  onExpandRequest?: () => void;
}

/** Below this height the tab content no longer fits: one row with the most important actions. */
const COMPACT_HEIGHT = 128;
/** Tab labels: full text / short text / icons only. */
const FULL_LABEL_WIDTH = 720;
const SHORT_LABEL_WIDTH = 460;

export function BottomWorkspacePanel({ onCollapse, onExpandRequest }: BottomWorkspacePanelProps) {
  const hideKeys = useHotkeyLabel('toggleBottomPanel');
  const { state, bottomTab, setBottomTab } = useWorkbenchState();
  const logs = useWorkbenchLogs();
  const [sizeRef, size] = useElementSize<HTMLElement>();
  const openCount = state.annotations.filter((a) => a.status !== 'resolved').length;
  const errorCount = logs.filter((l) => l.isError).length + (state.devServer.errorMessage ? 1 : 0);

  const measured = size.width > 0;
  const compact = measured && size.height < COMPACT_HEIGHT;
  const labelMode: 'full' | 'short' | 'icon' = !measured
    ? 'full'
    : size.width >= FULL_LABEL_WIDTH && !compact
      ? 'full'
      : size.width >= SHORT_LABEL_WIDTH && !compact
        ? 'short'
        : 'icon';

  const tabs: { id: BottomTab; label: string; short: string; icon: React.ReactNode; extra?: React.ReactNode }[] = [
    {
      id: 'queue',
      label: 'Kommentare & Queue',
      short: 'Queue',
      icon: <ListTodo size={13} />,
      extra: openCount > 0 && (
        <span className="rounded-full bg-accent/16 px-1.5 text-[10.5px] leading-4 text-accent-ink">{openCount}</span>
      ),
    },
    {
      id: 'devserver',
      label: 'Dev-Server & Hot Reload',
      short: 'Dev-Server',
      icon: <Terminal size={13} />,
      extra: (
        <>
          <StatusDot tone={DEV_STATUS_TONE[state.devServer.status]} pulse={state.devServer.status === 'starting'} />
          {errorCount > 0 && (
            <span className="rounded-full bg-danger/14 px-1.5 text-[10.5px] leading-4 text-danger">{errorCount}</span>
          )}
        </>
      ),
    },
    { id: 'ai', label: 'KI-Schritte', short: 'KI', icon: <Bot size={13} />, extra: <AiStepsTabBadge /> },
    { id: 'settings', label: 'Einstellungen', short: 'Einst.', icon: <Settings size={13} /> },
  ];

  return (
    <section
      ref={sizeRef}
      data-panel-focus="bottom"
      data-compact={compact ? 'true' : undefined}
      className="wb-card flex h-full min-h-0 flex-col bg-canvas"
    >
      <div
        role="tablist"
        aria-label="Untere Leiste"
        className={cn(
          'flex h-11 shrink-0 items-center gap-1 px-2 select-none',
          !compact && 'border-b border-line',
        )}
      >
        {tabs.map((t) => {
          const active = bottomTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={t.label}
              title={compact ? `${t.label} – Leiste aufziehen` : labelMode === 'full' ? undefined : t.label}
              onClick={() => {
                setBottomTab(t.id);
                if (compact) onExpandRequest?.();
              }}
              className={cn(
                'relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] text-[12px] font-medium transition-colors active:scale-[0.97]',
                labelMode === 'icon' ? 'px-2' : 'px-2.5',
                active ? 'bg-white/[0.12] text-fg' : 'text-muted hover:bg-white/[0.05] hover:text-fg',
              )}
            >
              {t.icon}
              {labelMode === 'full' ? t.label : labelMode === 'short' ? t.short : null}
              {t.extra}
            </button>
          );
        })}

        {compact && <CompactActions width={size.width} />}

        <div className={cn('flex shrink-0 items-center gap-1.5 pr-1', !compact && 'ml-auto')}>
          {onCollapse && (
            <IconButton size="sm" label={withHotkey('Leiste ausblenden', hideKeys)} data-panel-eye="bottom" onClick={onCollapse}>
              <EyeOff size={13} />
            </IconButton>
          )}
        </div>
      </div>
      {!compact && (
        <div className="min-h-0 flex-1">
          {bottomTab === 'queue' && <QueueTab />}
          {bottomTab === 'devserver' && <DevServerTab />}
          {bottomTab === 'ai' && <AiStepsTab />}
          {bottomTab === 'settings' && <SettingsTab />}
        </div>
      )}
    </section>
  );
}

/**
 * The bar pulled down to a single row: "send markings to the chat" stays fully usable (the dev
 * server lives in the header pill, so it isn't repeated here); everything else is one tab click away.
 */
function CompactActions({ width }: { width: number }) {
  const sendKeys = useHotkeyLabel('sendAnnotations');
  const { state, sendAnnotationsToOpenChat, t3Embed } = useWorkbenchState();
  const [sending, setSending] = useState(false);
  const selected = state.annotations.filter((a) => a.selectedForPrompt && a.status !== 'resolved');
  const roomy = width >= 640;
  const chatOpen = !!t3Embed?.threadId || isTerminalChatTool(state.config.chatTool);

  return (
    <div className="ml-2 flex min-w-0 flex-1 items-center justify-end gap-2 border-l border-line pl-2">
      {roomy && selected.length > 0 && (
        <span className="flex min-w-0 items-center gap-1 overflow-hidden">
          {selected.slice(0, 6).map((a) => (
            <span
              key={a.id}
              title={a.comment || ANNOTATION_KIND_META[a.kind ?? 'change'].label}
              className="shrink-0 rounded-full px-1.5 font-mono text-[10px] leading-4 text-white"
              style={{ background: ANNOTATION_KIND_META[a.kind ?? 'change'].color }}
            >
              {a.id}
            </span>
          ))}
          {selected.length > 6 && <span className="text-[10px] text-faint">+{selected.length - 6}</span>}
        </span>
      )}
      <button
        type="button"
        disabled={!selected.length || sending}
        title={
          chatOpen
            ? withHotkey('Alle ausgewählten Markierungen mit Kommentaren und Screenshots in den offenen Chat senden', sendKeys)
            : 'Links zuerst den Chat öffnen, an den gesendet werden soll'
        }
        onClick={async () => {
          setSending(true);
          try {
            await sendAnnotationsToOpenChat(selected.map((a) => a.id));
          } finally {
            setSending(false);
          }
        }}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] bg-white/[0.12] px-2.5 text-[12px] font-medium text-fg transition-colors active:scale-[0.97] hover:bg-white/[0.17] disabled:bg-white/[0.04] disabled:text-muted disabled:opacity-50"
      >
        <Send size={11} />
        {sending ? 'Sendet …' : roomy ? `An Chat senden (${selected.length})` : selected.length}
      </button>
    </div>
  );
}
