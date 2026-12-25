import type { DomInspectContext } from '@visual-workbench/core';

export interface FoundTarget {
  /** Centre in CSS pixels of the view. */
  x: number;
  y: number;
  /** Visible part of the element, normalized to the view. */
  rect: { x: number; y: number; width: number; height: number };
  label: string;
}
export type TargetLookup = FoundTarget | { error: string };

/**
 * Runs inside the previewed page: finds an element by CSS selector or by its visible text, scrolls it
 * into view and returns where it is. Self-contained, because it is injected as source text.
 */
export function FIND_TARGET_FN(target: string): TargetLookup {
  const own = (e: Element): boolean => !e.closest('[id^="__wb_"]');
  const shown = (e: Element): boolean => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  let hits: Element[] = [];
  let hidden = false;
  try {
    const all = [...document.querySelectorAll(target)].filter(own);
    hits = all.filter(shown);
    hidden = all.length > 0 && hits.length === 0;
  } catch {
    /* not a selector: visible text */
  }
  if (hits.length === 0 && !hidden) {
    const wanted = norm(target);
    const names = (e: Element): string[] =>
      [(e as HTMLElement).innerText, e.getAttribute('aria-label'), e.getAttribute('placeholder'), e.getAttribute('title'), e.getAttribute('alt'), e instanceof HTMLInputElement && /^(button|submit|reset)$/.test(e.type) ? e.value : ''].map(norm);
    const usable = 'a,button,input,textarea,select,label,summary,[role],[onclick],[tabindex]';
    for (const sel of [usable, 'body *']) {
      const pool = [...document.querySelectorAll(sel)].filter((e) => own(e) && shown(e));
      hits = pool.filter((e) => names(e).includes(wanted));
      if (hits.length === 0) hits = pool.filter((e) => names(e).some((n) => n.includes(wanted)));
      // Innermost match only: a page wrapper contains every text.
      hits = hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)));
      if (hits.length > 0) break;
    }
  }
  const el = hits[0];
  if (!el) return { error: hidden ? `"${target}" ist vorhanden, aber nicht sichtbar` : `Kein sichtbares Element für "${target}" gefunden` };
  let r = el.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    r = el.getBoundingClientRect();
  }
  const left = Math.max(0, r.left);
  const top = Math.max(0, r.top);
  const right = Math.min(innerWidth, r.right);
  const bottom = Math.min(innerHeight, r.bottom);
  if (right <= left || bottom <= top) return { error: `"${target}" liegt außerhalb des sichtbaren Bereichs` };
  const text = ((el as HTMLElement).innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return {
    x: Math.round((left + right) / 2),
    y: Math.round((top + bottom) / 2),
    rect: { x: left / innerWidth, y: top / innerHeight, width: (right - left) / innerWidth, height: (bottom - top) / innerHeight },
    label: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${text ? ` „${text}“` : ''}${hits.length > 1 ? ` (1. von ${hits.length} Treffern)` : ''}`,
  };
}

/** Same lookup on a real phone: resource id (full or short), then exact text, then part of the text. */
export function findPhoneTarget(elements: DomInspectContext[], target: string, screen: { width: number; height: number }): TargetLookup {
  const wanted = target.trim().toLowerCase();
  const boxed = elements.filter((e) => e.boundingBox && e.boundingBox.width > 0 && e.boundingBox.height > 0);
  const names = (e: DomInspectContext): string[] => [e.textPreview, e.computedStyles?.['content-desc']].map((s) => (s ?? '').trim().toLowerCase()).filter(Boolean);
  const id = wanted.replace(/^#/, '');
  const hits = [
    boxed.filter((e) => e.selector.toLowerCase() === id || e.selector.toLowerCase().endsWith(`:id/${id}`)),
    boxed.filter((e) => names(e).includes(wanted)),
    boxed.filter((e) => names(e).some((n) => n.includes(wanted))),
  ].find((l) => l.length > 0);
  const el = wanted ? hits?.[0] : undefined;
  if (!el?.boundingBox || !hits) return { error: `Kein Element für "${target}" auf dem Handy-Bildschirm gefunden` };
  const b = el.boundingBox;
  const unit = (n: number): number => Math.min(1, Math.max(0, n));
  const x = unit(b.x / screen.width);
  const y = unit(b.y / screen.height);
  return {
    x: Math.round(b.x + b.width / 2),
    y: Math.round(b.y + b.height / 2),
    rect: { x, y, width: unit((b.x + b.width) / screen.width) - x, height: unit((b.y + b.height) / screen.height) - y },
    label: `${el.componentName ?? 'Element'}${el.textPreview ? ` „${el.textPreview.slice(0, 40)}“` : ''}${hits.length > 1 ? ` (1. von ${hits.length} Treffern)` : ''}`,
  };
}
