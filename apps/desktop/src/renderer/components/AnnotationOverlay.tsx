import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link2, MessageSquarePlus, Send, X } from 'lucide-react';
import { ANNOTATION_KIND_META, ANNOTATION_KINDS, type AnnotationKind, type DomInspectContext, type InteractionMode, type NormalizedRect, type SurfaceType, type UIAnnotation } from '@visual-workbench/core';
import type { ProbeResult } from '../lib/probe';
import { cn } from '../lib/format';

export interface AnnotationDraftResult {
  rect: NormalizedRect;
  comment: string;
  domContext?: DomInspectContext;
  selectForPrompt: boolean;
  kind: AnnotationKind;
  /** Save and immediately send all selected markings to the open chat. */
  sendNow?: boolean;
  /** Markings this one refers to ("take the style of [D3]"). */
  linkedIds?: string[];
}

interface AnnotationOverlayProps {
  surface: SurfaceType;
  /** Annotations of this surface on the page shown right now (any status; resolved ones are hidden). */
  annotations: UIAnnotation[];
  /** Open markings anywhere (other pages, versions, the other surface) a new one can be linked with. */
  linkCandidates?: UIAnnotation[];
  mode: InteractionMode;
  /** Visual scale applied to the preview container – badges are counter-scaled to stay readable. */
  scale?: number;
  /** Identity of the page shown: when it changes, an unsaved draft and the hover box are dropped. */
  pageKey?: string;
  /** Element picker: returns the element under the normalized point. */
  probe?: (nx: number, ny: number) => Promise<ProbeResult | null>;
  /** Called when the user releases a new box / picks an element (e.g. to start a capture early). */
  onDraftStart?: (rect: NormalizedRect) => void;
  onCreate: (draft: AnnotationDraftResult) => Promise<void>;
  onBadgeClick?: (id: string) => void;
  flashId?: string | null;
  /** Wheel while marking: scroll the page underneath (normalized point, wheel delta in px). */
  onWheelScroll?: (nx: number, ny: number, dx: number, dy: number) => void;
}

interface Draft {
  rect: NormalizedRect;
  domContext?: DomInspectContext;
  label?: string;
}

const MIN_DRAG_PX = 5;

export function toneFor(a: Pick<UIAnnotation, 'author' | 'surface' | 'kind'>): string {
  if (a.author === 'ai') return 'var(--color-ai)';
  return ANNOTATION_KIND_META[a.kind ?? 'change']?.color ?? 'var(--color-accent)';
}

/** Placeholder per kind – a comment is optional everywhere, only „Ändern" really needs one. */
const KIND_PLACEHOLDER: Record<AnnotationKind, string> = {
  change: 'Was soll sich hier ändern?',
  bug: 'Was ist kaputt? (optional)',
  dislike: 'Optional: was stört dich?',
  like: 'Optional: was gefällt dir?',
  question: 'Was ist unklar?',
};

/** The last chosen kind is the default for the next marking (fast series of red markings etc.). */
let lastKind: AnnotationKind = 'change';

function rectStyle(r: NormalizedRect) {
  return {
    left: `${r.x * 100}%`,
    top: `${r.y * 100}%`,
    width: `${r.width * 100}%`,
    height: `${r.height * 100}%`,
  };
}

export function AnnotationOverlay({
  surface,
  annotations,
  linkCandidates,
  mode,
  scale = 1,
  probe,
  pageKey,
  onDraftStart,
  onCreate,
  onBadgeClick,
  flashId,
  onWheelScroll,
}: AnnotationOverlayProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dragStart = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const [dragRect, setDragRect] = useState<NormalizedRect | null>(null);
  const [hover, setHover] = useState<ProbeResult | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);

  const probing = useRef(false);
  const pendingPoint = useRef<{ x: number; y: number } | null>(null);
  const annotating = mode === 'annotate';
  const inv = scale > 0 ? 1 / scale : 1;

  // leaving annotate mode drops transient state
  useEffect(() => {
    if (!annotating) {
      setHover(null);
      setDragRect(null);
      dragStart.current = null;
    }
  }, [annotating]);

  // Another page (navigation, version switch): nothing of the old page may stay on screen.
  useEffect(() => {
    setDraft(null);
    setHover(null);
    setDragRect(null);
    dragStart.current = null;
  }, [pageKey]);

  const normPoint = useCallback((clientX: number, clientY: number) => {
    const el = rootRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width))),
      y: Math.min(1, Math.max(0, (clientY - r.top) / Math.max(1, r.height))),
    };
  }, []);

  const runProbe = useCallback(
    (x: number, y: number) => {
      if (!probe) return;
      pendingPoint.current = { x, y };
      if (probing.current) return;
      probing.current = true;
      const loop = async () => {
        while (pendingPoint.current) {
          const p = pendingPoint.current;
          pendingPoint.current = null;
          const res = await probe(p.x, p.y).catch(() => null);
          if (!dragStart.current) setHover(res);
        }
        probing.current = false;
      };
      void loop();
    },
    [probe],
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!annotating || draft || e.button !== 0) return;
    e.preventDefault();
    const p = normPoint(e.clientX, e.clientY);
    dragStart.current = { x: p.x, y: p.y, px: e.clientX, py: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!annotating || draft) return;
    const p = normPoint(e.clientX, e.clientY);
    const start = dragStart.current;
    if (start) {
      if (Math.hypot(e.clientX - start.px, e.clientY - start.py) >= MIN_DRAG_PX) {
        setHover(null);
        setDragRect({
          x: Math.min(start.x, p.x),
          y: Math.min(start.y, p.y),
          width: Math.abs(p.x - start.x),
          height: Math.abs(p.y - start.y),
        });
      }
      return;
    }
    runProbe(p.x, p.y);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current;
    dragStart.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!annotating || !start) return;
    let next: Draft | null = null;
    if (dragRect && dragRect.width > 0.004 && dragRect.height > 0.004) {
      next = { rect: dragRect };
    } else if (hover) {
      const { rect, label, ...ctx } = hover;
      next = { rect, domContext: ctx, label };
    } else {
      // plain click without element info → small default box around the point
      const p = normPoint(e.clientX, e.clientY);
      const w = 0.12;
      const h = 0.06;
      next = {
        rect: {
          x: Math.min(1 - w, Math.max(0, p.x - w / 2)),
          y: Math.min(1 - h, Math.max(0, p.y - h / 2)),
          width: w,
          height: h,
        },
      };
    }
    setDragRect(null);
    setHover(null);
    setDraft(next);
    onDraftStart?.(next.rect);
  };

  // Resolved markings live in the "Erledigt" tab; one that is being looked at (flashId) shows briefly.
  const visible = annotations.filter((a) => a.status !== 'resolved' || a.id === flashId);

  return (
    <div
      ref={rootRef}
      data-annotation-overlay={surface}
      className={cn(
        'absolute inset-0 z-10',
        annotating ? 'cursor-crosshair bg-accent/[0.03] ring-1 ring-accent/40 ring-inset' : 'pointer-events-none',
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={() => !dragStart.current && setHover(null)}
      onWheel={(e) => {
        if (!annotating || draft || !onWheelScroll || dragStart.current) return;
        // lines/pages → px like the browser would
        const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
        const p = normPoint(e.clientX, e.clientY);
        setHover(null);
        onWheelScroll(p.x, p.y, e.deltaX * unit, e.deltaY * unit);
        // the element under the cursor changed: probe again once the page moved
        window.setTimeout(() => runProbe(p.x, p.y), 60);
      }}
    >
      {/* existing annotations */}
      {visible.map((a) => {
        const color = toneFor(a);
        const flashing = flashId === a.id;
        return (
          <div
            key={a.id}
            className={cn('pointer-events-none absolute rounded-[3px]', flashing && 'animate-wb-flash')}
            style={{
              ...rectStyle(a.rect),
              boxShadow: `inset 0 0 0 ${Math.max(1, 1.5 * inv)}px ${color}`,
              backgroundColor: `color-mix(in srgb, ${color} ${a.status === 'in_progress' ? 12 : 7}%, transparent)`,
            }}
          >
            <button
              type="button"
              title={`${a.author === 'ai' ? 'KI' : ANNOTATION_KIND_META[a.kind ?? 'change'].label}${a.comment ? ` – ${a.comment}` : ''}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onBadgeClick?.(a.id);
              }}
              className="pointer-events-auto absolute top-0 left-0 inline-flex items-center rounded-[4px] px-1 py-px font-mono text-[10.5px] leading-[14px] font-semibold text-white shadow-md"
              style={{
                backgroundColor: color,
                transform: `translate(-1px, calc(-100% - 2px)) scale(${inv})`,
                transformOrigin: 'bottom left',
              }}
            >
              [{a.id}]
              {a.linkedIds?.length ? (
                <span className="ml-1 inline-flex items-center gap-0.5 font-normal opacity-90" title={`Verbunden mit ${a.linkedIds.map((l) => `[${l}]`).join(', ')}`}>
                  <Link2 size={9} />
                  {a.linkedIds.join(',')}
                </span>
              ) : null}
            </button>
          </div>
        );
      })}

      {/* element-picker hover highlight */}
      {annotating && hover && !dragRect && !draft && (
        <div
          className="pointer-events-none absolute rounded-[2px] bg-accent/15"
          style={{ ...rectStyle(hover.rect), boxShadow: `inset 0 0 0 ${Math.max(1, inv)}px var(--color-accent)` }}
        >
          <span
            className="absolute top-0 left-0 rounded-[3px] bg-accent px-1 py-px font-mono text-[10px] whitespace-nowrap text-white"
            style={{
              transform: `translateY(calc(-100% - 2px)) scale(${inv})`,
              transformOrigin: 'bottom left',
            }}
          >
            {hover.componentName ? `${hover.componentName} · ` : ''}
            {hover.label}
          </span>
        </div>
      )}

      {/* rubber-band box */}
      {dragRect && (
        <div
          className="pointer-events-none absolute rounded-[2px] border border-dashed border-accent bg-accent/10"
          style={rectStyle(dragRect)}
        />
      )}

      {/* pending draft */}
      {draft && (
        <>
          <div
            className="pointer-events-none absolute rounded-[3px] border border-dashed border-accent bg-accent/15"
            style={rectStyle(draft.rect)}
          />
          <CommentPopover
            anchorEl={rootRef.current}
            rect={draft.rect}
            surface={surface}
            label={draft.label}
            linkCandidates={linkCandidates}
            onCancel={() => setDraft(null)}
            onSave={async (comment, kind, sendNow, linkedIds) => {
              await onCreate({
                rect: draft.rect,
                domContext: draft.domContext,
                comment,
                selectForPrompt: true,
                kind,
                ...(sendNow ? { sendNow } : {}),
                ...(linkedIds.length ? { linkedIds } : {}),
              });
              setDraft(null);
            }}
          />
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------ */

function CommentPopover({
  anchorEl,
  rect,
  surface,
  label,
  linkCandidates = [],
  onSave,
  onCancel,
}: {
  anchorEl: HTMLElement | null;
  rect: NormalizedRect;
  surface: SurfaceType;
  label?: string;
  linkCandidates?: UIAnnotation[];
  onSave: (comment: string, kind: AnnotationKind, sendNow: boolean, linkedIds: string[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  const [links, setLinks] = useState<string[]>([]);
  const toggleLink = (id: string) => setLinks((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));
  // Newest first; a handful is enough to pick from while marking.
  const candidates = [...linkCandidates].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 12);
  const [kind, setKindState] = useState<AnnotationKind>(lastKind);
  const setKind = (k: AnnotationKind) => {
    lastKind = k;
    setKindState(k);
    taRef.current?.focus();
  };
  const [saving, setSaving] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    if (!anchorEl) return;
    const place = () => {
      const r = anchorEl.getBoundingClientRect();
      const W = 300;
      const H = boxRef.current?.offsetHeight ?? 140;
      const left = r.left + rect.x * r.width;
      const bottom = r.top + (rect.y + rect.height) * r.height;
      const top = r.top + rect.y * r.height;
      let y = bottom + 8;
      if (y + H > window.innerHeight - 8) y = Math.max(8, top - H - 8);
      const x = Math.min(window.innerWidth - W - 8, Math.max(8, left));
      setPos({ left: x, top: y });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorEl, rect]);

  const placed = pos !== null;
  useEffect(() => {
    if (placed) taRef.current?.focus();
  }, [placed]);

  const submit = async (sendNow: boolean, kindOverride?: AnnotationKind) => {
    if (saving) return;
    setSaving(true);
    try {
      await onSave(text.trim(), kindOverride ?? kind, sendNow, links);
    } finally {
      setSaving(false);
    }
  };

  const tone = ANNOTATION_KIND_META[kind].color;
  return createPortal(
    <div
      ref={boxRef}
      data-annotation-composer
      className="wb-dropdown-glass fixed z-[1000] w-[320px] animate-wb-fade-in rounded-[16px] p-3 shadow-popover"
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-start gap-2.5">
        <span
          className="grid size-8 shrink-0 place-items-center rounded-[10px] transition-colors"
          style={{ backgroundColor: `color-mix(in oklab, ${tone} 16%, transparent)`, color: tone }}
        >
          <MessageSquarePlus size={15} />
        </span>
        <div className="min-w-0 flex-1 pt-px">
          <div className="text-[13px] font-semibold leading-tight text-fg">Neue Markierung</div>
          <div className="mt-0.5 truncate text-[11px] text-muted" title={label}>
            {surface === 'desktop' ? 'Desktop [D]' : 'Handy [M]'}
            {label ? <span className="font-mono text-faint"> · {label}</span> : null}
          </div>
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="grid size-7 shrink-0 place-items-center rounded-[8px] text-muted transition-colors active:scale-[0.97] hover:bg-white/[0.08] hover:text-fg"
          aria-label="Abbrechen (Esc)"
          title="Abbrechen (Esc)"
        >
          <X size={14} />
        </button>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Art der Markierung">
        {ANNOTATION_KINDS.map((k, i) => {
          const meta = ANNOTATION_KIND_META[k];
          const active = k === kind;
          return (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={active}
              data-annotation-kind={k}
              disabled={saving}
              title={`${meta.meaning} (Alt+${i + 1}) · Doppelklick = sofort speichern`}
              onClick={() => setKind(k)}
              onDoubleClick={() => {
                setKind(k);
                void submit(false, k);
              }}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                active ? '' : 'bg-white/[0.04] text-muted hover:bg-white/[0.07] hover:text-fg',
              )}
              style={
                active
                  ? {
                      backgroundColor: `color-mix(in oklab, ${meta.color} 18%, transparent)`,
                      color: `color-mix(in oklab, ${meta.color} 70%, white)`,
                      boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${meta.color} 45%, transparent)`,
                    }
                  : undefined
              }
            >
              <span className="size-1.5 rounded-full" style={{ backgroundColor: meta.color }} />
              {meta.label}
            </button>
          );
        })}
      </div>
      <textarea
        ref={taRef}
        value={text}
        rows={3}
        disabled={saving}
        placeholder={KIND_PLACEHOLDER[kind]}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          const n = e.altKey && !e.ctrlKey ? Number(e.key) : NaN;
          if (n >= 1 && n <= ANNOTATION_KINDS.length) {
            e.preventDefault();
            setKind(ANNOTATION_KINDS[n - 1]!);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void submit(true);
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void submit(false);
          }
        }}
        className="mt-2.5 w-full resize-none rounded-[12px] border border-white/[0.07] bg-white/[0.04] px-3 py-2 text-[12.5px] leading-relaxed text-fg outline-none transition-colors placeholder:text-faint focus:border-accent/60 focus:bg-white/[0.06]"
      />
      {candidates.length > 0 && (
        <div className="mt-2" data-annotation-links>
          <div className="mb-1 flex items-center gap-1 text-[10.5px] text-faint">
            <Link2 size={10} /> Verbinden mit – z. B. „Stil von [D3] hier übernehmen“
          </div>
          <div className="flex max-h-[64px] flex-wrap gap-1 overflow-y-auto">
            {candidates.map((c) => {
              const on = links.includes(c.id);
              const where = [c.versionName ? `Version ${c.versionName}` : 'Live', c.routeOrActivity].filter(Boolean).join(' · ');
              return (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={on}
                  data-link-candidate={c.id}
                  disabled={saving}
                  title={`${where}${c.comment ? `\n${c.comment}` : ''}`}
                  onClick={() => {
                    toggleLink(c.id);
                    if (!on && !text.trim()) setText(`Wie bei [${c.id}]: `);
                    taRef.current?.focus();
                  }}
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-full px-2 font-mono text-[10.5px] transition-colors',
                    on ? 'bg-white/[0.14] text-fg' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
                  )}
                >
                  <span className="size-1.5 rounded-full" style={{ backgroundColor: toneFor(c) }} />[{c.id}]
                  {c.versionName ? <span className="max-w-[70px] truncate font-sans text-faint">{c.versionName}</span> : null}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="mt-2.5 flex items-center gap-2">
        <span className="flex-1" />
        <button
          type="button"
          disabled={saving}
          title="Speichern und alle ausgewählten Markierungen sofort an den offenen Chat senden (Strg+Enter)"
          onClick={() => void submit(true)}
          className="inline-flex h-7 items-center gap-1.5 rounded-[8px] bg-white/[0.04] px-2.5 text-[12px] font-medium text-muted transition-colors active:scale-[0.97] hover:bg-white/[0.08] hover:text-fg disabled:opacity-50"
        >
          <Send size={12} />
          Senden
        </button>
        <button
          type="button"
          disabled={saving}
          title="Speichern – landet in der Liste „Kommentare & Queue“ (Enter)"
          onClick={() => void submit(false)}
          className="inline-flex h-7 items-center rounded-[8px] bg-white/[0.12] px-3 text-[12px] font-medium text-fg transition-colors active:scale-[0.97] hover:bg-white/[0.17] disabled:opacity-50"
        >
          {saving ? 'Speichert…' : 'Speichern'}
        </button>
      </div>
    </div>,
    document.body,
  );
}
