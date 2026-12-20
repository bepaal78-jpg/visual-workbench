import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { cn, type Tone } from '../lib/format';

/* ------------------------------------------------------------------------ */
/* Buttons                                                                  */
/* ------------------------------------------------------------------------ */

type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger' | 'subtle' | 'link';
type ButtonSize = 'xs' | 'sm' | 'md';

/* Unified calm pill style matching the HeaderBar `Vorschau | Whiteboard` control:
 * resting/default → bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg
 * active/primary  → bg-white/[0.12] text-fg hover:bg-white/[0.17] (neutral raised graphite)
 * subtle/ghost    → transparent hover:bg-white/[0.06] hover:text-fg
 * danger          → bg-danger/14 text-danger hover:bg-danger/22 */
const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  default: 'border border-transparent bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
  primary: 'border border-transparent bg-white/[0.12] text-fg hover:bg-white/[0.17]',
  ghost: 'border border-transparent text-muted hover:bg-white/[0.06] hover:text-fg',
  danger: 'border border-transparent bg-danger/14 text-danger hover:bg-danger/22',
  subtle: 'border border-transparent bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
  link: 'border border-transparent bg-transparent px-1 text-accent-ink hover:underline',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: 'h-6 px-2 text-[11.5px] gap-1 [&_svg:not([class*=size-])]:size-3.5',
  sm: 'h-7 px-2.5 text-[12px] gap-1.5 [&_svg:not([class*=size-])]:size-3.5',
  md: 'h-8 px-3 text-[12.5px] gap-1.5 [&_svg:not([class*=size-])]:size-4',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
  trailing?: ReactNode;
}

export function Button({
  variant = 'default',
  size = 'sm',
  icon,
  trailing,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-[8px] font-medium outline-none transition-[background-color,color,box-shadow,transform] active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-white/25 focus-visible:ring-offset-1 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-[0.55]',
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        className,
      )}
      {...rest}
    >
      {icon}
      {children}
      {trailing}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  active?: boolean;
  size?: 'xs' | 'sm' | 'md';
  tone?: 'default' | 'danger' | 'accent';
}

export function IconButton({
  label,
  active,
  size = 'sm',
  tone = 'default',
  className,
  children,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const dims = size === 'xs' ? 'h-6 w-6' : size === 'sm' ? 'h-7 w-7' : 'h-8 w-8';
  return (
    <button
      type={type}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-[8px] border outline-none transition-[background-color,color,transform] active:scale-[0.97] disabled:pointer-events-none disabled:opacity-[0.45]',
        dims,
        active
          ? 'border-transparent bg-white/[0.12] text-fg hover:bg-white/[0.16]'
          : tone === 'danger'
            ? 'border-transparent text-muted hover:bg-danger/14 hover:text-danger'
            : tone === 'accent'
              ? 'border-transparent bg-white/[0.04] text-fg hover:bg-white/[0.10]'
              : 'border-transparent text-muted hover:bg-white/[0.06] hover:text-fg',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/* ------------------------------------------------------------------------ */
/* Segmented control                                                        */
/* ------------------------------------------------------------------------ */

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
  icon?: ReactNode;
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'sm',
  className,
  ariaLabel,
}: {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  size?: 'xs' | 'sm';
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn('inline-flex shrink-0 items-center gap-0.5 rounded-[10px] bg-white/[0.04] p-0.5', className)}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-[8px] font-medium whitespace-nowrap transition-colors active:scale-[0.97]',
              size === 'xs' ? 'h-6 px-2 text-[11.5px]' : 'h-7 px-2.5 text-[12px]',
              active ? 'bg-white/[0.12] text-fg' : 'text-muted hover:bg-white/[0.05] hover:text-fg',
            )}
          >
            {opt.icon}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* Toggle (switch)                                                          */
/* ------------------------------------------------------------------------ */

export function Switch({
  checked,
  onChange,
  label,
  title,
  disabled,
  className,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  title?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <label
      title={title}
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted select-none hover:text-fg',
        disabled && 'pointer-events-none opacity-40',
        className,
      )}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        /* T3 Code ui/switch.tsx: thumb 16px → track 30×18, p-2px, black thumb when on, grey when off. */
        className={cn(
          'inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-full p-[2px] outline-none transition-[background-color,box-shadow] duration-200 focus-visible:ring-2 focus-visible:ring-accent',
          checked ? 'bg-accent' : 'bg-line-strong',
        )}
      >
        <span
          className={cn(
            'pointer-events-none block size-3.5 shrink-0 rounded-full shadow-sm transition-[translate,background-color] duration-200',
            checked ? 'translate-x-3 bg-canvas' : 'translate-x-0 bg-muted',
          )}
        />
      </button>
      {label}
    </label>
  );
}

/** Small pill-shaped toggle button with icon (toolbar usage). */
export function ToggleChip({
  active,
  onClick,
  icon,
  children,
  title,
  disabled,
}: {
  active: boolean;
  onClick: () => void;
  icon?: ReactNode;
  children?: ReactNode;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-[8px] px-2 text-[11.5px] font-medium transition-colors active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40',
        active ? 'bg-white/[0.12] text-fg' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
      )}
    >
      {icon}
      {children}
    </button>
  );
}

/* ------------------------------------------------------------------------ */
/* Badges, dots, kbd                                                        */
/* ------------------------------------------------------------------------ */

/* Soft tinted pills (like a "BETA" tag): no hard outline, just a quiet tint. */
const BADGE_TONES: Record<Tone, string> = {
  neutral: 'border-transparent bg-white/[0.06] text-muted',
  accent: 'border-transparent bg-accent/14 text-accent-ink',
  ok: 'border-transparent bg-ok/12 text-ok',
  warn: 'border-transparent bg-warn/12 text-warn',
  danger: 'border-transparent bg-danger/12 text-danger',
  ai: 'border-transparent bg-ai/12 text-ai',
};

export function Badge({
  tone = 'neutral',
  mono,
  children,
  className,
  title,
}: {
  tone?: Tone;
  mono?: boolean;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] leading-none font-medium whitespace-nowrap',
        mono && 'font-mono text-[10.5px]',
        BADGE_TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

const DOT_TONES: Record<Tone, string> = {
  neutral: 'bg-faint',
  accent: 'bg-accent',
  ok: 'bg-ok',
  warn: 'bg-warn',
  danger: 'bg-danger',
  ai: 'bg-ai',
};

export function StatusDot({ tone, pulse, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return (
    <span className={cn('relative inline-flex h-2 w-2 shrink-0', className)}>
      {pulse && <span className={cn('absolute inset-0 rounded-full opacity-60 animate-ping', DOT_TONES[tone])} />}
      <span className={cn('relative inline-flex h-2 w-2 rounded-full', DOT_TONES[tone])} />
    </span>
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        /* T3 Code ui/kbd.tsx */
        'pointer-events-none inline-flex h-5 min-w-5 items-center justify-center gap-1 rounded-[4px] bg-white/[0.07] px-1 font-sans text-xs font-medium text-muted select-none [&_svg:not([class*=size-])]:size-3',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/* ------------------------------------------------------------------------ */
/* Form controls                                                            */
/* ------------------------------------------------------------------------ */

type ParsedSelectEntry =
  | { kind: 'group'; label: string }
  | { kind: 'option'; value: string; label: ReactNode; textLabel: string; disabled: boolean };

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return '';
}

function parseSelectChildren(children: ReactNode): ParsedSelectEntry[] {
  const out: ParsedSelectEntry[] = [];
  const walk = (nodes: ReactNode) => {
    for (const child of Children.toArray(nodes)) {
      if (!isValidElement<Record<string, unknown>>(child)) continue;
      if (child.type === Fragment) {
        walk(child.props['children'] as ReactNode);
      } else if (child.type === 'optgroup') {
        const label = String(child.props['label'] ?? '');
        if (label) out.push({ kind: 'group', label });
        walk(child.props['children'] as ReactNode);
      } else if (child.type === 'option') {
        const rawVal = child.props['value'];
        const label = child.props['children'] as ReactNode;
        const textLabel = nodeText(label);
        const value = rawVal !== undefined && rawVal !== null ? String(rawVal) : textLabel;
        out.push({ kind: 'option', value, label, textLabel, disabled: Boolean(child.props['disabled']) });
      }
    }
  };
  walk(children);
  return out;
}

/**
 * Custom T3-Code-style glass dropdown popover that keeps the exact drop-in API of `<select>`
 * (`value`, `onChange`, `<option>`, `<optgroup>`) so every dropdown across the app looks unified.
 */
export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  /** Optional compact label shown on the closed trigger button while keeping full option labels inside the menu. */
  triggerLabel?: ReactNode;
}

export function Select({
  className,
  children,
  value,
  defaultValue,
  onChange,
  disabled,
  title,
  'aria-label': ariaLabel,
  id,
  name,
  style,
  triggerLabel,
}: SelectProps) {
  const entries = useMemo(() => parseSelectChildren(children), [children]);
  const options = useMemo(
    () => entries.filter((e): e is Extract<ParsedSelectEntry, { kind: 'option' }> => e.kind === 'option'),
    [entries],
  );
  const controlled = value !== undefined;
  const [innerValue, setInnerValue] = useState<string>(() =>
    defaultValue !== undefined ? String(defaultValue) : (options[0]?.value ?? ''),
  );
  const currentValue = controlled ? String(value) : innerValue;
  const selectedOption = options.find((o) => o.value === currentValue) ?? options[0];

  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; minWidth: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const r = triggerRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom - 12;
    const spaceAbove = r.top - 12;
    const flip = spaceBelow < 180 && spaceAbove > spaceBelow;
    const minWidth = Math.max(r.width, 168);
    const maxWidth = Math.min(380, window.innerWidth - 16);
    const left = Math.max(8, Math.min(window.innerWidth - Math.min(minWidth, maxWidth) - 8, r.left));
    setPos(
      flip
        ? { bottom: window.innerHeight - r.top + 6, left, minWidth, maxHeight: Math.max(120, Math.min(340, spaceAbove)) }
        : { top: r.bottom + 6, left, minWidth, maxHeight: Math.max(120, Math.min(340, spaceBelow)) },
    );
  }, [open, entries.length]);

  const highlightRef = useRef(highlight);
  highlightRef.current = highlight;
  useEffect(() => {
    if (!open) return;
    setHighlight(Math.max(0, options.findIndex((o) => o.value === currentValue && !o.disabled)));
    // Only when the list opens: re-running on every highlight change snapped it back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || listRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlight((h) => {
          for (let i = h + 1; i < options.length; i++) if (!options[i]!.disabled) return i;
          return h;
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlight((h) => {
          for (let i = h - 1; i >= 0; i--) if (!options[i]!.disabled) return i;
          return h;
        });
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const opt = options[highlightRef.current];
        if (opt && !opt.disabled) selectValue(opt.value);
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const order = e.key === 'Home' ? options.map((_, i) => i) : options.map((_, i) => options.length - 1 - i);
        const first = order.find((i) => !options[i]!.disabled);
        if (first !== undefined) setHighlight(first);
      } else if (e.key === 'Tab') {
        setOpen(false);
      }
    };
    const onResize = () => setOpen(false);
    const onScroll = (e: Event) => {
      if (listRef.current && e.target instanceof Node && listRef.current.contains(e.target)) return;
      setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options, currentValue]);

  const selectValue = (next: string) => {
    setOpen(false);
    if (!controlled) setInnerValue(next);
    if (next !== currentValue || !controlled) {
      onChange?.({
        target: { value: next, name, id },
        currentTarget: { value: next, name, id },
      } as unknown as ChangeEvent<HTMLSelectElement>);
    }
    triggerRef.current?.focus();
  };

  let optionIdx = -1;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        name={name}
        type="button"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        style={style}
        onClick={(e) => {
          e.stopPropagation();
          if (!disabled) setOpen((o) => !o);
        }}
        className={cn(
          'inline-flex h-7 min-w-0 shrink items-center justify-between gap-2 rounded-[10px] border border-transparent bg-white/[0.04] ps-2.5 pe-2 text-left text-[12px] font-medium text-muted outline-none transition-colors hover:bg-white/[0.08] hover:text-fg focus-visible:ring-2 focus-visible:ring-white/25 disabled:pointer-events-none disabled:opacity-50',
          open && 'bg-white/[0.12] text-fg',
          className,
        )}
      >
        <span className="min-w-0 flex-1 truncate">{triggerLabel ?? selectedOption?.label ?? ''}</span>
        <ChevronDown
          size={13}
          className={cn('shrink-0 text-muted transition-transform duration-150', open && 'rotate-180 text-fg')}
        />
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={listRef}
            data-wb-ui
            role="listbox"
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            className="wb-dropdown-glass fixed z-[2100] max-w-[380px] overflow-y-auto rounded-[14px] border border-white/[0.1] p-1.5 shadow-[0_24px_72px_-16px_rgba(0,0,0,0.9)] animate-[wb-fade-in_0.12s_ease-out]"
            style={{
              top: pos.top,
              bottom: pos.bottom,
              left: pos.left,
              minWidth: pos.minWidth,
              maxHeight: pos.maxHeight,
            }}
          >
            {entries.map((entry, i) => {
              if (entry.kind === 'group') {
                return (
                  <div
                    key={`g-${i}-${entry.label}`}
                    className={cn(
                      'px-2.5 pb-1 text-[10.5px] font-semibold tracking-wider text-muted/75 uppercase',
                      i > 0 && 'mt-1.5 border-t border-white/[0.06] pt-2',
                    )}
                  >
                    {entry.label}
                  </div>
                );
              }
              optionIdx += 1;
              const idx = optionIdx;
              const selected = entry.value === currentValue;
              const active = idx === highlight;
              return (
                <button
                  key={`o-${entry.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={entry.disabled}
                  onMouseMove={() => !entry.disabled && setHighlight(idx)}
                  onClick={() => !entry.disabled && selectValue(entry.value)}
                  className={cn(
                    'flex min-h-8 w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors outline-none',
                    entry.disabled
                      ? 'cursor-not-allowed text-muted/40'
                      : selected
                        ? 'bg-white/[0.12] font-medium text-fg'
                        : active
                          ? 'bg-white/[0.08] text-fg'
                          : 'text-fg/90 hover:bg-white/[0.07] hover:text-fg',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                  {selected && <Check size={13} className="shrink-0 text-accent-ink" />}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        /* T3 Code ui/input.tsx: rounded-lg border-input bg-input/32, ring-ring/24 on focus */
        'h-7 w-full min-w-0 rounded-[10px] border border-white/[0.07] bg-white/[0.05] px-2.5 text-[13px] text-fg placeholder:text-muted/70 outline-none transition-colors hover:bg-white/[0.07] focus:border-accent focus:ring-[3px] focus:ring-accent/25',
        className,
      )}
      {...rest}
    />
  );
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn('flex min-w-0 flex-col gap-1', className)}>
      <span className="text-[11px] font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="text-[11px] text-faint">{hint}</span>}
    </label>
  );
}

/* ------------------------------------------------------------------------ */
/* Panel chrome                                                             */
/* ------------------------------------------------------------------------ */

export function PanelHeader({
  icon,
  title,
  meta,
  actions,
  onDoubleClick,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  onDoubleClick?: () => void;
  className?: string;
}) {
  return (
    <div
      onDoubleClick={onDoubleClick}
      className={cn(
        'flex h-10 shrink-0 items-center gap-2 border-b border-line bg-canvas px-3 select-none',
        className,
      )}
    >
      {icon && <span className="text-muted">{icon}</span>}
      <span className="text-[13px] font-semibold tracking-tight text-fg">{title}</span>
      {meta && <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">{meta}</div>}
      <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div>
    </div>
  );
}

export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-canvas px-2 py-1.5',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function ToolbarDivider() {
  return <span className="mx-0.5 h-4 w-px shrink-0 bg-line" aria-hidden />;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-h-full w-full flex-col items-center justify-center gap-2 p-6 text-center', className)}>
      {icon && (
        <div className="mb-1 flex h-11 w-11 items-center justify-center rounded-xl bg-accent/10 text-accent-ink">
          {icon}
        </div>
      )}
      <div className="text-[14px] font-semibold text-fg">{title}</div>
      {description && <div className="max-w-sm text-[12.5px] leading-relaxed text-muted">{description}</div>}
      {action && <div className="mt-2 flex items-center gap-2">{action}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* Dashboard building blocks: card, card header, icon tile, list row        */
/* ------------------------------------------------------------------------ */

const TILE_TONES: Record<Tone, string> = {
  neutral: 'bg-white/[0.06] text-muted',
  accent: 'bg-accent/14 text-accent-ink',
  ok: 'bg-ok/12 text-ok',
  warn: 'bg-warn/12 text-warn',
  danger: 'bg-danger/12 text-danger',
  ai: 'bg-ai/12 text-ai',
};

/** Rounded square with a tinted background and a coloured icon (list rows, empty states). */
export function IconTile({
  tone = 'accent',
  size = 32,
  children,
  className,
}: {
  tone?: Tone;
  size?: number;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn('inline-flex shrink-0 items-center justify-center rounded-[10px]', TILE_TONES[tone], className)}
      style={{ width: size, height: size }}
    >
      {children}
    </span>
  );
}

/** A section card: title (+ count), optional action on the right, divided body. */
export function Card({
  title,
  count,
  action,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  count?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn('rounded-[14px] border border-white/[0.07] bg-white/[0.015]', className)}>
      {(title || action) && (
        <header className="flex min-h-11 items-center gap-2 border-b border-white/[0.06] px-4 py-2">
          {title && <h2 className="text-[14px] font-semibold text-fg">{title}</h2>}
          {count !== undefined && <span className="text-[12px] text-muted">({count})</span>}
          {action && <div className="ml-auto flex items-center gap-1">{action}</div>}
        </header>
      )}
      <div className={cn('[&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-white/[0.05]', bodyClassName)}>
        {children}
      </div>
    </section>
  );
}

/** "Alle anzeigen ›" style text link. */
export function LinkButton({ children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-[8px] bg-white/[0.04] px-2 text-[11.5px] font-medium text-muted outline-none transition-colors active:scale-[0.97] hover:bg-white/[0.08] hover:text-fg disabled:pointer-events-none disabled:opacity-40',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/** Icon tile + title + subtitle on the left, meta on the right (to-do list style). */
export function ListRow({
  icon,
  title,
  subtitle,
  meta,
  onClick,
  active,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  onClick?: () => void;
  active?: boolean;
  className?: string;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      {...(onClick ? { type: 'button' as const, onClick } : {})}
      className={cn(
        'flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors',
        onClick && 'hover:bg-white/[0.03]',
        active && 'bg-accent/[0.07]',
        className,
      )}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-fg">{title}</span>
        {subtitle && <span className="mt-0.5 block truncate text-[12px] text-muted">{subtitle}</span>}
      </span>
      {meta && <span className="shrink-0 text-[11.5px] text-muted">{meta}</span>}
    </Tag>
  );
}

/* ------------------------------------------------------------------------ */
/* T3 Code popover surface, search field, project monogram                   */
/* ------------------------------------------------------------------------ */

/* The pieces below are adapted from T3 Code (https://github.com/pingdotgg/t3code),
 * MIT License, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md. */

/** T3 Code combobox popup: `dropdown-glass rounded-lg shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]`. */
export const POPOVER_SURFACE =
  'rounded-[14px] wb-dropdown-glass animate-[wb-fade-in_0.12s_ease-out]';

/** T3 Code combobox item: min-h-7, rounded-sm, px-2 py-1, hover/highlight foreground/9%. */
export const MENU_ITEM =
  'flex min-h-8 w-full cursor-default items-center gap-2 rounded-lg px-2 py-1 text-left text-sm text-fg outline-none select-none hover:bg-white/[0.09] data-[highlighted=true]:bg-white/[0.09] disabled:pointer-events-none disabled:opacity-[0.64] [&_svg:not([class*=text-])]:text-muted [&_svg]:shrink-0';

/** T3 Code `ComboboxSearchInput`: underline that turns into the focus ring colour. */
export function SearchInput({
  className,
  wrapperClassName,
  icon,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { wrapperClassName?: string; icon?: ReactNode }) {
  return (
    <label className={cn('block px-3 pt-2.5', wrapperClassName)}>
      <div className="relative -translate-y-px border-b border-white/[0.056] pb-1.5 transition-colors focus-within:border-accent">
        {icon && (
          <span className="pointer-events-none absolute top-1.5 left-0 text-muted/55 [&_svg]:size-4">{icon}</span>
        )}
        <input
          type="search"
          className={cn(
            'h-[26px] w-full min-w-0 bg-transparent text-sm text-fg outline-none placeholder:text-muted/70 focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden',
            icon ? 'ps-5' : 'ps-0',
            className,
          )}
          {...rest}
        />
      </div>
    </label>
  );
}

/** T3 project icon colours, in the exact order used by `projectIdentity.ts` (dark: *-400). */
const PROJECT_ICON_COLOR_CLASSES = [
  'text-gray-400',
  'text-red-400',
  'text-orange-400',
  'text-amber-400',
  'text-yellow-400',
  'text-lime-400',
  'text-green-400',
  'text-emerald-400',
  'text-teal-400',
  'text-cyan-400',
  'text-sky-400',
  'text-blue-400',
  'text-indigo-400',
  'text-violet-400',
  'text-purple-400',
  'text-fuchsia-400',
  'text-pink-400',
  'text-rose-400',
] as const;

const GLYPH = /\P{M}\p{M}*/gu;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

function splitGlyphs(value: string): string[] {
  return value.match(GLYPH) ?? [];
}

function upperInitial(glyph: string): string {
  return splitGlyphs(glyph.toUpperCase())[0] ?? glyph;
}

/** T3 Code `projectMonogram()`: "Documents" → DS, "Acme" → AE, "Acme-v2" → A2, "T3 Workbench" → TW. */
export function monogramOf(projectName: string): string {
  const words = projectName.normalize('NFKC').trim().match(WORD) ?? [];
  const firstWord = words[0];
  if (!firstWord) return 'PR';
  const glyphs = splitGlyphs(firstWord);
  const first = glyphs[0] ?? 'P';
  if (SINGLE_GLYPH_SCRIPT.test(first)) return first;
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? splitGlyphs(words.at(-1) ?? '')[0] : glyphs.at(-1)) ??
    first;
  return `${upperInitial(first)}${upperInitial(second)}`;
}

/** T3 Code `projectColor()`: 31-hash over the lower-cased NFKC name, mod 18. */
export function projectColorClass(projectName: string): string {
  const seed = projectName.normalize('NFKC').trim().toLocaleLowerCase('en-US') || 'project';
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % PROJECT_ICON_COLOR_CLASSES.length;
  }
  return PROJECT_ICON_COLOR_CLASSES[index] ?? 'text-blue-400';
}

/** T3 Code `ProjectMonogram`: 16-unit SVG tile, currentColor @14 % background, mono bold text. */
export function ProjectMonogram({
  title,
  size = 16,
  className,
}: {
  title: string;
  size?: number;
  className?: string;
}) {
  const text = monogramOf(title);
  return (
    <span
      aria-hidden
      data-slot="project-monogram"
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}
    >
      <svg
        viewBox="0 0 16 16"
        className={cn('size-full overflow-hidden rounded-[25%] font-mono select-none', projectColorClass(title))}
        style={{ backgroundColor: 'color-mix(in srgb, currentColor 14%, transparent)' }}
      >
        <text
          x="8"
          y="10.8"
          textAnchor="middle"
          fill="currentColor"
          fontSize="8.25"
          fontWeight="700"
          textLength={splitGlyphs(text).length === 1 ? 6 : 12}
          lengthAdjust="spacingAndGlyphs"
          textRendering="geometricPrecision"
        >
          {text}
        </text>
      </svg>
    </span>
  );
}

/** T3 Code "No project" icon: dashed rounded square. */
export function NoProjectIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('inline-flex shrink-0 items-center justify-center text-muted', className)}
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 16 16" className="size-full" fill="none" stroke="currentColor" strokeWidth="1.25">
        <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" strokeDasharray="2.4 2" />
      </svg>
    </span>
  );
}

/** Selection badge T3 puts on the bottom-right of an icon ("All projects" check). */
export function CheckBadge({ children }: { children: ReactNode }) {
  return (
    <span className="relative inline-flex shrink-0">
      {children}
      <span className="absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-accent ring-2 ring-elevated">
        <svg viewBox="0 0 24 24" className="size-2 text-white" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </span>
    </span>
  );
}

/* ------------------------------------------------------------------------ */
/* Shared overlay layers & modal shell                                      */
/* ------------------------------------------------------------------------ */

export const Z_INDEX = {
  menu: 'z-[90]',
  dialog: 'z-[1800]',
  settings: 'z-[1900]',
  palette: 'z-[2000]',
} as const;

export function ModalShell({
  onClose,
  ariaLabel,
  zIndexClass = Z_INDEX.dialog,
  disableBackdropClose = false,
  closeOnEscape = true,
  className,
  children,
}: {
  onClose: () => void;
  ariaLabel: string;
  zIndexClass?: string;
  disableBackdropClose?: boolean;
  closeOnEscape?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!closeOnEscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeOnEscape]);
  return (
    <div
      ref={rootRef}
      data-wb-ui
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onMouseDown={(e) => {
        if (!disableBackdropClose && e.target === e.currentTarget) onClose();
      }}
      className={cn(
        'fixed inset-0 flex items-center justify-center bg-black/75 p-3 backdrop-blur-xs sm:p-6',
        zIndexClass,
      )}
    >
      <div
        className={cn(
          'overflow-hidden rounded-2xl border border-white/[0.1] bg-canvas text-fg shadow-[0_32px_90px_rgba(0,0,0,0.85)] animate-[wb-fade-in_0.14s_ease-out]',
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}
