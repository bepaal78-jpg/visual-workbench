import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/*
 * Local source diff between two version folders (runs on this PC only – a remote version is
 * fetched into the local cache first). Pure Node, no external diff tool.
 */

const SKIP = new Set([
  'node_modules', '.git', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.dart_tool', '__pycache__',
  '.venv', 'venv', 'dist', 'build', 'out', 'coverage', 'secrets', '.ssh', '.aws',
]);
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 400 * 1024;
const BUILD_DIRS = /[\\/](dist|build|out|www|public_html)[\\/]?$/i;

/** The folder holding a version's SOURCE (a built `dist/` maps to its project folder). */
export function sourceRootOf(location: string, projectPath?: string | null): string {
  if (projectPath) return projectPath;
  return BUILD_DIRS.test(location) ? location.replace(BUILD_DIRS, '') : location;
}

function listFiles(root: string, sub = ''): Map<string, string> {
  const out = new Map<string, string>();
  const base = path.resolve(root, sub);
  // `sub` comes from MCP/RPC callers: never walk outside the project (../, absolute paths, other drives).
  const relToRoot = path.relative(path.resolve(root), base);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) return out;
  const walk = (dir: string, rel: string): void => {
    if (out.size >= MAX_FILES) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= MAX_FILES) return;
      if (e.name.startsWith('.env')) continue; // never ship secrets into a diff
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(path.join(dir, e.name), r);
      } else if (e.isFile()) {
        out.set(r, path.join(dir, e.name));
      }
    }
  };
  walk(base, sub.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
  return out;
}

function readText(file: string): string | null {
  try {
    if (statSync(file).size > MAX_FILE_BYTES) return null;
    const buf = readFileSync(file);
    if (buf.subarray(0, 8000).includes(0)) return null; // binary
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

/** Myers O(ND) line diff → unified hunks with 2 lines of context. */
export function unifiedDiff(aText: string, bText: string, name: string, context = 2): string[] {
  const a = aText.split(/\r?\n/);
  const b = bText.split(/\r?\n/);
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const v = new Map<number, number>([[1, 0]]);
  const trace: Map<number, number>[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    if (d > 4000) return [`--- a/${name}`, `+++ b/${name}`, '@@ (zu viele Änderungen für einen Zeilen-Diff) @@'];
  }
  // Backtrack into an edit script.
  type Op = { t: ' ' | '-' | '+'; line: string; ai: number; bi: number };
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
    const vv = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && (vv.get(k - 1) ?? -1) < (vv.get(k + 1) ?? -1)) ? k + 1 : k - 1;
    const prevX = vv.get(prevK) ?? 0;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ t: ' ', line: a[x - 1]!, ai: x - 1, bi: y - 1 });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ t: '+', line: b[y - 1]!, ai: x, bi: y - 1 });
      else ops.push({ t: '-', line: a[x - 1]!, ai: x - 1, bi: y });
    }
    x = prevX;
    y = prevY;
  }
  ops.reverse();
  const out = [`--- a/${name}`, `+++ b/${name}`];
  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.t === ' ') {
      i++;
      continue;
    }
    let start = Math.max(0, i - context);
    let end = i;
    // Extend the hunk while changes are within 2*context of each other.
    for (;;) {
      while (end < ops.length && ops[end]!.t !== ' ') end++;
      let next = end;
      while (next < ops.length && ops[next]!.t === ' ' && next - end < context * 2) next++;
      if (next < ops.length && ops[next]!.t !== ' ') end = next;
      else break;
    }
    const stop = Math.min(ops.length, end + context);
    const first = ops[start]!;
    out.push(`@@ -${first.ai + 1} +${first.bi + 1} @@`);
    for (let j = start; j < stop; j++) out.push(`${ops[j]!.t}${ops[j]!.line}`);
    i = stop;
    start = stop;
  }
  return out;
}

export interface FolderDiff {
  files: { path: string; change: 'added' | 'removed' | 'modified' }[];
  diff: string;
  truncated: boolean;
}

export function diffFolders(rootA: string, rootB: string, sub = '', maxLines = 400): FolderDiff {
  const fa = listFiles(rootA, sub);
  const fb = listFiles(rootB, sub);
  const files: FolderDiff['files'] = [];
  const lines: string[] = [];
  let truncated = false;
  const all = [...new Set([...fa.keys(), ...fb.keys()])].sort();
  for (const rel of all) {
    const pa = fa.get(rel);
    const pb = fb.get(rel);
    if (pa && !pb) {
      files.push({ path: rel, change: 'removed' });
      continue;
    }
    if (!pa && pb) {
      files.push({ path: rel, change: 'added' });
      if (lines.length < maxLines) {
        const t = readText(pb);
        if (t !== null) lines.push(`--- /dev/null`, `+++ b/${rel}`, ...t.split(/\r?\n/).slice(0, 60).map((l) => `+${l}`));
      }
      continue;
    }
    if (!pa || !pb) continue;
    let same = false;
    try {
      const sa = statSync(pa);
      const sb = statSync(pb);
      same = sa.size === sb.size && readFileSync(pa).equals(readFileSync(pb));
    } catch {
      same = false;
    }
    if (same) continue;
    files.push({ path: rel, change: 'modified' });
    if (lines.length >= maxLines) continue;
    const ta = readText(pa);
    const tb = readText(pb);
    if (ta === null || tb === null) lines.push(`Binärdatei/zu groß geändert: ${rel}`);
    else lines.push(...unifiedDiff(ta, tb, rel));
  }
  if (lines.length > maxLines) {
    truncated = true;
    lines.length = maxLines;
  }
  return { files, diff: lines.join('\n'), truncated };
}
