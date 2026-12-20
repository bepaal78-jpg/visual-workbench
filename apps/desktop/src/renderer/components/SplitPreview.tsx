import { useEffect, useRef, useState } from 'react';
import { RotateCw, X } from 'lucide-react';
import type { WebviewElement } from '../types/webview';
import { displayUrl, normalizeUrlInput } from '../lib/format';
import { Select } from './ui';

/** Marker the main process uses to keep split views out of MCP/annotation surfaces. */
const SPLIT_UA_MARK = ' WBSplit';

/** How many views side by side: desktop up to 4, phone up to 3. */
export function SplitSelect({ value, max, onChange }: { value: number; max: number; onChange: (n: number) => void }) {
  return (
    <Select
      value={String(value)}
      title="Split-Ansicht: mehrere Seiten nebeneinander"
      onChange={(e) => onChange(Number(e.target.value))}
      className="h-6 w-[62px] shrink-0 text-[11px]"
    >
      {Array.from({ length: max }, (_, i) => i + 1).map((n) => (
        <option key={n} value={n}>
          {n === 1 ? '1 ▭' : `${n} ▥`}
        </option>
      ))}
    </Select>
  );
}

/**
 * One extra view of the split: same login (shared partition) as the main preview, own page.
 * It is not the AI's preview surface – marking and MCP stay on the main view.
 */
export function SplitFrame({
  surface,
  initialUrl,
  userAgent,
  index,
  onClose,
}: {
  surface: 'desktop' | 'mobile';
  initialUrl: string;
  userAgent?: string;
  index: number;
  onClose: () => void;
}) {
  const ref = useRef<WebviewElement | null>(null);
  const [src] = useState(initialUrl);
  const [url, setUrl] = useState(initialUrl);
  const [input, setInput] = useState(displayUrl(initialUrl));
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const ua = `${userAgent || navigator.userAgent}${SPLIT_UA_MARK}`;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onNav = (e: Event) => setUrl((e as Event & { url: string }).url);
    const onStart = () => setLoading(true);
    const onStop = () => setLoading(false);
    el.addEventListener('did-navigate', onNav);
    el.addEventListener('did-navigate-in-page', onNav);
    el.addEventListener('did-start-loading', onStart);
    el.addEventListener('did-stop-loading', onStop);
    return () => {
      el.removeEventListener('did-navigate', onNav);
      el.removeEventListener('did-navigate-in-page', onNav);
      el.removeEventListener('did-start-loading', onStart);
      el.removeEventListener('did-stop-loading', onStop);
    };
  }, []);
  useEffect(() => {
    if (!editing) setInput(displayUrl(url));
  }, [url, editing]);

  const go = () => {
    setEditing(false);
    let next = normalizeUrlInput(input);
    if (!next) return;
    try {
      if (next.startsWith('/')) next = new URL(next, url || initialUrl).toString();
      void ref.current?.loadURL(next).catch(() => undefined);
    } catch {
      /* invalid */
    }
  };

  return (
    <>
      <webview
        ref={ref}
        data-split={`${surface}-${index}`}
        useragent={ua}
        src={src}
        partition={`persist:wb-${surface}`}
        allowpopups={'true' as unknown as boolean}
        className="h-full w-full"
      />
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center p-1 opacity-40 transition-opacity hover:opacity-100 focus-within:opacity-100">
        <form
          className="pointer-events-auto flex h-6 max-w-[90%] items-center gap-1 rounded-full bg-black/85 pr-1 pl-2 text-[11px] text-white shadow-lg"
          onSubmit={(e) => {
            e.preventDefault();
            go();
          }}
        >
          <span className="shrink-0 font-semibold text-white/60">{index + 1}</span>
          <input
            value={input}
            spellCheck={false}
            onFocus={(e) => {
              setEditing(true);
              e.currentTarget.select();
            }}
            onBlur={() => setEditing(false)}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') e.currentTarget.blur();
            }}
            className="w-[180px] min-w-0 bg-transparent font-mono text-[11px] text-white outline-none"
          />
          <button type="button" title="Neu laden" onClick={() => ref.current?.reload()} className="rounded-full p-0.5 hover:bg-white/20">
            <RotateCw size={11} className={loading ? 'animate-spin' : undefined} />
          </button>
          <button type="button" title="Diese Ansicht schließen" onClick={onClose} className="rounded-full p-0.5 hover:bg-white/20">
            <X size={11} />
          </button>
        </form>
      </div>
    </>
  );
}
