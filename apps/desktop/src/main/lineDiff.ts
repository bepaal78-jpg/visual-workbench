/** Lines of context around a change (enough to find the CSS rule a changed line belongs to). */
const CONTEXT = 40;
/** Above this many differing lines on one side the middle is reported as "all removed, all added". */
const MAX_LCS = 400;

/**
 * Small line diff (unified style, no headers): " " context, "-" removed, "+" added. Good enough to
 * tell what an edit changed; not meant to be applied. Empty when nothing changed.
 */
export function lineDiff(before: string, after: string): string {
  if (before === after) return '';
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return '';
  const out = a.slice(Math.max(0, start - CONTEXT), start).map((l) => ` ${l}`);
  const n = endA - start;
  const m = endB - start;
  if (n > MAX_LCS || m > MAX_LCS || !n || !m) {
    for (let i = start; i < endA; i++) out.push(`-${a[i]}`);
    for (let j = start; j < endB; j++) out.push(`+${b[j]}`);
  } else {
    // Longest common subsequence of the differing middle part.
    const w = m + 1;
    const len = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        len[i * w + j] = a[start + i] === b[start + j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        out.push(` ${a[start + i]}`);
        i++;
        j++;
      } else if (i < n && (j >= m || len[(i + 1) * w + j]! >= len[i * w + j + 1]!)) out.push(`-${a[start + i++]}`);
      else out.push(`+${b[start + j++]}`);
    }
  }
  for (const l of a.slice(endA, endA + 5)) out.push(` ${l}`);
  return out.join('\n');
}
