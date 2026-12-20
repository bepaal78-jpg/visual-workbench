import type { DomInspectContext, NormalizedRect } from '@visual-workbench/core';

/** Result of probing the guest page at a normalized point. */
export interface ProbeResult extends DomInspectContext {
  rect: NormalizedRect;
  label: string;
}

interface RawProbe {
  selector: string;
  tagName: string;
  textPreview: string;
  componentName?: string;
  classes: string[];
  computedStyles: Record<string, string>;
  boundingBox: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
}

/**
 * Script evaluated inside the preview (Electron `webview.executeJavaScript`
 * or a same-origin iframe). Returns selector, React component name (via the
 * fiber tree when available), a few computed styles and the bounding box.
 */
export function buildProbeScript(nx: number, ny: number): string {
  const fx = Number.isFinite(nx) ? nx : 0;
  const fy = Number.isFinite(ny) ? ny : 0;
  return `(() => {
  try {
    let doc = document, win = window, px = ${fx} * window.innerWidth, py = ${fy} * window.innerHeight, ox = 0, oy = 0;
    const frameSelectors = [];
    const esc = (s) => (win.CSS && CSS.escape) ? CSS.escape(s) : s;
    const selectorOf = (node) => {
      const parts = [];
      let n = node;
      while (n && n.nodeType === 1 && parts.length < 5) {
        let p = n.tagName.toLowerCase();
        if (n.id) { parts.unshift(p + '#' + esc(n.id)); break; }
        const cls = Array.from(n.classList).filter((c) => !/^(css-|sc-|_|jsx-)/.test(c)).slice(0, 2);
        if (cls.length) p += '.' + cls.map(esc).join('.');
        const parent = n.parentElement;
        if (parent) {
          const same = Array.from(parent.children).filter((c) => c.tagName === n.tagName);
          if (same.length > 1) p += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
        }
        parts.unshift(p);
        n = parent;
      }
      return parts.join(' > ');
    };
    let el = doc.elementFromPoint(px, py);
    for (let depth = 0; depth < 3 && el && el.tagName === 'IFRAME'; depth++) {
      let subDoc = null;
      try { subDoc = el.contentDocument; } catch (e) {}
      if (!subDoc) break;
      const fr = el.getBoundingClientRect();
      frameSelectors.push(selectorOf(el));
      ox += fr.left; oy += fr.top;
      px -= fr.left; py -= fr.top;
      doc = subDoc; win = el.contentWindow || win;
      el = doc.elementFromPoint(px, py);
    }
    if (!el || el === doc.documentElement || el === doc.body) return null;
    let componentName;
    try {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      let f = key ? el[key] : null;
      while (f) {
        const t = f.type;
        if (typeof t === 'function' && (t.displayName || t.name)) { componentName = t.displayName || t.name; break; }
        f = f.return;
      }
    } catch (e) {}
    const cs = win.getComputedStyle(el);
    const keys = ['display','position','width','height','margin','padding','gap','font-size','font-weight','line-height','color','background-color','border-radius'];
    const computedStyles = {};
    for (const k of keys) computedStyles[k] = cs.getPropertyValue(k);
    const r = el.getBoundingClientRect();
    return {
      selector: [...frameSelectors, selectorOf(el)].join(' >>> '),
      tagName: el.tagName.toLowerCase(),
      textPreview: String(el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
      componentName,
      classes: Array.from(el.classList).slice(0, 2),
      computedStyles,
      boundingBox: { x: r.left + ox, y: r.top + oy, width: r.width, height: r.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  } catch (e) { return null; }
})()`;
}

export function toProbeResult(raw: unknown): ProbeResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as RawProbe;
  if (!r.boundingBox || !r.viewport || !r.viewport.width || !r.viewport.height) return null;
  const { x, y, width, height } = r.boundingBox;
  const vw = r.viewport.width;
  const vh = r.viewport.height;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const nx = clamp(x / vw);
  const ny = clamp(y / vh);
  const rect: NormalizedRect = {
    x: nx,
    y: ny,
    width: clamp((x + width) / vw) - nx,
    height: clamp((y + height) / vh) - ny,
  };
  const cls = r.classes?.length ? `.${r.classes.join('.')}` : '';
  return {
    selector: r.selector,
    tagName: r.tagName,
    textPreview: r.textPreview,
    componentName: r.componentName,
    computedStyles: r.computedStyles,
    boundingBox: r.boundingBox,
    rect,
    label: `<${r.tagName}${cls}> ${Math.round(width)}×${Math.round(height)}`,
  };
}

/** What identifies the element under a marking (for the on-screen check). */
export interface PresenceItem {
  id: string;
  selector: string;
  text?: string;
  /** Box in viewport px at marking time – accepts the element when only its text changed. */
  box?: { x: number; y: number; width: number; height: number };
}

/**
 * Script evaluated in the preview: returns the markings whose element is visible right now,
 * with the element's current box (viewport px) so a marking can follow it while the page scrolls.
 * Single-page apps switch views without changing the URL – a marking must disappear
 * when its element is gone, hidden, covered or replaced by a different one.
 */
export function buildPresenceScript(items: PresenceItem[]): string {
  return `((items) => {
  const norm = (s) => String(s || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const queryDeep = (sel) => {
    const parts = String(sel || '').split(' >>> ');
    let doc = document, ox = 0, oy = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      const fr = doc.querySelector(parts[i]);
      if (!fr || !fr.contentDocument) return { els: [], doc, ox, oy };
      const b = fr.getBoundingClientRect();
      ox += b.left; oy += b.top;
      doc = fr.contentDocument;
    }
    return { els: doc.querySelectorAll(parts[parts.length - 1]), doc, ox, oy };
  };
  const shown = (el, doc, ox, oy) => {
    const win = doc.defaultView || window;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const left = r.left + ox, top = r.top + oy, right = r.right + ox, bottom = r.bottom + oy;
    if (bottom <= 0 || right <= 0 || top >= innerHeight || left >= innerWidth) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const cx = Math.min(Math.max(r.left + r.width / 2, 0), win.innerWidth - 1);
    const cy = Math.min(Math.max(r.top + r.height / 2, 0), win.innerHeight - 1);
    const hit = doc.elementFromPoint(cx, cy);
    if (!hit) return true;
    return hit === el || el.contains(hit) || (hit.contains(el) && hit !== doc.body && hit !== doc.documentElement);
  };
  const near = (el, b, ox, oy) => {
    if (!b) return false;
    const r = el.getBoundingClientRect();
    return Math.abs((r.left + ox) - b.x) < 24 && Math.abs((r.top + oy) - b.y) < 24 && Math.abs(r.width - b.width) < 48 && Math.abs(r.height - b.height) < 24;
  };
  const textOk = (el, want) => {
    if (!want) return true;
    const t = norm(el.innerText || el.textContent);
    if (!t) return false;
    return t === want || t.includes(want.slice(0, 20)) || want.includes(t.slice(0, 20));
  };
  const out = [];
  for (const it of items) {
    let found;
    try { found = queryDeep(it.selector); } catch (e) { out.push({ id: it.id }); continue; }
    for (const el of found.els) {
      if (shown(el, found.doc, found.ox, found.oy) && (textOk(el, it.text) || near(el, it.box, found.ox, found.oy))) {
        const r = el.getBoundingClientRect();
        out.push({ id: it.id, x: r.left + found.ox, y: r.top + found.oy, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight });
        break;
      }
    }
  }
  return out;
})(${JSON.stringify(items)})`;
}

/** One entry of the presence script's result: visible marking + its element's box right now. */
export interface PresenceHit {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  vw?: number;
  vh?: number;
}

/**
 * Scrolls the element under the normalized point (its nearest scrollable ancestor, else the page).
 * Used while marking: the overlay catches the wheel, the page still has to scroll.
 */
export function buildScrollScript(nx: number, ny: number, dx: number, dy: number): string {
  const n = (v: number) => (Number.isFinite(v) ? v : 0);
  return `((nx, ny, dx, dy) => {
  try {
    let doc = document, win = window, px = nx * innerWidth, py = ny * innerHeight;
    let el = doc.elementFromPoint(px, py);
    for (let depth = 0; depth < 3 && el && el.tagName === 'IFRAME'; depth++) {
      let subDoc = null;
      try { subDoc = el.contentDocument; } catch (e) {}
      if (!subDoc) break;
      const fr = el.getBoundingClientRect();
      px -= fr.left; py -= fr.top;
      doc = subDoc; win = el.contentWindow || win;
      el = doc.elementFromPoint(px, py);
    }
    while (el && el !== doc.body && el !== doc.documentElement) {
      const cs = win.getComputedStyle(el);
      const canY = dy && /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const canX = dx && /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (canY || canX) {
        const top = el.scrollTop, left = el.scrollLeft;
        el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        if (el.scrollTop !== top || el.scrollLeft !== left) return true;
      }
      el = el.parentElement;
    }
    (doc.scrollingElement || doc.documentElement).scrollBy({ left: dx, top: dy, behavior: 'instant' });
    return true;
  } catch (e) { return false; }
})(${n(nx)}, ${n(ny)}, ${n(dx)}, ${n(dy)})`;
}

/**
 * Brings the element of a marking into view (centered). Returns true when found.
 * Same matching as the presence check (selector + text or old box).
 */
export function buildRevealScript(item: PresenceItem): string {
  return `((it) => {
  const norm = (s) => String(s || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const queryDeep = (sel) => {
    const parts = String(sel || '').split(' >>> ');
    let doc = document, ox = 0, oy = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      const fr = doc.querySelector(parts[i]);
      if (!fr || !fr.contentDocument) return { els: [], ox, oy };
      const b = fr.getBoundingClientRect();
      ox += b.left; oy += b.top;
      doc = fr.contentDocument;
    }
    return { els: Array.from(doc.querySelectorAll(parts[parts.length - 1])), ox, oy };
  };
  const near = (el, b, ox, oy) => {
    if (!b) return false;
    const r = el.getBoundingClientRect();
    return Math.abs((r.left + ox) - b.x) < 24 && Math.abs(r.width - b.width) < 48 && Math.abs(r.height - b.height) < 24;
  };
  let found;
  try { found = queryDeep(it.selector); } catch (e) { return false; }
  const els = found.els;
  if (!els.length) return false;
  const want = it.text;
  const byText = want ? els.find((el) => { const t = norm(el.innerText || el.textContent); return t && (t === want || t.includes(want.slice(0, 20)) || want.includes(t.slice(0, 20))); }) : null;
  const el = byText || els.find((e) => near(e, it.box, found.ox, found.oy)) || els[0];
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  return true;
})(${JSON.stringify(item)})`;
}
