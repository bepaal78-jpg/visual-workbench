import type { ReactNode } from 'react';

/** Inline: [label](url), bare https:// URLs, **bold**, *italic*, `code`, ~~strike~~. */
function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\[[^\]]+\]\(https?:\/\/(?:[^\s()]|\([^\s()]*\))+\)|https?:\/\/[^\s<>"')]+|\*\*[^*]+\*\*|`[^`]+`|~~[^~]+~~|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = `${keyBase}-${i++}`;
    if (t.startsWith('[')) {
      const md = /^\[([^\]]+)\]\((https?:\/\/\S+)\)$/.exec(t);
      if (md) {
        out.push(
          <a
            key={k}
            href={md[2]}
            target="_blank"
            rel="noopener noreferrer"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="underline decoration-current/45 underline-offset-2 hover:decoration-current"
          >
            {md[1]}
          </a>,
        );
      } else {
        out.push(t);
      }
    } else if (/^https?:\/\//i.test(t)) {
      out.push(
        <a
          key={k}
          href={t}
          target="_blank"
          rel="noopener noreferrer"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="underline decoration-current/45 underline-offset-2 hover:decoration-current"
        >
          {t.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '')}
        </a>,
      );
    } else if (t.startsWith('**')) out.push(<strong key={k} className="font-semibold">{t.slice(2, -2)}</strong>);
    else if (t.startsWith('`')) out.push(<code key={k} className="rounded bg-black/30 px-1 font-mono text-[0.88em]">{t.slice(1, -1)}</code>);
    else if (t.startsWith('~~')) out.push(<s key={k} className="opacity-70">{t.slice(2, -2)}</s>);
    else out.push(<em key={k}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const isTableRow = (l: string): boolean => /^\s*\|.*\|\s*$/.test(l);
const isTableSep = (l: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const cells = (l: string): string[] =>
  l
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

/**
 * Markdown-lite for whiteboard cards: headings, bullets, numbered lists, [ ] / [x] tasks, tables,
 * --- rules and inline formatting. `onToggleTask(lineIndex)` makes checkboxes clickable.
 */
export function MarkdownLite({ text, onToggleTask }: { text: string; onToggleTask?: (line: number) => void }) {
  const lines = text.split('\n');
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const key = `l${i}`;
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const head = cells(line);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && isTableRow(lines[j]!)) rows.push(cells(lines[j++]!));
      blocks.push(
        <div key={key} className="my-1 max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-[0.92em]">
          <thead>
            <tr>
              {head.map((c, ci) => (
                <th key={ci} className="border-b border-current/25 px-1.5 py-0.5 text-left font-semibold">
                  {inline(c, `${key}h${ci}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={ri}>
                {r.map((c, ci) => (
                  <td key={ci} className="border-b border-current/10 px-1.5 py-0.5 align-top">
                    {inline(c, `${key}r${ri}c${ci}`)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        </div>,
      );
      i = j - 1;
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      blocks.push(
        <div key={key} className={level === 1 ? 'mb-1 text-[1.35em] leading-tight font-semibold' : level === 2 ? 'mb-0.5 text-[1.15em] leading-snug font-semibold' : 'text-[1.02em] font-semibold'}>
          {inline(h[2]!, key)}
        </div>,
      );
      continue;
    }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      blocks.push(<hr key={key} className="my-1.5 border-current/20" />);
      continue;
    }
    const task = /^(\s*)[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
    if (task) {
      const done = task[2] !== ' ';
      blocks.push(
        <div key={key} className="flex items-start gap-1.5" style={{ paddingLeft: `${Math.min(4, task[1]!.length / 2) * 12}px` }}>
          <button
            type="button"
            data-wb-task
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleTask?.(i);
            }}
            className={`mt-[0.22em] inline-flex h-[0.95em] w-[0.95em] shrink-0 items-center justify-center rounded-[3px] border border-current/50 text-[0.7em] leading-none ${done ? 'bg-current/25' : ''}`}
          >
            {done ? '✓' : ''}
          </button>
          <span className={done ? 'line-through opacity-60' : ''}>{inline(task[3]!, key)}</span>
        </div>,
      );
      continue;
    }
    const bullet = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const ordered = /\d/.test(bullet[2]!);
      blocks.push(
        <div key={key} className="flex items-start gap-1.5" style={{ paddingLeft: `${Math.min(4, bullet[1]!.length / 2) * 12}px` }}>
          <span className="shrink-0 opacity-70">{ordered ? bullet[2] : '•'}</span>
          <span>{inline(bullet[3]!, key)}</span>
        </div>,
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      blocks.push(
        <div key={key} className="border-l-2 border-current/30 pl-2 opacity-85">
          {inline(line.replace(/^>\s?/, ''), key)}
        </div>,
      );
      continue;
    }
    blocks.push(line.trim() ? <div key={key}>{inline(line, key)}</div> : <div key={key} className="h-[0.6em]" />);
  }
  return (
    <div data-no-i18n className="contents">
      {blocks}
    </div>
  );
}

/** Toggles the "[ ]"/"[x]" of one task line. */
export function toggleTaskLine(text: string, line: number): string {
  const lines = text.split('\n');
  const l = lines[line];
  if (l === undefined) return text;
  lines[line] = l.replace(/\[( |x|X)\]/, (m) => (m === '[ ]' ? '[x]' : '[ ]'));
  return lines.join('\n');
}
