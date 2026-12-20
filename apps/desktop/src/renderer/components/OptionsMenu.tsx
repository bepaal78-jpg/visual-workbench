import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../lib/format';
import { Switch } from './ui';

export interface OptionsMenuItem {
  id: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * One quiet trigger in a crowded toolbar that opens a small card of switches. Fixed-positioned,
 * so toolbars with `overflow-x-auto` don't clip it. Closes on outside click / Esc.
 */
export function OptionsMenu({
  label,
  icon,
  title,
  items,
  footer,
  showCount = true,
  className,
}: {
  label?: string;
  icon: ReactNode;
  title: string;
  items: OptionsMenuItem[];
  footer?: ReactNode;
  /** Off for menus of choices (one is always checked). */
  showCount?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const activeCount = items.filter((i) => i.checked && !i.disabled).length;

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const width = 264;
    setPos({ top: r.bottom + 6, left: Math.max(8, Math.min(window.innerWidth - width - 8, r.right - width)) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={title}
        aria-label={title}
        aria-expanded={open}
        data-options-menu={label ?? title}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'inline-flex h-6 shrink-0 items-center gap-1 rounded-[8px] px-2 text-[11.5px] font-medium transition-colors active:scale-[0.97]',
          open ? 'bg-white/[0.12] text-fg' : 'bg-white/[0.04] text-muted hover:bg-white/[0.08] hover:text-fg',
          className,
        )}
      >
        {icon}
        {label}
        {showCount && activeCount > 0 && (
          <span className="rounded-full bg-white/[0.08] px-1 text-[10px] leading-4 text-muted">{activeCount}</span>
        )}
      </button>
      {open && pos && (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={title}
          className="wb-dropdown-glass fixed z-[90] w-[264px] rounded-[14px] p-1.5 animate-[wb-fade-in_0.12s_ease-out]"
          style={{ top: pos.top, left: pos.left }}
        >
          <div className="wb-eyebrow px-2.5 pt-1.5 pb-1">{title}</div>
          {items.map((it) => (
            <div
              key={it.id}
              className={cn(
                'flex items-center gap-2.5 rounded-[10px] px-2.5 py-2 hover:bg-white/[0.04]',
                it.disabled && 'opacity-45',
              )}
              title={it.hint}
            >
              {it.icon && (
                <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-white/[0.05] text-muted">
                  {it.icon}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-medium text-fg">{it.label}</span>
                {it.hint && <span className="block truncate text-[11px] text-muted">{it.hint}</span>}
              </span>
              <Switch checked={it.checked} disabled={it.disabled} onChange={it.onChange} />
            </div>
          ))}
          {footer && <div className="mt-1 border-t border-white/[0.06] px-1 pt-1.5 pb-0.5">{footer}</div>}
        </div>
      )}
    </>
  );
}
