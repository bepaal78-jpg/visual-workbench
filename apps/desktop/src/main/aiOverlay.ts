/*
 * Runs INSIDE the preview page (desktop / phone webview): shows where the AI is working right now –
 * a "KI" mouse pointer that glides to the changed region and a dashed frame around it, plus a
 * small label ("KI · Edit Button.tsx"). Everything lives in one shadow root, ignores the mouse
 * (pointer-events: none) and is hidden while screenshots for the AI are taken.
 *
 * Locating the change, cheapest first:
 *  1. DOM mutations recorded right after the hot reload (a tiny MutationObserver, last 40 entries);
 *  2. visible text that contains a fragment of the AI's edit (string literals / JSX text);
 *  3. elements carrying class names the edit introduced.
 * No timers while idle: the label fades with one CSS transition; the frame is positioned in
 * document coordinates so scrolling needs no JS.
 */

/**
 * One recently changed element. `first`/`n` count its bursts, so clocks and tickers that change on
 * their own can be told apart from an edit. `attr` = only its class attribute changed (weak hint).
 */
interface AiMutation {
  at: number;
  first: number;
  n: number;
  el: Element;
  attr: boolean;
}

/** Installed on every dom-ready: remembers which elements changed recently (HMR patches). */
export function AI_WATCH_FN(): void {
  const w = window as unknown as { __wbAiMut?: AiMutation[]; __wbAiObs?: MutationObserver };
  if (w.__wbAiObs) return;
  const log: AiMutation[] = [];
  w.__wbAiMut = log;
  const opts = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] };
  // Same-origin iframes (e.g. an embedded phone UI) report their changes into the same log.
  const hookFrame = (f: HTMLIFrameElement) => {
    const attach = () => {
      try {
        const doc = f.contentDocument as (Document & { __wbAiHooked?: boolean }) | null;
        if (doc?.documentElement && !doc.__wbAiHooked) {
          doc.__wbAiHooked = true;
          obs.observe(doc.documentElement, opts);
        }
      } catch {
        /* cross-origin frame */
      }
    };
    attach();
    f.addEventListener('load', attach, { once: false });
  };
  // Single observer for both mutation tracking and newly added iframes (half the DOM overhead).
  const obs = new MutationObserver((records) => {
    const now = Date.now();
    const h = document.getElementById('__wb_ai_host');
    for (let i = 0; i < records.length; i++) {
      const r = records[i]!;
      const el = r.target.nodeType === 1 ? (r.target as Element) : r.target.parentElement;
      if (el && (!h || (el !== h && !h.contains(el)))) {
        const attr = r.type === 'attributes';
        const k = log.findIndex((m) => m.el === el && m.attr === attr);
        const old = k >= 0 ? log[k]! : null;
        if (!old) {
          log.push({ at: now, first: now, n: 1, el, attr });
          if (log.length > 80) log.shift();
        } else if (now !== old.at) {
          if (now - old.at > 10000) {
            old.first = now;
            old.n = 1;
          } else if (now - old.at >= 200) old.n++;
          old.at = now;
        }
      }
      if (r.addedNodes.length > 0) {
        for (let j = 0; j < r.addedNodes.length; j++) {
          const n = r.addedNodes[j]!;
          if (n.nodeType !== 1) continue;
          const e = n as Element;
          if (e.tagName === 'IFRAME') hookFrame(e as HTMLIFrameElement);
          else if (e.firstElementChild && e.tagName !== 'SVG') e.querySelectorAll('iframe').forEach(hookFrame);
        }
      }
    }
  });
  obs.observe(document.documentElement, opts);
  document.querySelectorAll('iframe').forEach(hookFrame);
  w.__wbAiObs = obs;
}

export interface AiDrawPayload {
  label: string;
  texts: string[];
  classes: string[];
  /** CSS selectors of rules the edit changed (most precise for style edits). */
  selectors?: string[];
  /** Only use mutations newer than this (ms epoch). */
  since: number;
  /** "edit" steps get a frame; others only move the pointer label. */
  frame: boolean;
  /** Show nothing at all when the change can't be located (no parked pointer). */
  onlyIfFound?: boolean;
  /** An intermediate try: when nothing is found yet, leave the pointer exactly as it is. */
  keepOnMiss?: boolean;
  /** Early try: only places that provably belong to the edit, no unrelated page change. */
  strict?: boolean;
}

export function AI_DRAW_FN(p: AiDrawPayload): { found: boolean; how: string; rect?: { x: number; y: number; w: number; h: number } } {
  const d = document;
  const ID = '__wb_ai_host';
  let host = d.getElementById(ID);
  if (!host) {
    host = d.createElement('div');
    host.id = ID;
    host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host{all:initial}
      .frame{position:absolute;border:2px dashed #c4b5fd;border-radius:8px;background:rgba(167,139,250,.12);
        box-shadow:0 0 0 1px rgba(0,0,0,.25),0 0 0 3px rgba(124,58,237,.35),0 0 22px rgba(167,139,250,.55);opacity:0;
        transition:left .45s cubic-bezier(.2,.8,.2,1),top .45s cubic-bezier(.2,.8,.2,1),width .45s cubic-bezier(.2,.8,.2,1),height .45s cubic-bezier(.2,.8,.2,1)}
      .frame.on{animation:wbAiFrame 10s ease-in forwards}
      @keyframes wbAiFrame{0%{opacity:0}3%{opacity:1}55%{opacity:1}100%{opacity:.4}}
      .cur{position:absolute;width:22px;height:22px;opacity:0;transition:left .6s cubic-bezier(.2,.8,.2,1),top .6s cubic-bezier(.2,.8,.2,1),opacity .3s;filter:drop-shadow(0 2px 4px rgba(0,0,0,.45))}
      .cur.on{opacity:1}
      .tag{position:absolute;left:18px;top:18px;white-space:nowrap;font:600 11px/1.2 system-ui,Segoe UI,sans-serif;color:#fff;
        background:#7c3aed;padding:3px 7px;border-radius:6px;max-width:320px;overflow:hidden;text-overflow:ellipsis}
      .edge{position:fixed;right:10px;font:600 11px system-ui,Segoe UI,sans-serif;color:#fff;background:#7c3aed;padding:4px 8px;border-radius:999px;opacity:0;transition:opacity .3s}
      .edge.on{opacity:1}
    </style>
    <div class="frame"></div>
    <div class="cur"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7.5 19 2.6-7.9L21 10.5z" fill="#7c3aed" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><div class="tag"></div></div>
    <div class="edge"></div>`;
    d.documentElement.appendChild(host);
  }
  const root = host.shadowRoot!;
  const frame = root.querySelector('.frame') as HTMLElement;
  const cur = root.querySelector('.cur') as HTMLElement;
  const tag = root.querySelector('.tag') as HTMLElement;
  const edge = root.querySelector('.edge') as HTMLElement;
  host.style.visibility = 'visible';

  // Box of an element in TOP-page viewport coordinates (adds the offsets of same-origin iframes).
  const visible = (el: Element): DOMRect | null => {
    let r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return null;
    const view = el.ownerDocument.defaultView ?? window;
    const cs = view.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return null;
    let win: Window | null = view;
    while (win && win !== window) {
      const fe = win.frameElement as Element | null;
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      r = new DOMRect(r.left + fr.left, r.top + fr.top, r.width, r.height);
      win = win.parent;
    }
    return r;
  };
  // This document plus every same-origin iframe document.
  const docs: Document[] = [d];
  for (let i = 0; i < docs.length && docs.length < 12; i++) {
    docs[i]!.querySelectorAll('iframe').forEach((f) => {
      try {
        const fd = (f as HTMLIFrameElement).contentDocument;
        if (fd?.body) docs.push(fd);
      } catch {
        /* cross-origin */
      }
    });
  }
  const vw = innerWidth;
  const vh = innerHeight;
  const tooBig = (r: DOMRect) => r.width * r.height > vw * vh * 0.7;

  let target: DOMRect | null = null;
  let how = 'none';

  // 0. CSS rules the edit changed → union of the (first few) visible matching elements.
  if (p.selectors?.length) {
    for (const sel of p.selectors) {
      let box: { l: number; t: number; r: number; b: number } | null = null;
      for (const doc of docs) {
        let els: Element[] = [];
        try {
          els = Array.from(doc.querySelectorAll(sel)).slice(0, 6);
        } catch {
          els = [];
        }
        for (const el of els) {
          if (host.contains(el)) continue;
          const r = visible(el);
          if (!r || tooBig(r)) continue;
          box = box
            ? { l: Math.min(box.l, r.left), t: Math.min(box.t, r.top), r: Math.max(box.r, r.right), b: Math.max(box.b, r.bottom) }
            : { l: r.left, t: r.top, r: r.right, b: r.bottom };
        }
        if (box) break;
      }
      if (box && (box.r - box.l) * (box.b - box.t) <= vw * vh * 0.7) {
        target = new DOMRect(box.l, box.t, box.r - box.l, box.b - box.t);
        how = 'css';
        break;
      }
    }
  }
  // 1. Recent mutations (HMR) → union of the changed elements' boxes.
  //    Elements that keep changing by themselves (clock, ticker, animation) are not the edit.
  const log = ((window as unknown as { __wbAiMut?: AiMutation[] }).__wbAiMut ?? []).filter(
    (m) => m.at >= p.since && m.el.isConnected && !(m.n >= 4 && m.at - m.first > 800 && (m.at - m.first) / (m.n - 1) < 2500)
  );
  const fromMutations = (attr: boolean): DOMRect | null => {
    let box: { l: number; t: number; r: number; b: number } | null = null;
    for (const m of log) {
      if (m.attr !== attr) continue;
      const r = visible(m.el);
      if (!r || tooBig(r)) continue;
      box = box
        ? { l: Math.min(box.l, r.left), t: Math.min(box.t, r.top), r: Math.max(box.r, r.right), b: Math.max(box.b, r.bottom) }
        : { l: r.left, t: r.top, r: r.right, b: r.bottom };
    }
    return box && (box.r - box.l) * (box.b - box.t) <= vw * vh * 0.7 ? new DOMRect(box.l, box.t, box.r - box.l, box.b - box.t) : null;
  };
  //    The edit's own text is the better proof, so with known texts this waits for step 2.
  const named = p.texts.length > 0 || p.classes.length > 0;
  if (!target && !named && (target = fromMutations(false))) how = 'mutation';
  // 'text' may still be the old page; inside an element that just changed it is the edit itself.
  const changed = log.filter((m) => !m.attr).map((m) => m.el);
  // 2. Visible text containing a fragment of the edit: per fragment the smallest matching element;
  //    several fragments (e.g. a new card's title + price) → their closest common container.
  if (!target && p.texts.length) {
    const bestOf = new Map<string, { el: Element; r: DOMRect; area: number; hot: boolean }>();
    let seen = 0;
    for (const doc of docs) {
      if (!doc.body) continue;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      while ((n = walker.nextNode()) && seen < 20000) {
        seen++;
        const t = (n.nodeValue ?? '').trim();
        if (t.length < 3) continue;
        const tl = t.toLowerCase();
        const hits = p.texts.filter((f) => tl.includes(f));
        if (!hits.length) continue;
        const el = n.parentElement;
        if (!el || host.contains(el)) continue;
        const r = visible(el);
        if (!r) continue;
        const area = r.width * r.height;
        const hot = changed.some((c) => c.contains(el));
        for (const f of hits) {
          const cur = bestOf.get(f);
          if (!cur || (hot !== cur.hot ? hot : area < cur.area)) bestOf.set(f, { el, r, area, hot });
        }
      }
    }
    const els = [...new Set([...bestOf.values()].map((b) => b.el))];
    if (els.length === 1) {
      target = bestOf.values().next().value!.r;
    } else if (els.length > 1) {
      let common: Element | null = els[0]!;
      while (common && !els.every((e) => common!.contains(e))) common = common.parentElement;
      const cr = common ? visible(common) : null;
      const sum = [...bestOf.values()].reduce((a, b) => a + b.area, 0);
      if (cr && !tooBig(cr) && cr.width * cr.height <= Math.max(sum * 8, 40000)) target = cr;
      else {
        // Unrelated places: the first fragment's element (the edit's most specific text).
        const first = p.texts.map((f) => bestOf.get(f)).find(Boolean);
        target = first ? first.r : null;
      }
    }
    if (target) how = [...bestOf.values()].some((b) => b.hot) ? 'mutation' : 'text';
  }
  // 3. Class names the edit introduced: the rarest one wins. A class that is all over the page
  //    (`flex`, `items-center`) says nothing about the place, so it is not used at all.
  if (!target && p.classes.length) {
    let fewest = 9;
    for (const c of p.classes) {
      const els: Element[] = [];
      for (const doc of docs) {
        try {
          els.push(...Array.from(doc.querySelectorAll(`.${CSS.escape(c)}`)).filter((e) => !host.contains(e)));
        } catch {
          /* not a valid class name */
        }
      }
      if (!els.length || els.length >= fewest) continue;
      const r = els.map(visible).find((x) => x && !tooBig(x));
      if (!r) continue;
      target = r;
      fewest = els.length;
      how = 'class';
    }
  }
  // 4. Last resort: whatever changed on the page since the edit (logic edits, utility classes).
  if (!target && !(p.strict && named) && (target = fromMutations(false) ?? fromMutations(true))) how = 'mutation';

  if (!target && p.keepOnMiss) return { found: false, how };

  tag.textContent = p.label;
  // Hide the tag when empty so pointer-only edit mode shows literally just the cursor.
  tag.style.display = p.label ? 'block' : 'none';
  const sx = scrollX;
  const sy = scrollY;
  if (!target) {
    // Not locatable (e.g. logic change / test run): park the pointer at the top right (only if label is set).
    if (!p.label || p.onlyIfFound) {
      // Never leave the pointer at an old, now meaningless spot.
      cur.classList.remove('on');
      frame.classList.remove('on');
      edge.classList.remove('on');
      return { found: false, how };
    }
    cur.style.left = `${sx + vw - 260}px`;
    cur.style.top = `${sy + 12}px`;
    cur.classList.add('on');
    frame.classList.remove('on');
    edge.classList.remove('on');
    return { found: false, how };
  }
  const pad = 6;
  if (p.frame) {
    // Restart the CSS animation: fully visible for ~5 s, then dims (no JS timers).
    frame.classList.remove('on');
    void frame.offsetWidth;
    // Clamped to the viewport width: a full-width element must not create a horizontal scrollbar.
    const fl = Math.max(1, target.left - pad);
    const fr = Math.min(vw - 6, target.right + pad); // incl. 2px border each side
    frame.style.left = `${sx + fl}px`;
    frame.style.top = `${sy + target.top - pad}px`;
    frame.style.width = `${Math.max(8, fr - fl)}px`;
    frame.style.height = `${target.height + pad * 2}px`;
    frame.classList.add('on');
  } else {
    frame.classList.remove('on');
  }
  const cx = Math.min(target.left + Math.min(target.width * 0.6, 160), vw - 26);
  cur.style.left = `${sx + cx}px`;
  cur.style.top = `${sy + target.top + Math.min(target.height * 0.6, 40)}px`;
  cur.classList.add('on');
  // Label flips to the left of the pointer near the right edge (never overflows the page).
  if (p.label) tag.style.left = cx + 18 + tag.offsetWidth > vw - 4 ? `${-tag.offsetWidth - 4}px` : '18px';
  const off = target.bottom < 0 ? 'oben' : target.top > vh ? 'unten' : '';
  if (off) {
    edge.textContent = off === 'unten' ? '↓ KI arbeitet weiter unten' : '↑ KI arbeitet weiter oben';
    edge.style.top = off === 'unten' ? `${vh - 34}px` : '10px';
    edge.classList.add('on');
  } else {
    edge.classList.remove('on');
  }
  return { found: true, how, rect: { x: Math.round(target.left), y: Math.round(target.top), w: Math.round(target.width), h: Math.round(target.height) } };
}

export const AI_CLEAR_SCRIPT = `(() => { for (const id of ['__wb_ai_host', '__wb_ai_ctl']) { const h = document.getElementById(id); if (h) h.remove(); } return true; })()`;
/** Hides both AI layers for a screenshot; true if anything was shown (then AI_SHOW_SCRIPT restores it). */
export const AI_HIDE_SCRIPT = `(() => { let any = false; for (const id of ['__wb_ai_host', '__wb_ai_ctl']) { const h = document.getElementById(id); if (h && h.style.visibility !== 'hidden') { h.style.visibility = 'hidden'; h.dataset.wbHidden = '1'; any = true; } } return any; })()`;
export const AI_SHOW_SCRIPT = `(() => { for (const id of ['__wb_ai_host', '__wb_ai_ctl']) { const h = document.getElementById(id); if (h && h.dataset.wbHidden) { h.style.visibility = 'visible'; delete h.dataset.wbHidden; } } return true; })()`;

/*
 * "KI steuert die Vorschau" – the AI's own mouse pointer, shown like Claude's desktop control while
 * the AI clicks, types, scrolls or looks at the preview through the Workbench MCP tools:
 * an orange glow around the page, a status pill at the top and a named pointer that glides to the
 * target before the real input event is sent (click ripple, drag trail for swipes).
 * Runs inside the preview page, pure DOM/CSS (one shadow root, pointer-events: none) – no tokens.
 */
export interface AiPointerPayload {
  action: 'click' | 'type' | 'scroll' | 'swipe' | 'key' | 'navigate' | 'look';
  /** Viewport CSS px (missing = keep the pointer where it is). */
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  /** Status text, e.g. "Tippt „Hallo“". The target element is added for clicks. */
  label: string;
  /** Glide duration in ms (0 = jump). */
  moveMs?: number;
}

export function AI_POINTER_FN(p: AiPointerPayload): Promise<{ target: string | null }> {
  const d = document;
  const w = window as unknown as { __wbCtl?: { x: number; y: number; hideTimer?: number } };
  const ID = '__wb_ai_ctl';
  const ORANGE = '#d97757';
  let host = d.getElementById(ID);
  if (!host) {
    host = d.createElement('div');
    host.id = ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host{all:initial}
      .glow{position:fixed;inset:0;border-radius:2px;opacity:0;transition:opacity .35s ease;
        box-shadow:inset 0 0 0 2px ${ORANGE},inset 0 0 26px rgba(217,119,87,.55);animation:wbGlow 2.4s ease-in-out infinite}
      .on .glow{opacity:1}
      @keyframes wbGlow{0%,100%{box-shadow:inset 0 0 0 2px ${ORANGE},inset 0 0 18px rgba(217,119,87,.40)}50%{box-shadow:inset 0 0 0 2px ${ORANGE},inset 0 0 34px rgba(217,119,87,.70)}}
      .pill{position:fixed;left:50%;top:10px;transform:translate(-50%,-6px);display:flex;align-items:center;gap:7px;max-width:min(560px,90vw);
        padding:5px 12px 5px 9px;border-radius:999px;background:rgba(24,24,27,.92);color:#fafafa;border:1px solid rgba(217,119,87,.55);
        font:600 12px/1.25 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 6px 22px rgba(0,0,0,.35);opacity:0;transition:opacity .25s,transform .25s}
      .on .pill{opacity:1;transform:translate(-50%,0)}
      .pill i{width:8px;height:8px;border-radius:50%;background:${ORANGE};flex:none;animation:wbDot 1.1s ease-in-out infinite}
      @keyframes wbDot{0%,100%{opacity:1}50%{opacity:.35}}
      .pill span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .cur{position:fixed;left:0;top:0;width:26px;height:26px;opacity:0;transition:opacity .25s;will-change:transform;
        filter:drop-shadow(0 2px 5px rgba(0,0,0,.45))}
      .on .cur{opacity:1}
      .name{position:absolute;left:20px;top:20px;padding:2px 7px;border-radius:7px;background:${ORANGE};color:#fff;
        font:700 10.5px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;white-space:nowrap}
      .cur.press svg{transform:scale(.86);transform-origin:3px 2px}
      .cur svg{transition:transform .12s}
      .ripple{position:fixed;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;border:2px solid ${ORANGE};
        background:rgba(217,119,87,.25);animation:wbRipple .55s ease-out forwards}
      @keyframes wbRipple{from{transform:scale(.4);opacity:1}to{transform:scale(3.4);opacity:0}}
      .trail{position:fixed;height:3px;border-radius:3px;background:linear-gradient(90deg,rgba(217,119,87,0),${ORANGE});
        transform-origin:0 50%;animation:wbTrail .7s ease-out forwards}
      @keyframes wbTrail{from{opacity:.9}to{opacity:0}}
    </style>
    <div class="wrap"><div class="glow"></div><div class="pill"><i></i><span></span></div>
    <div class="cur"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M3 2l7.5 19 2.6-7.9L21 10.5z" fill="${ORANGE}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><div class="name">KI</div></div></div>`;
    d.documentElement.appendChild(host);
  }
  host.style.visibility = 'visible';
  delete host.dataset.wbHidden;
  const root = host.shadowRoot!;
  const wrap = root.querySelector('.wrap') as HTMLElement;
  const cur = root.querySelector('.cur') as HTMLElement;
  const pillText = root.querySelector('.pill span') as HTMLElement;
  const state = (w.__wbCtl ??= { x: innerWidth * 0.62, y: innerHeight * 0.72 });
  if (state.hideTimer) clearTimeout(state.hideTimer);

  const clampX = (v: number) => Math.max(2, Math.min(innerWidth - 4, v));
  const clampY = (v: number) => Math.max(2, Math.min(innerHeight - 4, v));
  let target: string | null = null;
  if (typeof p.x === 'number' && typeof p.y === 'number' && p.action === 'click') {
    const el = d.elementFromPoint(p.x, p.y) as HTMLElement | null;
    if (el && !host.contains(el)) {
      const named = el.closest('button,a,[role="button"],input,textarea,select,label,[aria-label]') as HTMLElement | null;
      const e = named ?? el;
      const txt = (e.getAttribute('aria-label') || (e as HTMLInputElement).placeholder || e.innerText || '').replace(/\s+/g, ' ').trim();
      target = txt ? `„${txt.length > 36 ? txt.slice(0, 35) + '…' : txt}“` : `<${e.tagName.toLowerCase()}>`;
    }
  }
  pillText.textContent = `KI steuert die Vorschau · ${p.label}${target ? ' ' + target : ''}`;

  const place = (x: number, y: number, ms: number) => {
    cur.style.transition = `opacity .25s, transform ${ms}ms cubic-bezier(.3,.7,.2,1)`;
    cur.style.transform = `translate(${x - 3}px, ${y - 2}px)`;
    state.x = x;
    state.y = y;
  };
  const wasOn = wrap.classList.contains('on');
  if (!wasOn) place(state.x, state.y, 0);
  void cur.offsetWidth;
  wrap.classList.add('on');

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const run = async () => {
    const move = p.moveMs ?? 420;
    if (typeof p.x === 'number' && typeof p.y === 'number') {
      const x = clampX(p.x);
      const y = clampY(p.y);
      const dist = Math.hypot(x - state.x, y - state.y);
      const ms = dist < 2 ? 0 : Math.round(Math.min(move, 160 + dist * 0.6));
      place(x, y, ms);
      if (ms) await sleep(ms + 30);
      if (p.action === 'click' || p.action === 'type') {
        cur.classList.add('press');
        const rip = d.createElement('div');
        rip.className = 'ripple';
        rip.style.left = `${x}px`;
        rip.style.top = `${y}px`;
        root.appendChild(rip);
        setTimeout(() => rip.remove(), 600);
        setTimeout(() => cur.classList.remove('press'), 140);
      }
      if (p.action === 'swipe' && typeof p.endX === 'number' && typeof p.endY === 'number') {
        const ex = clampX(p.endX);
        const ey = clampY(p.endY);
        const trail = d.createElement('div');
        trail.className = 'trail';
        trail.style.left = `${x}px`;
        trail.style.top = `${y}px`;
        trail.style.width = `${Math.hypot(ex - x, ey - y)}px`;
        trail.style.transform = `rotate(${Math.atan2(ey - y, ex - x)}rad)`;
        root.appendChild(trail);
        setTimeout(() => trail.remove(), 750);
        place(ex, ey, 320);
        await sleep(340);
      }
    }
    // Glow + pill stay while the AI keeps working; fade 4 s after its last action.
    state.hideTimer = setTimeout(() => wrap.classList.remove('on'), 4000) as unknown as number;
    return { target };
  };
  return run();
}

/**
 * Pulls locatable fragments out of an edit: string literals and JSX text (for text search) and
 * class names (for selector search). Only lines the AI ADDED count.
 */
export function editFragments(added: string): { texts: string[]; classes: string[] } {
  const texts = new Set<string>();
  const classes = new Set<string>();
  const lines = added.split(/\r?\n/).slice(0, 200);
  for (const line of lines) {
    for (const m of line.matchAll(/>([^<>{}]{4,80})</g)) texts.add(m[1]!.trim());
    for (const m of line.matchAll(/(["'`])((?:(?!\1).){4,80})\1/g)) {
      const v = m[2]!.trim();
      if (/^(?:[\w-]+\s+){0,12}[\w-]+$/.test(v) && /-/.test(v)) {
        for (const c of v.split(/\s+/)) if (c.length > 2 && !/[:[\]/]/.test(c)) classes.add(c);
      }
      if (/[A-Za-zÄÖÜäöüß]{3,}/.test(v) && !/^[./@]|\.(tsx?|jsx?|css|svg|png)$|^https?:/.test(v)) texts.add(v);
    }
    // Plain text lines inside JSX/HTML (no code characters).
    const plain = line.trim();
    if (plain.length >= 4 && plain.length <= 80 && !/[{}();=<>]/.test(plain) && /[A-Za-zÄÖÜäöüß]{3,}\s/.test(plain)) texts.add(plain);
  }
  const cleanTexts = [...texts]
    .map((t) => t.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter((t) => t.length >= 4 && !/^(use |import |export |return |const |let |function )/.test(t))
    .sort((a, b) => b.length - a.length)
    .slice(0, 8);
  return { texts: cleanTexts, classes: [...classes].slice(0, 8) };
}

const STYLE_FILE = /\.(css|scss|sass|less|styl|pcss)$/i;

/**
 * CSS selectors whose rules an edit touched (style files only). With a unified diff the enclosing
 * rule is found through the context lines, so a changed declaration inside a multi-line rule
 * still points at its selector. Returned selectors are checked with querySelector in the page.
 */
export function cssSelectorsOfEdit(file: string, text: string, isDiff: boolean): string[] {
  if (!STYLE_FILE.test(file)) return [];
  const out = new Set<string>();
  const stack: string[] = [];
  let pending = '';
  for (const raw of text.split(/\r?\n/).slice(0, 600)) {
    if (isDiff && (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('@@'))) continue;
    const mark = isDiff ? raw[0] : '+';
    if (mark === '-') continue;
    const line = isDiff ? raw.slice(1) : raw;
    const added = mark === '+';
    // Walk the line: "sel{decl}" on one line, or opening / closing braces of multi-line rules.
    let rest = line;
    let touched = false;
    let m: RegExpMatchArray | null;
    while ((m = rest.match(/^([^{}]*)([{}])/))) {
      const before = m[1]!.trim();
      if (m[2] === '{') {
        // Selector lists may span several lines ("a,\n b {").
        stack.push(`${pending} ${before}`.trim());
        pending = '';
        if (added) touched = true;
      } else {
        if (added && (before || touched) && stack.length) out.add(stack[stack.length - 1]!);
        stack.pop();
        touched = false;
        pending = '';
      }
      rest = rest.slice(m[0].length);
    }
    const tail = rest.trim();
    if (/[;]/.test(tail) || !tail) pending = '';
    else if (/,$/.test(tail) || !stack.length) pending = `${pending} ${tail}`.trim();
    if (added && (rest.trim() || touched) && stack.length) out.add(stack[stack.length - 1]!);
  }
  const sels: string[] = [];
  for (const group of out) {
    if (!group || group.startsWith('@') || /^(from|to|\d+%)$/i.test(group)) continue;
    for (const one of group.split(',')) {
      const sel = one.trim().replace(/::?(before|after|hover|focus|active|focus-visible|focus-within|placeholder)\b(\(.*?\))?/g, '').trim();
      if (sel && sel.length < 120 && !/^(html|body|:root|\*)$/i.test(sel)) sels.push(sel);
    }
  }
  return [...new Set(sels)].slice(0, 8);
}

/**
 * className strings of an edit as one combined selector ("a b c" → ".a.b.c"): together even
 * everyday utility classes usually describe exactly one element.
 */
export function classSelectorsOfEdit(added: string): string[] {
  const out = new Set<string>();
  for (const m of added.slice(0, 40_000).matchAll(/\bclass(?:Name)?\s*=\s*\{?\s*(["'`])([^"'`$\n]{3,400})\1/g)) {
    const names = m[2]!.trim().split(/\s+/).filter((c) => /^-?[A-Za-z_!@][^\s"'`{}<>\\]*$/.test(c));
    if (names.length < 2) continue;
    out.add(names.slice(0, 30).map((c) => `.${c.replace(/[^\w-]/g, '\\$&')}`).join(''));
    if (out.size >= 4) break;
  }
  return [...out];
}

/** All locating hints of one edit: texts, ".class" names and "css:<selector>" rules. */
export function stepFragments(file: string, added: string, diff?: string): string[] {
  const f = editFragments(added);
  const sels = STYLE_FILE.test(file) ? cssSelectorsOfEdit(file, diff ?? added, !!diff) : classSelectorsOfEdit(added);
  let texts = f.texts;
  if (diff) {
    // A rewritten line repeats its unchanged texts: point only at what is really new.
    const old = new Set(editFragments(removedLinesOfDiff(diff)).texts);
    const fresh = texts.filter((t) => !old.has(t));
    if (fresh.length) texts = fresh;
  }
  return [...sels.map((x) => `css:${x}`), ...texts, ...f.classes.map((c) => `.${c}`)];
}

/** "-" lines of a unified diff (without the --- header). */
export function removedLinesOfDiff(diff: string): string {
  return diff
    .split(/\r?\n/)
    .filter((l) => l.startsWith('-') && !l.startsWith('---'))
    .map((l) => l.slice(1))
    .join('\n');
}

/** "+" lines of a unified diff (without the +++ header). */
export function addedLinesOfDiff(diff: string): string {
  return diff
    .split(/\r?\n/)
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1))
    .join('\n');
}
