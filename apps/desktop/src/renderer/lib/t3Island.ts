/** Scripts for T3's route islands (settings, usage …), see T3EmbedPanel. Plain strings, run inside T3's page. */

export const ISLAND_OPEN = '__wb_island_open__';
export const ISLAND_CLOSING = '__wb_island_closing__';
export const ISLAND_CLOSED = '__wb_island_closed__';
export const ISLAND_ROUTE = '__wb_island_route__';
export const ISLAND_ESC = '__wb_island_esc__';
export const ISLAND_HINT = '__wb_island_hint__';
/** A closed island view is kept this long (reopening is instant), then its memory (a whole second T3 page) is freed. */
export const ISLAND_KEEP_MS = 3 * 60_000;

/** Chat view: route modals stay invisible; report them and go back to where the chat was. */
export const CHAT_GUARD_JS = `(() => {
  if (window.__wbIslandGuard) return;
  window.__wbIslandGuard = true;
  const st = document.createElement('style');
  // Portal (backdrop + viewport) and popup. Never nest :has() – an invalid selector drops the whole rule.
  st.textContent = ':has(> * > [data-app-modal]),[data-app-modal]{display:none!important}';
  (document.head || document.documentElement).appendChild(st);
  let prev = location.href;
  let prevLen = history.length;
  let open = false;
  let raf = 0;
  // Put the chat back exactly where it was (also when T3 replaced that history entry with the modal route).
  const restore = (back) => {
    history.replaceState(null, '', back);
    dispatchEvent(new PopStateEvent('popstate', { state: null }));
  };
  const check = () => {
    raf = 0;
    const modal = document.querySelector('[data-app-modal]');
    if (modal && !open) {
      open = true;
      const target = location.href;
      const back = prev;
      console.log('${ISLAND_ROUTE}' + target);
      if (target === back) {
        restore('/');
      } else if (history.length > prevLen) {
        // Modal route was pushed: step back, so no extra history entry stays behind.
        history.back();
        setTimeout(() => { if (location.href !== back) restore(back); }, 250);
      } else {
        restore(back);
      }
    } else if (!modal) {
      open = false;
      // Only real chat routes count as "where the chat was" (a route modal mounts a moment after its URL).
      if (!/^\\/(settings|usage)(\\/|$)/.test(location.pathname)) {
        prev = location.href;
        prevLen = history.length;
      }
    }
  };
  new MutationObserver(() => { if (!raf) { raf = 1; queueMicrotask(check); } })
    .observe(document.documentElement, { childList: true, subtree: true });
  // Pointer or keyboard focus on "Settings"/"Usage": the click follows in a moment – load the island view now.
  let hinted = 0;
  const hint = (e) => {
    const el = e.target instanceof Element ? e.target.closest('a,button,[role=menuitem]') : null;
    if (!el || Date.now() - hinted < 5000) return;
    const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
    if (!/^\\/(settings|usage)/.test(el.getAttribute('href') || '') && !(name.length < 40 && /settings|einstellungen|usage|nutzung|verbrauch/i.test(name))) return;
    hinted = Date.now();
    console.log('${ISLAND_HINT}');
  };
  addEventListener('pointerover', hint, { capture: true, passive: true });
  addEventListener('focusin', hint, true);
  // Esc while the chat still has focus closes an open island too.
  addEventListener('keydown', (e) => { if (e.key === 'Escape') console.log('${ISLAND_ESC}'); }, true);
  check();
})();`;

/** Island view: transparent page, only T3's route modal is visible; reports open/closed. */
export const ISLAND_HOST_JS = `(() => {
  if (window.__wbIslandHost) return;
  window.__wbIslandHost = true;
  const st = document.createElement('style');
  st.textContent = [
    'html,body{background:transparent!important}',
    'body>:not(:has([data-app-modal])):not(script):not(style){visibility:hidden!important}',
    ':has(> * > [data-app-modal]) > :not(:has(> [data-app-modal])){display:none!important}',
  ].join('\\n');
  (document.head || document.documentElement).appendChild(st);
  // open: modal mounted and not exiting. mounted: still in the DOM (T3's exit animation must finish while visible).
  let open = false;
  let mounted = false;
  let raf = 0;
  const check = () => {
    raf = 0;
    const el = document.querySelector('[data-app-modal]');
    const o = Boolean(el && !el.hasAttribute('data-closed') && !el.hasAttribute('data-ending-style'));
    if (o !== open) {
      open = o;
      console.log(o ? '${ISLAND_OPEN}' : '${ISLAND_CLOSING}');
    }
    if (Boolean(el) !== mounted) {
      mounted = Boolean(el);
      if (!mounted) console.log('${ISLAND_CLOSED}');
    }
  };
  // Host asks again after navigating (a modal opened while unwanted stays mounted and would not report twice).
  window.__wbIslandReport = () => { check(); if (open) console.log('${ISLAND_OPEN}'); };
  new MutationObserver(() => { if (!raf) { raf = 1; queueMicrotask(check); } })
    .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-closed', 'data-ending-style'] });
  check();
})();`;

/** Island view: go to a route modal. Waits for a modal still in its exit animation (T3 navigates back after it). */
export const navigateJs = (url: string) => `(() => {
  const u = ${JSON.stringify(url)};
  window.__wbPrewarmCancel = true;
  let tries = 0;
  const go = () => {
    if (document.querySelector('[data-app-modal][data-closed],[data-app-modal][data-ending-style]') && tries++ < 40) {
      setTimeout(go, 25);
      return;
    }
    if (location.href !== u) {
      history.pushState(null, '', u);
      dispatchEvent(new PopStateEvent('popstate', { state: null }));
    }
    setTimeout(() => window.__wbIslandReport && window.__wbIslandReport(), 0);
  };
  go();
})();`;

/** Island view, idle: open each route modal once (code + data load), then go back. Stops as soon as the user opens one. */
export const PREWARM_JS = `(() => {
  if (window.__wbPrewarmed) return;
  window.__wbPrewarmed = true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const go = (p) => {
    history.pushState(null, '', p);
    dispatchEvent(new PopStateEvent('popstate', { state: null }));
  };
  (async () => {
    const home = location.pathname + location.search;
    for (const r of ['/usage', '/settings/general']) {
      if (window.__wbPrewarmCancel) return;
      go(r);
      for (let t = 0; t < 120 && !document.querySelector('[data-app-modal]'); t++) await wait(50);
      await wait(1500);
    }
    if (!window.__wbPrewarmCancel) go(home);
  })();
})();`;
