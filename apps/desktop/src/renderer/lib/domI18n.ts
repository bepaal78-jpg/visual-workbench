import { setLanguage, translateText, type UiLanguage } from '@visual-workbench/core';

/**
 * Translates the Workbench UI in place: text nodes and the attributes people read
 * (title, aria-label, placeholder, alt). Runs in a MutationObserver, so React keeps
 * rendering the German source strings and every new or changed node is translated
 * before the next paint. Switching back to German restores the originals.
 *
 * Left alone: anything inside [data-no-i18n] (user content, logs, chat text),
 * form values, editable content, <code>/<pre>.
 */
const ATTRS = ['title', 'aria-label', 'placeholder', 'alt'] as const;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'WEBVIEW', 'IFRAME', 'svg']);

/** Original (German) value per text node / element attribute, to restore and to avoid double work. */
const textOrig = new WeakMap<Text, { de: string; shown: string }>();
const attrOrig = new WeakMap<Element, Map<string, { de: string; shown: string }>>();

let lang: UiLanguage = 'en';
let observer: MutationObserver | null = null;

function skipped(el: Element | null): boolean {
  for (let n = el; n; n = n.parentElement) {
    if (SKIP_TAGS.has(n.tagName) || n.hasAttribute('data-no-i18n') || (n as HTMLElement).isContentEditable) return true;
  }
  return false;
}

function doText(node: Text): void {
  const value = node.nodeValue ?? '';
  const seen = textOrig.get(node);
  // React (or anything else) wrote a new value: that is the new source.
  const de = seen && seen.shown === value ? seen.de : value;
  if (!/\p{L}/u.test(de)) return;
  if (node.parentElement?.tagName === 'TEXTAREA' || skipped(node.parentElement)) return;
  const shown = translateText(de, lang);
  textOrig.set(node, { de, shown });
  if (shown !== value) node.nodeValue = shown;
}

function doAttr(el: Element, name: string): void {
  const value = el.getAttribute(name);
  if (value == null) return;
  let map = attrOrig.get(el);
  const seen = map?.get(name);
  const de = seen && seen.shown === value ? seen.de : value;
  if (!/\p{L}/u.test(de)) return;
  const shown = translateText(de, lang);
  if (!map) attrOrig.set(el, (map = new Map()));
  map.set(name, { de, shown });
  if (shown !== value) el.setAttribute(name, shown);
}

function walk(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) {
    doText(root as Text);
    return;
  }
  if (!(root instanceof Element) && !(root instanceof DocumentFragment)) return;
  if (root instanceof Element) {
    if (skipped(root)) return;
    for (const a of ATTRS) if (root.hasAttribute(a)) doAttr(root, a);
    if (root.tagName === 'TEXTAREA') return;
  }
  const it = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      // Text fields: translate their placeholder/title, never what the user typed.
      if (n.nodeType === Node.ELEMENT_NODE && (n as Element).tagName === 'TEXTAREA') {
        for (const a of ATTRS) if ((n as Element).hasAttribute(a)) doAttr(n as Element, a);
        return NodeFilter.FILTER_REJECT;
      }
      return n.nodeType === Node.ELEMENT_NODE &&
      (SKIP_TAGS.has((n as Element).tagName) || (n as Element).hasAttribute('data-no-i18n') || (n as HTMLElement).isContentEditable)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = it.nextNode(); n; n = it.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = n as Text;
      const value = t.nodeValue ?? '';
      if (!/\p{L}/u.test(value)) continue;
      const seen = textOrig.get(t);
      const de = seen && seen.shown === value ? seen.de : value;
      const shown = translateText(de, lang);
      textOrig.set(t, { de, shown });
      if (shown !== value) t.nodeValue = shown;
    } else {
      const el = n as Element;
      for (const a of ATTRS) if (el.hasAttribute(a)) doAttr(el, a);
    }
  }
}

function onMutations(records: MutationRecord[]): void {
  for (const r of records) {
    if (r.type === 'characterData') doText(r.target as Text);
    else if (r.type === 'attributes') {
      const el = r.target as Element;
      if (r.attributeName && !skipped(el)) doAttr(el, r.attributeName);
    } else for (const n of r.addedNodes) walk(n);
  }
}

/** Starts (or switches) the UI translation. Safe to call on every config change. */
export function applyUiLanguage(next: UiLanguage | undefined): void {
  const target: UiLanguage = next === 'de' ? 'de' : 'en';
  setLanguage(target);
  document.documentElement.lang = target;
  if (target === lang && observer) return;
  lang = target;
  if (!observer) {
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...ATTRS],
    });
  }
  // Re-render what is already on screen in the new language (German = the stored originals).
  walk(document.body);
}
