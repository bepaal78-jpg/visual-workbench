import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, CheckCheck, Crosshair, Eye, Send, Trash2, ImageOff, Bot, Monitor, Smartphone, RotateCcw, Inbox } from 'lucide-react';
import { ANNOTATION_KIND_META, ANNOTATION_KINDS, isTerminalChatTool, type AnnotationKind, type AnnotationStatus, type UIAnnotation } from '@visual-workbench/core';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import {
  ANNOTATION_STATUS_LABELS,
  ANNOTATION_STATUS_TONE,
  annotationTone,
  cn,
  formatRelative,
} from '../../lib/format';
import { Badge, Button, EmptyState, IconButton, Kbd, Segmented, Select, TextInput } from '../ui';

type Filter = 'all' | 'desktop' | 'mobile' | 'ai';
/** "Offen" = everything still to do; "Erledigt" = markings the AI (or you) finished – hidden in the preview. */
type View = 'open' | 'done';

const STATUS_ORDER: AnnotationStatus[] = ['open', 'queued', 'in_progress', 'resolved'];

/** Chips of selected markings next to the send button; the rest is summed up as "+n". */
const MAX_CHIPS = 4;

export function QueueTab() {
  const {
    api,
    state,
    run,
    updateAnnotation,
    deleteAnnotation,
    focusAnnotation,
    sendAnnotationsToOpenChat,
    flashAnnotationId,
    t3Embed,
  } = useWorkbenchState();
  const [filter, setFilter] = useState<Filter>('all');
  const [extraText, setExtraText] = useState('');
  const [sending, setSending] = useState(false);
  const chatOpen = Boolean(t3Embed?.threadId) || isTerminalChatTool(state.config.chatTool);
  const [view, setView] = useState<View>('open');

  const everything = state.annotations;
  const resolvedCount = useMemo(() => everything.filter((a) => a.status === 'resolved').length, [everything]);
  const openCount = everything.length - resolvedCount;
  // The filters below only count/show markings of the current view.
  const all = useMemo(() => everything.filter((a) => (view === 'done') === (a.status === 'resolved')), [everything, view]);
  const counts = useMemo(
    () => ({
      all: all.length,
      desktop: all.filter((a) => a.surface === 'desktop' && a.author === 'user').length,
      mobile: all.filter((a) => a.surface === 'mobile' && a.author === 'user').length,
      ai: all.filter((a) => a.author === 'ai').length,
      resolved: resolvedCount,
    }),
    [all, resolvedCount],
  );

  const list = useMemo(() => {
    return all
      .filter((a) => {
        if (filter === 'desktop' && !(a.surface === 'desktop' && a.author === 'user')) return false;
        if (filter === 'mobile' && !(a.surface === 'mobile' && a.author === 'user')) return false;
        if (filter === 'ai' && a.author !== 'ai') return false;
        return true;
      })
      .sort((a, b) => {
        // Erledigt: most recently finished first.
        if (view === 'done') return a.updatedAt < b.updatedAt ? 1 : -1;
        return a.createdAt < b.createdAt ? 1 : -1;
      });
  }, [all, filter, view]);

  const selected = everything.filter((a) => a.selectedForPrompt && a.status !== 'resolved');
  const send = async () => {
    if (!selected.length || sending) return;
    setSending(true);
    try {
      if (await sendAnnotationsToOpenChat(selected.map((a) => a.id), extraText)) setExtraText('');
    } finally {
      setSending(false);
    }
  };
  const visibleSelectable = list.filter((a) => a.status !== 'resolved');
  const allVisibleSelected = visibleSelectable.length > 0 && visibleSelectable.every((a) => a.selectedForPrompt);

  const filters: { id: Filter; label: string; count: number }[] = [
    { id: 'all', label: 'Alle', count: counts.all },
    { id: 'desktop', label: 'Desktop [D]', count: counts.desktop },
    { id: 'mobile', label: 'Handy [M]', count: counts.mobile },
    { id: 'ai', label: 'KI-Hinweise [AI]', count: counts.ai },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* filter bar — unified T3-style Segmented controls */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <Segmented<View>
          size="xs"
          ariaLabel="Markierungen"
          value={view}
          onChange={setView}
          options={[
            {
              value: 'open',
              label: (
                <span className="inline-flex items-center gap-1">
                  Offen <span className="font-mono text-[10px] opacity-75">{openCount}</span>
                </span>
              ),
              icon: <Inbox size={11} />,
              title: 'Markierungen, die noch zu tun sind',
            },
            {
              value: 'done',
              label: (
                <span className="inline-flex items-center gap-1">
                  Erledigt <span className="font-mono text-[10px] opacity-75">{resolvedCount}</span>
                </span>
              ),
              icon: <CheckCheck size={11} />,
              title: 'Abgearbeitete Markierungen – in der Vorschau ausgeblendet, hier wieder aufrufbar',
            },
          ]}
        />
        <div className="flex flex-wrap items-center gap-1">
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              aria-pressed={filter === f.id}
              className={cn(
                'inline-flex h-6 items-center gap-1.5 rounded-[8px] px-2 text-[11.5px] font-medium transition-colors active:scale-[0.97]',
                filter === f.id ? 'bg-white/[0.12] text-fg' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
              )}
            >
              {f.label}
              <span className={cn('font-mono text-[10px]', filter === f.id ? 'text-fg/80' : 'text-faint')}>{f.count}</span>
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {view === 'open' ? (
          <Button
            size="xs"
            variant="link"
            disabled={!visibleSelectable.length}
            onClick={() =>
              visibleSelectable.forEach((a) => {
                if (a.selectedForPrompt === allVisibleSelected) void updateAnnotation(a.id, { selectedForPrompt: !allVisibleSelected });
              })
            }
          >
            {allVisibleSelected ? 'Auswahl aufheben' : 'Alle auswählen'}
          </Button>
          ) : (
            <>
              <Button
                size="xs"
                variant="subtle"
                disabled={!list.length}
                icon={<RotateCcw size={11} />}
                onClick={() => list.forEach((a) => void updateAnnotation(a.id, { status: 'open' }))}
                title="Alle hier gezeigten Markierungen wieder aktivieren"
              >
                Alle wieder öffnen
              </Button>
              <Button
                size="xs"
                variant="subtle"
                disabled={!counts.resolved}
                icon={<Trash2 size={11} />}
                onClick={() => void run('Erledigte entfernen', () => api.clearResolvedAnnotations())}
              >
                Endgültig entfernen ({counts.resolved})
              </Button>
            </>
          )}
        </div>
      </div>

      {/* list */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {list.length === 0 ? (
          view === 'done' ? (
            <EmptyState
              compact
              icon={<CheckCheck size={18} />}
              title={all.length ? 'Keine erledigten Markierungen für diesen Filter' : 'Noch nichts erledigt'}
              description="Sobald die KI gesendete Markierungen abgearbeitet hat, landen sie automatisch hier und verschwinden aus der Vorschau."
            />
          ) : (
            <EmptyState
              compact
              icon={<Crosshair size={18} />}
              title={all.length ? 'Keine Markierungen für diesen Filter' : resolvedCount ? 'Alles erledigt' : 'Noch keine Markierungen'}
              description={
                <>
                  Drücke <Kbd>M</Kbd> und ziehe in Desktop oder Handy einen Bereich auf – oder klicke ein Element an.
                </>
              }
            />
          )
        ) : (
          <ul className="space-y-1.5 p-2.5">
            {list.map((a) => (
              <QueueRow
                key={a.id}
                annotation={a}
                flashing={flashAnnotationId === a.id}
                onToggleSelect={(v) => void updateAnnotation(a.id, { selectedForPrompt: v })}
                onKind={(kind) => void updateAnnotation(a.id, { kind })}
                onComment={(comment) => void updateAnnotation(a.id, { comment })}
                onStatus={(status) =>
                  void updateAnnotation(a.id, {
                    status,
                    ...(status === 'resolved' ? { selectedForPrompt: false } : {}),
                  })
                }
                onFocus={() => focusAnnotation(a.id)}
                onDelete={() => void deleteAnnotation(a.id)}
              />
            ))}
          </ul>
        )}
      </div>

      {/* footer: one click sends every selected marking (+ comments, crops, screenshots) to the open chat */}
      <div className="shrink-0 border-t border-line px-3 py-2">
        <div className="flex items-center gap-2">
          {selected.length > 0 && (
            <div className="flex shrink-0 items-center gap-1 text-[11px] text-muted">
              {selected.slice(0, MAX_CHIPS).map((a) => {
                const meta = ANNOTATION_KIND_META[a.kind ?? 'change'];
                const color = a.author === 'ai' ? 'var(--color-ai)' : meta.color;
                return (
                  <span
                    key={a.id}
                    title={`${meta.label}${a.comment ? ` – ${a.comment}` : ''}`}
                    className="inline-flex items-center gap-1 rounded-full bg-white/[0.05] px-2 font-mono text-[10.5px] leading-5"
                    style={{ color }}
                  >
                    <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} />
                    {a.id}
                  </span>
                );
              })}
              {selected.length > MAX_CHIPS && (
                <span className="font-mono" title={selected.slice(MAX_CHIPS).map((a) => a.id).join(', ')}>
                  +{selected.length - MAX_CHIPS}
                </span>
              )}
            </div>
          )}
          <TextInput
            value={extraText}
            onChange={(e) => setExtraText(e.target.value)}
            placeholder={selected.length ? 'Optional: Zusatz für die KI …' : 'Markierungen mit M setzen – sie landen automatisch hier.'}
            disabled={!selected.length || sending}
            className="h-8 min-w-0 flex-1 text-[12.5px] disabled:opacity-60"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void send();
            }}
          />
          <Button
            variant="primary"
            size="md"
            disabled={!selected.length || sending}
            icon={<Send size={12} />}
            onClick={() => void send()}
            title={
              chatOpen
                ? 'Alle ausgewählten Markierungen mit Kommentaren, Ausschnitten und Screenshots in den links offenen Chat senden (Strg+Enter)'
                : 'Links zuerst den Chat öffnen, an den gesendet werden soll'
            }
          >
            {sending ? 'Sendet …' : `Alle ${selected.length || ''} an den Chat senden`.replace('  ', ' ')}
          </Button>
        </div>
      </div>
    </div>
  );
}

function QueueRow({
  annotation: a,
  flashing,
  onToggleSelect,
  onKind,
  onComment,
  onStatus,
  onFocus,
  onDelete,
}: {
  annotation: UIAnnotation;
  flashing: boolean;
  onToggleSelect: (v: boolean) => void;
  onKind: (kind: AnnotationKind) => void;
  onComment: (comment: string) => void;
  onStatus: (status: AnnotationStatus) => void;
  onFocus: () => void;
  onDelete: () => void;
}) {
  const [text, setText] = useState(a.comment);
  const [editing, setEditing] = useState(false);
  const latestRef = useRef({ text: a.comment, saved: a.comment, onComment });
  latestRef.current = { text, saved: a.comment, onComment };
  useEffect(() => {
    if (!editing) setText(a.comment);
  }, [a.comment, editing]);

  // Persist unsaved comment drafts immediately on panel close / tab switch (never drop typed feedback).
  useEffect(() => {
    return () => {
      const { text: t, saved, onComment: save } = latestRef.current;
      if (t.trim() !== saved) save(t.trim());
    };
  }, []);

  const discardRef = useRef(false);
  const commit = () => {
    setEditing(false);
    if (discardRef.current) {
      discardRef.current = false;
      return;
    }
    if (text.trim() !== a.comment) onComment(text.trim());
  };

  const resolved = a.status === 'resolved';
  const tone = annotationTone(a);
  const SurfaceIcon = a.author === 'ai' ? Bot : a.surface === 'desktop' ? Monitor : Smartphone;
  const kindColor = a.author === 'ai' ? 'var(--color-ai)' : ANNOTATION_KIND_META[a.kind ?? 'change'].color;

  return (
    <li
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button, input, select, textarea, a')) return;
        onFocus();
      }}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onFocus();
      }}
      title="Klicken, um in der Vorschau dorthin zu springen"
      className={cn(
        'group flex cursor-pointer items-start gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 transition-colors hover:border-white/[0.12] hover:bg-white/[0.04]',
        resolved && 'opacity-75',
        flashing && 'animate-wb-flash',
      )}
    >
      <input
        type="checkbox"
        checked={a.selectedForPrompt}
        disabled={resolved}
        onChange={(e) => onToggleSelect(e.target.checked)}
        className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--color-accent)]"
        aria-label={`${a.id} für Prompt auswählen`}
      />
      <button
        type="button"
        onClick={onFocus}
        title="In Ansicht fokussieren"
        className="relative flex h-12 w-20 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border border-white/[0.1] bg-black/50"
      >
        {a.thumbnailDataUrl ? (
          <img src={a.thumbnailDataUrl} alt="" className="h-full w-full object-cover" draggable={false} />
        ) : (
          <ImageOff size={14} className="text-faint" />
        )}
        <span
          className="absolute top-1 left-1 size-2 rounded-full ring-1 ring-black/60"
          style={{ backgroundColor: kindColor }}
        />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge mono tone={tone}>
            {a.id}
          </Badge>
          {a.author !== 'ai' && (
            <Select
              value={a.kind ?? 'change'}
              onChange={(e) => onKind(e.target.value as AnnotationKind)}
              title={ANNOTATION_KIND_META[a.kind ?? 'change'].meaning}
              aria-label={`Art von ${a.id}`}
              className="h-5 rounded-md border-white/[0.1] bg-white/[0.06] ps-2 pe-1.5 text-[10.5px] font-medium"
              style={{ color: kindColor }}
            >
              {ANNOTATION_KINDS.map((k) => (
                <option key={k} value={k}>
                  {ANNOTATION_KIND_META[k].label}
                </option>
              ))}
            </Select>
          )}
          <span className="inline-flex items-center gap-1 text-[11px] text-muted">
            <SurfaceIcon size={11} />
            {a.deviceLabel}
          </span>
          <span className="max-w-[200px] truncate rounded-md bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-muted" title={a.routeOrActivity} data-no-i18n>
            {a.routeOrActivity}
          </span>
          {a.domContext?.componentName && (
            <span className="font-mono text-[10.5px] text-ai" data-no-i18n>&lt;{a.domContext.componentName}&gt;</span>
          )}
          <span className="ml-auto text-[10.5px] text-faint">{formatRelative(a.updatedAt)}</span>
        </div>
        <textarea
          value={text}
          rows={1}
          placeholder={a.kind === 'dislike' || a.kind === 'like' ? 'Kommentar optional …' : 'Kommentar hinzufügen…'}
          onFocus={() => setEditing(true)}
          onBlur={commit}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              // blur() runs commit() with the typed text still in scope – without the flag Escape would save it.
              discardRef.current = true;
              setText(a.comment);
              e.currentTarget.blur();
            }
          }}
          className={cn(
            'mt-1.5 block w-full resize-none rounded-lg border border-transparent bg-white/[0.03] px-2 py-1 text-[12.5px] text-fg placeholder:text-faint outline-none field-sizing-content hover:bg-white/[0.06] focus:border-accent focus:bg-canvas',
            resolved && 'line-through opacity-75',
          )}
        />
        {resolved && (
          <div className="mt-1 flex items-center gap-1 px-0.5 text-[11px] text-ok/90" title={a.resolutionNote}>
            <CheckCheck size={11} className="shrink-0" />
            <span className="truncate">
              {a.resolutionNote ? <span data-no-i18n>{a.resolutionNote}</span> : 'Erledigt'}
              {a.resolvedAt ? ` · ${formatRelative(a.resolvedAt)}` : ''}
            </span>
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <Select
          aria-label={`Status von ${a.id}`}
          value={a.status}
          onChange={(e) => onStatus(e.target.value as AnnotationStatus)}
          className={cn(
            'h-6 rounded-lg border-white/[0.08] ps-2 pe-1.5 text-[11px] font-medium',
            ANNOTATION_STATUS_TONE[a.status] === 'ok'
              ? 'bg-ok/12 text-ok hover:bg-ok/18'
              : ANNOTATION_STATUS_TONE[a.status] === 'warn'
                ? 'bg-warn/12 text-warn hover:bg-warn/18'
                : ANNOTATION_STATUS_TONE[a.status] === 'ai'
                  ? 'bg-ai/12 text-ai hover:bg-ai/18'
                  : 'bg-white/[0.10] text-fg hover:bg-white/[0.15]',
          )}
        >
          {STATUS_ORDER.map((s) => (
            <option key={s} value={s}>
              {ANNOTATION_STATUS_LABELS[s]}
            </option>
          ))}
        </Select>
        <div className="flex items-center gap-0.5 opacity-60 group-hover:opacity-100">
          {resolved ? (
            <>
              <IconButton size="xs" label="In der Vorschau anzeigen" onClick={onFocus}>
                <Eye size={12} />
              </IconButton>
              <IconButton size="xs" label="Wieder aktivieren (zurück nach „Offen“)" onClick={() => onStatus('open')}>
                <RotateCcw size={12} />
              </IconButton>
            </>
          ) : (
            <IconButton size="xs" label="Als erledigt markieren" onClick={() => onStatus('resolved')}>
              <Check size={12} />
            </IconButton>
          )}
          <IconButton size="xs" tone="danger" label="Löschen" onClick={onDelete}>
            <Trash2 size={12} />
          </IconButton>
        </div>
      </div>
    </li>
  );
}
