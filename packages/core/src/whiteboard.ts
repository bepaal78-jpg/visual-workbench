/**
 * Per-project whiteboard: notes, shapes, text, frames and connectors.
 * Shared by the desktop app (store + canvas), the RPC server and the MCP tools (the AI adds
 * overviews and flowcharts). Pure functions only – no Node / DOM APIs.
 */

export type WbNodeType = 'note' | 'shape' | 'text' | 'frame' | 'image' | 'video' | 'link' | 'draw';
export type WbShape =
  | 'rect'
  | 'rounded'
  | 'ellipse'
  | 'diamond'
  | 'pill'
  | 'cylinder'
  | 'parallelogram'
  | 'hexagon'
  | 'document'
  | 'cloud'
  | 'person'
  | 'queue';
/** Text sizes (px): small 12 · body 14 · large 22 · title 36 · huge 72. */
export type WbTextSize = 'small' | 'body' | 'large' | 'title' | 'huge';
export type WbSide = 'top' | 'right' | 'bottom' | 'left';
export const WB_TEXT_SIZES: Record<WbTextSize, number> = { small: 12, body: 14, large: 22, title: 36, huge: 72 };
export const WB_SIDES: readonly WbSide[] = ['top', 'right', 'bottom', 'left'];
export type WbColor = 'gray' | 'blue' | 'green' | 'yellow' | 'orange' | 'red' | 'purple' | 'pink' | 'teal';
export type WbAuthor = 'user' | 'ai';
export type WbRoute = 'elbow' | 'curve' | 'straight';
export type WbBoardSlot = 'collab' | 'ai';
export const WB_BOARD_SLOTS: readonly WbBoardSlot[] = ['collab', 'ai'];
export const WB_ROUTES: readonly WbRoute[] = ['elbow', 'curve', 'straight'];

export function normalizeBoardSlot(raw: unknown): WbBoardSlot {
  return raw === 'ai' ? 'ai' : 'collab';
}

export const WB_NODE_TYPES: readonly WbNodeType[] = ['note', 'shape', 'text', 'frame', 'image', 'video', 'link', 'draw'];
export const WB_SHAPES: readonly WbShape[] = ['rect', 'rounded', 'ellipse', 'diamond', 'pill', 'cylinder', 'parallelogram', 'hexagon', 'document', 'cloud', 'person', 'queue'];

/** Shape name from AI input; accepts a few common aliases (database → cylinder). */
export function pickShape(raw: unknown): WbShape | undefined {
  if (raw === 'database' || raw === 'db' || raw === 'datastore') return 'cylinder';
  if (raw === 'actor' || raw === 'user') return 'person';
  return typeof raw === 'string' && (WB_SHAPES as readonly string[]).includes(raw) ? (raw as WbShape) : undefined;
}

/** Font size for a named text size (undefined = default). */
export function fontSizeFor(size: unknown): number | undefined {
  return typeof size === 'string' && size in WB_TEXT_SIZES ? WB_TEXT_SIZES[size as WbTextSize] : undefined;
}

/** A small table as Markdown (rendered as a real table on notes). Row 1 is the header. */
export function tableMarkdown(rows: unknown): string {
  if (!Array.isArray(rows)) return '';
  const clean = rows
    .filter((r): r is unknown[] => Array.isArray(r))
    .slice(0, 60)
    .map((r) => r.slice(0, 12).map((c) => String(c ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim()))
    .filter((r) => r.length > 0);
  if (!clean.length) return '';
  const cols = Math.max(...clean.map((r) => r.length));
  if (!cols) return '';
  const line = (r: string[]): string => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? '').join(' | ')} |`;
  return [line(clean[0]!), `|${' --- |'.repeat(cols)}`, ...clean.slice(1).map(line)].join('\n');
}

/** Cuts `<name ...>...</name>` blocks (case-insensitive, plain string search). */
function dropElements(input: string, names: string[]): string {
  let s = input;
  for (const name of names) {
    for (;;) {
      const lower = s.toLowerCase();
      const start = lower.indexOf(`<${name}`);
      if (start < 0) break;
      const closeAt = lower.indexOf(`</${name}`, start);
      const endTag = lower.indexOf('>', closeAt >= 0 ? closeAt : start);
      s = s.slice(0, start) + (endTag < 0 ? '' : s.slice(endTag + 1));
    }
  }
  return s;
}

/** SVG markup → data URL for an image card (scripts and event handlers removed). */
export function svgDataUrl(svg: unknown): string | undefined {
  if (typeof svg !== 'string' || !/<svg[\s>]/i.test(svg)) return undefined;
  // Rendered only as an <img> data URL (browsers never run scripts there); this is defence in depth.
  // Dangerous elements are renamed, not cut out, so no "<script" can reassemble from the leftovers.
  const safe = dropElements(svg.slice(0, 400_000), ['script', 'foreignobject'])
    .replace(/<(\/?)\s*(?:script|foreignObject|iframe|object|embed)/gi, '<$1x-blocked')
    .replace(/\bon([a-z]+\s*=)/gi, 'data-x-$1')
    .replace(/(javascript|vbscript|data)(\s*):/gi, '$1$2-blocked-');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(safe)}`;
}

/** Coordinates and sizes beyond this are clamped (keeps "Show all" and rendering usable). */
const MAX_COORD = 100_000;
const MAX_SIZE = 20_000;
/** Max new nodes / edges one apply call may create (explicit nodes + mermaid). */
const MAX_NEW_NODES = 400;
const clampSize = (v: number): number => Math.max(24, Math.min(MAX_SIZE, v));
const clampCoord = (v: number): number => Math.max(-MAX_COORD, Math.min(MAX_COORD, v));

/** Freehand points [x0,y0,x1,y1,…] (relative to the node) → cleaned list. */
export function cleanPoints(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const pts = raw.slice(0, 8000).map((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.max(-MAX_COORD, Math.min(MAX_COORD, v)) * 10) / 10 : 0));
  if (pts.length % 2) pts.pop();
  return pts.length >= 4 ? pts : undefined;
}
export const WB_COLORS: readonly WbColor[] = ['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'pink', 'teal'];

export interface WbNode {
  id: string;
  type: WbNodeType;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Markdown-lite: # headings, - bullets, [ ] / [x] checkboxes, **bold**, `code`, | tables |. */
  text: string;
  /** Media or link URL for `image`, `video` or `link` cards (`https://`, `http://`, `data:image/...`, `file://`). */
  url?: string;
  /** Optional thumbnail / poster URL for `video` or `link` cards. */
  poster?: string;
  /** Optional short heading for `image`, `video` or `link` cards. */
  title?: string;
  shape?: WbShape;
  color?: WbColor;
  fontSize?: number;
  /** Locked items can't be moved, resized or deleted until unlocked. */
  locked?: boolean;
  /** `draw` (pen line): points [x0,y0,x1,y1,…] in the node's own box of size `drawW`×`drawH` (scales with the node). */
  points?: number[];
  drawW?: number;
  drawH?: number;
  strokeWidth?: number;
  createdBy: WbAuthor;
  createdAt: number;
  updatedAt: number;
}

export interface WbEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  style?: 'solid' | 'dashed';
  arrow?: 'end' | 'both' | 'none';
  /** Line shape: right-angled with rounded corners (default), smooth curve or straight. */
  route?: WbRoute;
  color?: WbColor;
  /** Fixed sides where the arrow leaves / arrives (default: picked automatically). */
  fromSide?: WbSide;
  toSide?: WbSide;
  createdBy: WbAuthor;
  createdAt: number;
  updatedAt: number;
}

export interface Whiteboard {
  version: 1;
  nodes: WbNode[];
  edges: WbEdge[];
  /** Tombstones: id → deletedAt (ms). An item only survives a merge when updated after its tombstone. */
  deleted: Record<string, number>;
  updatedAt: number;
}

export interface WbNodeInput {
  /** Your own name for the node, used by edges in the same call (e.g. "login"). */
  ref?: string;
  type?: WbNodeType;
  text?: string;
  /** URL for `image`, `video` or `link` cards. */
  url?: string;
  /** Optional thumbnail / poster URL for `video` or `link` cards. */
  poster?: string;
  /** Optional short heading for `image`, `video` or `link` cards. */
  title?: string;
  shape?: WbShape | 'database';
  color?: WbColor;
  /** Text size: small | body | large | title | huge. */
  size?: WbTextSize;
  locked?: boolean;
  /** Table (row 1 = header) – becomes a note with a real table. */
  table?: string[][];
  /** SVG drawing (diagram, icon, sketch) – becomes an image card. */
  svg?: string;
  /** Pen line: points [x0,y0,x1,y1,…] relative to x/y (type 'draw'). */
  points?: number[];
  strokeWidth?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface WbEdgeInput {
  /** ref of a node in this call or the id of an existing node. */
  from: string;
  to: string;
  label?: string;
  style?: 'solid' | 'dashed';
  arrow?: 'end' | 'both' | 'none';
  /** Line shape: right-angled with rounded corners (default), smooth curve or straight. */
  route?: WbRoute;
  color?: WbColor;
  fromSide?: WbSide;
  toSide?: WbSide;
}

export interface WbNodePatch {
  id: string;
  text?: string;
  url?: string;
  poster?: string;
  title?: string;
  shape?: WbShape | 'database';
  color?: WbColor;
  type?: WbNodeType;
  size?: WbTextSize;
  locked?: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export type WbLayout = 'auto' | 'TB' | 'LR' | 'grid' | 'none';

/** One titled block of a structured overview: cards and/or a small Mermaid diagram inside a frame. */
export interface WbSectionInput {
  title: string;
  color?: WbColor;
  /** Cards (Markdown notes). A string is a card's text. */
  items?: (string | WbNodeInput)[];
  /** Optional flowchart drawn inside the section, above the cards. */
  mermaid?: string;
  /** Card columns inside the section (default: 1 for up to 3 cards, else 2). */
  columns?: number;
}

export interface WhiteboardApplyPayload {
  /** The AI's project folder (cwd); the call fails when the Workbench shows another project. */
  project?: string;
  /** Target board: 'collab' (default shared board) or 'ai' (clean AI documentation & step log). */
  board?: WbBoardSlot;
  /** Put everything added in this call into a frame with this title. */
  title?: string;
  nodes?: WbNodeInput[];
  edges?: WbEdgeInput[];
  /** Mermaid flowchart (graph TD / flowchart LR …) – converted into nodes, connectors and frames. */
  mermaid?: string;
  /** Structured overview: titled sections laid out side by side (and wrapped in rows). */
  sections?: WbSectionInput[];
  /** Sections per row (default up to 3). */
  sectionColumns?: number;
  /** auto (default): TB flow when there are connectors, else a grid. none = keep given x/y. */
  layout?: WbLayout;
  update?: WbNodePatch[];
  deleteIds?: string[];
  /** Remove everything before adding. */
  clear?: boolean;
  /** Show the whiteboard page and zoom to the added content (default true). */
  reveal?: boolean;
}

/** "The AI is working here": a live frame on the board, shown before/while the AI writes. */
export interface WhiteboardClaim {
  /** Area on the board – or ids of the items that will change. Neither = right of the content. */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  ids?: string[];
  label?: string;
}

export interface WhiteboardApplyResult {
  ok: boolean;
  detail?: string;
  /** ref → node id for nodes added in this call. */
  refs: Record<string, string>;
  addedNodes: string[];
  addedEdges: string[];
  updated: string[];
  deleted: string[];
  /** Locked items this call wanted to move/resize/delete – left untouched (unlock first). */
  lockedSkipped?: string[];
  bounds: WbBounds | null;
  counts: { nodes: number; edges: number };
}

export interface WbBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WhiteboardSummary {
  project: string | null;
  board?: WbBoardSlot;
  counts: { nodes: number; edges: number };
  bounds: WbBounds | null;
  nodes: { id: string; type: WbNodeType; text: string; url?: string; poster?: string; title?: string; x: number; y: number; w: number; h: number; shape?: WbShape; color?: WbColor; size?: number; locked?: boolean; by: WbAuthor; frame?: string }[];
  edges: { id: string; from: string; to: string; label?: string; fromSide?: WbSide; toSide?: WbSide }[];
}

export function emptyWhiteboard(now = 0): Whiteboard {
  return { version: 1, nodes: [], edges: [], deleted: {}, updatedAt: now };
}

/* ------------------------------------------------------------------ sanitizing */

const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const pick = <T extends string>(v: unknown, list: readonly T[]): T | undefined => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : undefined);

/** Allows http(s), data:image/video URIs, and file:// URLs; rejects javascript:/vbscript: etc. */
export function sanitizeMediaUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const svgData = /^data:image\/svg\+xml(;[^,]*)?,/i.exec(trimmed);
  if (svgData) {
    const body = trimmed.slice(svgData[0].length);
    let markup = '';
    try {
      markup = /;base64/i.test(svgData[1] ?? '') ? decodeBase64Utf8(body) : decodeURIComponent(body);
    } catch {
      return undefined;
    }
    return svgDataUrl(markup);
  }
  if (/^(https?:\/\/|file:\/\/|data:(?:image|video)\/)/i.test(trimmed)) return trimmed.slice(0, 500_000);
  // Convert absolute local Unix/Windows paths cleanly to file:// URLs for local media previews.
  if (/^\/(?!\/)/.test(trimmed)) return `file://${trimmed.slice(0, 4096)}`;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return `file:///${trimmed.replace(/\\/g, '/').slice(0, 4096)}`;
  return undefined;
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function domainOfUrl(raw: string | undefined): string {
  if (!raw) return '';
  if (/^data:/i.test(raw)) return 'eingebettet';
  if (/^file:/i.test(raw)) return 'lokale Datei';
  try {
    return new URL(raw).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

export type VideoEmbedInfo =
  | { kind: 'direct'; src: string }
  | { kind: 'youtube'; embedUrl: string }
  | { kind: 'vimeo'; embedUrl: string }
  | { kind: 'tiktok'; url: string };

/** Detects playable video sources or embeddable YouTube/Vimeo links. */
export function parseVideoEmbed(raw: string | undefined): VideoEmbedInfo | null {
  const url = sanitizeMediaUrl(raw);
  if (!url) return null;
  if (/^data:video\//i.test(url) || /\.(mp4|webm|mov|m4v|ogv|ogg)(?:[?#]|$)/i.test(url)) {
    return { kind: 'direct', src: url };
  }
  const yt = /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/i.exec(url);
  if (yt?.[1]) return { kind: 'youtube', embedUrl: `https://www.youtube.com/embed/${yt[1]}` };
  const vimeo = /vimeo\.com\/(?:video\/)?(\d+)/i.exec(url);
  if (vimeo?.[1]) return { kind: 'vimeo', embedUrl: `https://player.vimeo.com/video/${vimeo[1]}` };
  if (/tiktok\.com\//i.test(url)) return { kind: 'tiktok', url };
  return { kind: 'direct', src: url };
}

export function normalizeWhiteboard(raw: unknown): Whiteboard {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<Whiteboard>;
  const nodes: WbNode[] = [];
  const seen = new Set<string>();
  for (const n of Array.isArray(src.nodes) ? src.nodes : []) {
    if (!n || typeof n !== 'object' || typeof n.id !== 'string' || !n.id || seen.has(n.id)) continue;
    seen.add(n.id);
    const type = pick(n.type, WB_NODE_TYPES) ?? 'note';
    const node: WbNode = {
      id: n.id,
      type,
      x: num(n.x, 0),
      y: num(n.y, 0),
      w: Math.max(24, num(n.w, 200)),
      h: Math.max(24, num(n.h, 120)),
      text: typeof n.text === 'string' ? n.text.slice(0, 20000) : '',
      createdBy: n.createdBy === 'ai' ? 'ai' : 'user',
      createdAt: num(n.createdAt, 0),
      updatedAt: num(n.updatedAt, 0),
    };
    const shape = pick(n.shape, WB_SHAPES);
    if (shape) node.shape = shape;
    const color = pick(n.color, WB_COLORS);
    if (color) node.color = color;
    const url = sanitizeMediaUrl((n as Partial<WbNode>).url);
    if (url) node.url = url;
    const poster = sanitizeMediaUrl((n as Partial<WbNode>).poster);
    if (poster) node.poster = poster;
    if (typeof (n as Partial<WbNode>).title === 'string' && (n as Partial<WbNode>).title) {
      node.title = (n as Partial<WbNode>).title!.slice(0, 400);
    }
    if (typeof n.fontSize === 'number' && n.fontSize >= 8 && n.fontSize <= 96) node.fontSize = n.fontSize;
    if (n.locked === true) node.locked = true;
    if (type === 'draw') {
      const pts = cleanPoints(n.points);
      if (!pts) continue;
      node.points = pts;
      node.drawW = Math.max(1, num(n.drawW, node.w));
      node.drawH = Math.max(1, num(n.drawH, node.h));
      node.strokeWidth = Math.min(40, Math.max(1, num(n.strokeWidth, 3)));
    }
    nodes.push(node);
  }
  const edges: WbEdge[] = [];
  for (const e of Array.isArray(src.edges) ? src.edges : []) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id || seen.has(e.id)) continue;
    if (typeof e.from !== 'string' || typeof e.to !== 'string') continue;
    seen.add(e.id);
    const edge: WbEdge = {
      id: e.id,
      from: e.from,
      to: e.to,
      createdBy: e.createdBy === 'ai' ? 'ai' : 'user',
      createdAt: num(e.createdAt, 0),
      updatedAt: num(e.updatedAt, 0),
    };
    if (typeof e.label === 'string' && e.label) edge.label = e.label.slice(0, 500);
    if (e.style === 'dashed') edge.style = 'dashed';
    const arrow = pick(e.arrow, ['end', 'both', 'none'] as const);
    if (arrow && arrow !== 'end') edge.arrow = arrow;
    const route = pick(e.route, WB_ROUTES);
    if (route && route !== 'elbow') edge.route = route;
    const color = pick(e.color, WB_COLORS);
    if (color) edge.color = color;
    const fs = pick(e.fromSide, WB_SIDES);
    if (fs) edge.fromSide = fs;
    const ts = pick(e.toSide, WB_SIDES);
    if (ts) edge.toSide = ts;
    edges.push(edge);
  }
  const deleted: Record<string, number> = {};
  if (src.deleted && typeof src.deleted === 'object') {
    for (const [k, v] of Object.entries(src.deleted)) if (typeof v === 'number' && Number.isFinite(v)) deleted[k] = v;
  }
  return { version: 1, nodes, edges: dropDanglingEdges(nodes, edges), deleted, updatedAt: num(src.updatedAt, 0) };
}

function dropDanglingEdges(nodes: WbNode[], edges: WbEdge[]): WbEdge[] {
  const ids = new Set(nodes.map((n) => n.id));
  return edges.filter((e) => ids.has(e.from) && ids.has(e.to));
}

/* ------------------------------------------------------------------ merge (sync) */

/** Last-write-wins per node/edge + tombstones. Deterministic and commutative for the same inputs. */
export function mergeWhiteboards(a: Whiteboard, b: Whiteboard | null | undefined): { merged: Whiteboard; changedA: boolean; changedB: boolean } {
  if (!b) return { merged: a, changedA: false, changedB: true };
  const deleted: Record<string, number> = { ...a.deleted };
  for (const [k, v] of Object.entries(b.deleted)) deleted[k] = Math.max(deleted[k] ?? 0, v);
  const pickNewer = <T extends { id: string; updatedAt: number }>(xs: T[], ys: T[]): T[] => {
    const map = new Map<string, T>();
    const order: string[] = [];
    for (const item of [...xs, ...ys]) {
      const cur = map.get(item.id);
      if (!cur) {
        map.set(item.id, item);
        order.push(item.id);
      } else if (item.updatedAt > cur.updatedAt || (item.updatedAt === cur.updatedAt && JSON.stringify(item) > JSON.stringify(cur))) {
        map.set(item.id, item);
      }
    }
    return order.map((id) => map.get(id)!).filter((item) => !(deleted[item.id] !== undefined && deleted[item.id]! >= item.updatedAt));
  };
  const nodes = pickNewer(a.nodes, b.nodes);
  const edges = dropDanglingEdges(nodes, pickNewer(a.edges, b.edges));
  // Keep tombstones for 30 days only.
  const newest = Math.max(a.updatedAt, b.updatedAt);
  for (const [k, v] of Object.entries(deleted)) if (newest - v > 30 * 86400_000) delete deleted[k];
  const merged: Whiteboard = { version: 1, nodes, edges, deleted, updatedAt: newest };
  const sig = (w: Whiteboard): string =>
    JSON.stringify([w.nodes.map((n) => [n.id, n.updatedAt]).sort(), w.edges.map((e) => [e.id, e.updatedAt]).sort(), Object.keys(w.deleted).sort()]);
  const ms = sig(merged);
  return { merged, changedA: ms !== sig(a), changedB: ms !== sig(b) };
}

/* ------------------------------------------------------------------ geometry */

export function boardBounds(nodes: Pick<WbNode, 'x' | 'y' | 'w' | 'h'>[]): WbBounds | null {
  if (!nodes.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const n of nodes) {
    x1 = Math.min(x1, n.x);
    y1 = Math.min(y1, n.y);
    x2 = Math.max(x2, n.x + n.w);
    y2 = Math.max(y2, n.y + n.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** Rough size for a node from its text (the canvas renders ~14px system font). */
export function estimateNodeSize(type: WbNodeType, text: string, shape?: WbShape): { w: number; h: number } {
  const lines = text.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, l.replace(/[*`#>|]/g, '').length), 0);
  if (type === 'frame') return { w: 640, h: 420 };
  if (type === 'image') return { w: 320, h: text.trim() ? 276 : 220 };
  if (type === 'video') return { w: 340, h: text.trim() ? 276 : 230 };
  if (type === 'link') return { w: 290, h: text.trim() ? 132 : 96 };
  if (type === 'note') {
    const w = Math.min(360, Math.max(200, longest * 7.2 + 32));
    const wrapped = lines.reduce((s, l) => s + Math.max(1, Math.ceil((l.length * 7.2) / (w - 32))), 0);
    return { w: Math.round(w), h: Math.round(Math.max(120, wrapped * 21 + 36)) };
  }
  if (type === 'text') {
    const w = Math.min(560, Math.max(120, longest * 8.5 + 16));
    const big = /^#\s/.test(text) ? 1.6 : 1;
    return { w: Math.round(w * big), h: Math.round(Math.max(32, lines.length * 22 * big + 12)) };
  }
  // shape
  const w0 = Math.min(240, Math.max(120, longest * 7.6 + 40));
  const wrapped = lines.reduce((s, l) => s + Math.max(1, Math.ceil((l.length * 7.6) / (w0 - 32))), 0);
  let w = w0;
  let h = Math.max(56, wrapped * 20 + 30);
  if (shape === 'diamond') {
    w = Math.round(w * 1.35);
    h = Math.round(h * 1.5);
  } else if (shape === 'ellipse') {
    w = Math.round(w * 1.15);
    h = Math.round(Math.max(h * 1.2, 64));
  } else if (shape === 'hexagon' || shape === 'parallelogram') {
    w = Math.round(w * 1.15);
  } else if (shape === 'cylinder') {
    h = Math.round(h + 18);
  }
  return { w: Math.round(w), h: Math.round(h) };
}

export interface LayoutItem {
  id: string;
  w: number;
  h: number;
}

/**
 * Layered flowchart layout (Sugiyama-lite): longest-path layering with back-edge breaking,
 * barycenter ordering, centered rows. Returns top-left positions relative to (0,0).
 */
export function layoutFlow(
  items: LayoutItem[],
  edges: { from: string; to: string }[],
  direction: 'TB' | 'LR' = 'TB',
  gaps: { layer?: number; sibling?: number } = {},
): Map<string, { x: number; y: number }> {
  const layerGap = gaps.layer ?? 72;
  const siblingGap = gaps.sibling ?? 44;
  const ids = items.map((i) => i.id);
  const index = new Map(ids.map((id, i) => [id, i]));
  const out = new Map<string, string[]>();
  const inn = new Map<string, string[]>();
  for (const id of ids) {
    out.set(id, []);
    inn.set(id, []);
  }
  // Break cycles: DFS in input order, ignore edges to nodes still on the stack.
  const state = new Map<string, 0 | 1 | 2>();
  const dag: { from: string; to: string }[] = [];
  const adjacency = new Map<string, string[]>();
  for (const id of ids) adjacency.set(id, []);
  for (const e of edges) if (index.has(e.from) && index.has(e.to) && e.from !== e.to) adjacency.get(e.from)!.push(e.to);
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const to of adjacency.get(id)!) {
      const s = state.get(to) ?? 0;
      if (s === 1) continue; // back edge
      dag.push({ from: id, to });
      if (s === 0) visit(to);
    }
    state.set(id, 2);
  };
  // Roots first (no incoming edges), then anything left.
  const hasIn = new Set(edges.map((e) => e.to));
  for (const id of ids) if (!hasIn.has(id) && !state.get(id)) visit(id);
  for (const id of ids) if (!state.get(id)) visit(id);
  for (const e of dag) {
    out.get(e.from)!.push(e.to);
    inn.get(e.to)!.push(e.from);
  }
  // Longest-path layering via topological order.
  const layer = new Map<string, number>();
  const indeg = new Map(ids.map((id) => [id, inn.get(id)!.length]));
  const queue = ids.filter((id) => indeg.get(id) === 0);
  while (queue.length) {
    const id = queue.shift()!;
    const l = layer.get(id) ?? 0;
    layer.set(id, l);
    for (const to of out.get(id)!) {
      layer.set(to, Math.max(layer.get(to) ?? 0, l + 1));
      indeg.set(to, indeg.get(to)! - 1);
      if (indeg.get(to) === 0) queue.push(to);
    }
  }
  const layers: string[][] = [];
  for (const id of ids) {
    const l = layer.get(id) ?? 0;
    (layers[l] ??= []).push(id);
  }
  // Long edges get one invisible waypoint per skipped layer, so other nodes make room for the line.
  const dummy = new Set<string>();
  let dummySeq = 0;
  for (const e of dag) {
    const from = layer.get(e.from) ?? 0;
    const to = layer.get(e.to) ?? 0;
    if (to - from < 2) continue;
    const outs = out.get(e.from)!;
    const ins = inn.get(e.to)!;
    outs.splice(outs.indexOf(e.to), 1);
    ins.splice(ins.indexOf(e.from), 1);
    let prev = e.from;
    for (let l = from + 1; l < to; l++) {
      const d = `\u0000d${dummySeq++}`;
      dummy.add(d);
      index.set(d, index.get(e.from)!);
      out.set(d, []);
      inn.set(d, [prev]);
      out.get(prev)!.push(d);
      layers[l]!.push(d);
      prev = d;
    }
    out.get(prev)!.push(e.to);
    ins.push(prev);
  }
  // Barycenter ordering, a few down/up sweeps.
  const pos = new Map<string, number>();
  const reindex = (): void => layers.forEach((row) => row.forEach((id, i) => pos.set(id, i)));
  reindex();
  const bary = (id: string, neighbours: string[]): number =>
    neighbours.length ? neighbours.reduce((s, n) => s + (pos.get(n) ?? 0), 0) / neighbours.length : pos.get(id) ?? 0;
  for (let sweep = 0; sweep < 6; sweep++) {
    const down = sweep % 2 === 0;
    const order = down ? layers.map((_, i) => i).slice(1) : layers.map((_, i) => i).reverse().slice(1);
    for (const li of order) {
      const row = layers[li]!;
      const keyed = row.map((id) => ({ id, k: bary(id, down ? inn.get(id)! : out.get(id)!) }));
      keyed.sort((p, q) => p.k - q.k || index.get(p.id)! - index.get(q.id)!);
      layers[li] = keyed.map((k) => k.id);
      reindex();
    }
  }
  const size = new Map(items.map((i) => [i.id, i]));
  const along = (id: string): number => (dummy.has(id) ? 0 : direction === 'TB' ? size.get(id)!.h : size.get(id)!.w);
  const across = (id: string): number => (dummy.has(id) ? 16 : direction === 'TB' ? size.get(id)!.w : size.get(id)!.h);
  // Cross-axis placement: start packed and centered, then pull every node towards its neighbours.
  const center = new Map<string, number>();
  const rowSpan = layers.map((row) => row.reduce((s, id) => s + across(id), 0) + siblingGap * Math.max(0, row.length - 1));
  const maxSpan = Math.max(0, ...rowSpan);
  layers.forEach((row, li) => {
    let cursor = (maxSpan - rowSpan[li]!) / 2;
    for (const id of row) {
      center.set(id, cursor + across(id) / 2);
      cursor += across(id) + siblingGap;
    }
  });
  const placeRow = (row: string[], neighbours: (id: string) => string[]): void => {
    const desired = row.map((id) => {
      const ns = neighbours(id);
      return ns.length ? ns.reduce((s, n) => s + center.get(n)!, 0) / ns.length : center.get(id)!;
    });
    // Waypoints of long edges keep their line straight; busier nodes win over quiet ones.
    const prio = row.map((id) => (dummy.has(id) ? 1e6 : neighbours(id).length));
    const order = row.map((_, i) => i).sort((a, b) => prio[b]! - prio[a]! || a - b);
    const placed: (number | null)[] = row.map(() => null);
    const sep = (a: number, b: number): number => {
      let d = across(row[a]!) / 2 + across(row[b]!) / 2 + siblingGap * (b - a);
      for (let k = a + 1; k < b; k++) d += across(row[k]!);
      return d;
    };
    for (const i of order) {
      let lo = -Infinity;
      let hi = Infinity;
      for (let j = i - 1; j >= 0; j--) if (placed[j] !== null) { lo = placed[j]! + sep(j, i); break; }
      for (let j = i + 1; j < row.length; j++) if (placed[j] !== null) { hi = placed[j]! - sep(i, j); break; }
      placed[i] = lo > hi ? lo : Math.min(hi, Math.max(lo, desired[i]!));
    }
    row.forEach((id, i) => center.set(id, placed[i]!));
  };
  for (let pass = 0; pass < 4; pass++) {
    const down = pass % 2 === 0;
    const order = down ? layers.map((_, i) => i).slice(1) : layers.map((_, i) => i).reverse().slice(1);
    for (const li of order) placeRow(layers[li]!, (id) => (down ? inn.get(id)! : out.get(id)!));
  }
  placeRow(layers[0] ?? [], (id) => out.get(id)!);
  for (const li of layers.map((_, i) => i).slice(1)) placeRow(layers[li]!, (id) => inn.get(id)!);
  let minEdge = Infinity;
  for (const id of ids) minEdge = Math.min(minEdge, center.get(id)! - across(id) / 2);
  if (!Number.isFinite(minEdge)) minEdge = 0;
  const result = new Map<string, { x: number; y: number }>();
  let offset = 0;
  layers.forEach((row) => {
    const depth = Math.max(0, ...row.map(along));
    for (const id of row) {
      if (dummy.has(id)) continue;
      const a = offset + (depth - along(id)) / 2;
      const c = center.get(id)! - across(id) / 2 - minEdge;
      result.set(id, direction === 'TB' ? { x: Math.round(c), y: Math.round(a) } : { x: Math.round(a), y: Math.round(c) });
    }
    offset += depth + layerGap;
  });
  return result;
}

/** Simple grid for unconnected items (notes, cards). */
export function layoutGrid(items: LayoutItem[], gap = 32): Map<string, { x: number; y: number }> {
  const cols = Math.max(1, Math.ceil(Math.sqrt(items.length)));
  const result = new Map<string, { x: number; y: number }>();
  let y = 0;
  for (let r = 0; r * cols < items.length; r++) {
    const row = items.slice(r * cols, r * cols + cols);
    let x = 0;
    for (const it of row) {
      result.set(it.id, { x, y });
      x += it.w + gap;
    }
    y += Math.max(...row.map((i) => i.h)) + gap;
  }
  return result;
}

/* ------------------------------------------------------------------ mermaid */

export interface ParsedFlowchart {
  direction: 'TB' | 'LR';
  nodes: { ref: string; text: string; shape: WbShape }[];
  edges: { from: string; to: string; label?: string; style?: 'solid' | 'dashed'; arrow?: 'end' | 'both' | 'none' }[];
  groups: { title: string; refs: string[] }[];
}

const SHAPE_OPENERS: { open: string; close: string[]; shape: WbShape }[] = [
  { open: '(((', close: [')))'], shape: 'ellipse' },
  { open: '((', close: ['))'], shape: 'ellipse' },
  { open: '([', close: ['])'], shape: 'pill' },
  { open: '[(', close: [')]'], shape: 'cylinder' },
  { open: '[[', close: [']]'], shape: 'rect' },
  { open: '{{', close: ['}}'], shape: 'hexagon' },
  { open: '[/', close: ['/]', '\\]'], shape: 'parallelogram' },
  { open: '[\\', close: ['\\]', '/]'], shape: 'parallelogram' },
  { open: '[', close: [']'], shape: 'rect' },
  { open: '(', close: [')'], shape: 'rounded' },
  { open: '{', close: ['}'], shape: 'diamond' },
  { open: '>', close: [']'], shape: 'rect' },
];

/** Removes a `%%` comment unless it sits inside quotes or brackets (labels like "50%% done"). */
function stripMermaidComment(line: string): string {
  let quote = false;
  let depth = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const c = line[i]!;
    if (c === '"') quote = !quote;
    else if (!quote && (c === '[' || c === '(' || c === '{')) depth++;
    else if (!quote && (c === ']' || c === ')' || c === '}')) depth = Math.max(0, depth - 1);
    else if (!quote && depth === 0 && c === '%' && line[i + 1] === '%') return line.slice(0, i);
  }
  return line;
}

function untilStable(input: string, pass: (s: string) => string): string {
  let prev = input;
  for (let n = 0; n < 50; n++) {
    const next = pass(prev);
    if (next === prev) return next;
    prev = next;
  }
  return prev;
}

/** Drops every "<...>" run (one pass; callers repeat until stable). */
function stripTagsOnce(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const close = s[i] === '<' ? s.indexOf('>', i + 1) : -1;
    if (close >= 0) {
      i = close + 1;
      continue;
    }
    out += s[i++];
  }
  return out;
}

/** Removes trailing characters from `chars` without a backtracking regex. */
function trimEndChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

function cleanLabel(raw: string): string {
  let t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) t = t.slice(1, -1);
  if (t.startsWith('`') && t.endsWith('`') && t.length >= 2) t = t.slice(1, -1);
  const plain = untilStable(t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?(b|strong)>/gi, '**'), stripTagsOnce);
  // Labels are plain text; decode in one pass so "&amp;lt;" stays "&lt;".
  const ENT: Record<string, string> = { '#quot;': '"', '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>' };
  return plain.replace(/#quot;|&(?:quot|amp|lt|gt);/g, (m) => ENT[m]!).trim();
}

/** Parses the node at `s[i]` (id + optional shape). Returns null when there is no node. */
function parseNodeAt(s: string, i: number): { ref: string; text?: string; shape?: WbShape; end: number } | null {
  const m = /^[\p{L}\p{N}_][\p{L}\p{N}_\-.]*/u.exec(s.slice(i));
  if (!m) return null;
  let ref = m[0];
  // An id must not swallow the start of an arrow ("A--B", "A-.->B").
  const arrowIn = /(--|-\.|==)/.exec(ref);
  if (arrowIn) ref = ref.slice(0, arrowIn.index);
  ref = trimEndChars(ref, '-.');
  if (!ref) return null;
  let j = i + ref.length;
  // Class shorthand A:::cls
  for (const opener of SHAPE_OPENERS) {
    if (!s.startsWith(opener.open, j)) continue;
    let k = j + opener.open.length;
    let content = '';
    if (s[k] === '"') {
      const q = s.indexOf('"', k + 1);
      if (q < 0) break;
      content = s.slice(k, q + 1);
      k = q + 1;
      const close = opener.close.find((c) => s.startsWith(c, k));
      if (!close) break;
      j = k + close.length;
    } else {
      let best = -1;
      let bestClose = '';
      for (const c of opener.close) {
        const p = s.indexOf(c, k);
        if (p >= 0 && (best < 0 || p < best)) {
          best = p;
          bestClose = c;
        }
      }
      if (best < 0) break;
      content = s.slice(k, best);
      j = best + bestClose.length;
    }
    const after = /^:::[\w-]+/.exec(s.slice(j));
    if (after) j += after[0].length;
    return { ref, text: cleanLabel(content), shape: opener.shape, end: j };
  }
  const after = /^:::[\w-]+/.exec(s.slice(j));
  if (after) j += after[0].length;
  return { ref, end: j };
}

interface ParsedArrow {
  end: number;
  label?: string;
  style: 'solid' | 'dashed';
  arrow: 'end' | 'both' | 'none';
}

const ARROW_TAIL = /(-{2,}>|={2,}>|\.-+>|-{3,}|={3,}|\.-+)(?!-)/y;

/** "-- text -->" style arrow at the start of `rest`; a linear scan instead of a backtracking regex. */
function parseInlineLabelArrow(rest: string): { back: boolean; head: string; label: string; tail: string; end: number } | null {
  const back = rest.startsWith('<');
  let p = back ? 1 : 0;
  const head = rest.slice(p, p + 2);
  if (head !== '--' && head !== '==' && head !== '-.') return null;
  p += 2;
  const ws = (k: number): boolean => k < rest.length && /\s/.test(rest[k]!);
  if (!ws(p)) return null;
  while (ws(p)) p++;
  for (let e = p + 1; e < rest.length; e++) {
    if (!ws(e)) continue;
    let t = e;
    while (ws(t)) t++;
    ARROW_TAIL.lastIndex = t;
    const m = ARROW_TAIL.exec(rest);
    if (m) return { back, head, label: rest.slice(p, e), tail: m[1]!, end: t + m[0].length };
    e = t - 1;
  }
  return null;
}

function parseArrowAt(s: string, i: number): ParsedArrow | null {
  const rest = s.slice(i);
  // Inline label: A -- text --> B, A -. text .-> B, A == text ==> B
  const inline = parseInlineLabelArrow(rest);
  if (inline) {
    return {
      end: i + inline.end,
      label: cleanLabel(inline.label),
      style: inline.head === '-.' ? 'dashed' : 'solid',
      arrow: inline.tail.endsWith('>') ? (inline.back ? 'both' : 'end') : 'none',
    };
  }
  const plain = /^(<)?(-{2,}|={2,}|-\.+-|~~~)(>|x|o)?/.exec(rest);
  if (!plain) return null;
  let end = i + plain[0].length;
  const body = plain[2]!;
  let arrow: ParsedArrow['arrow'] = plain[3] ? (plain[1] ? 'both' : 'end') : 'none';
  if (body === '~~~') arrow = 'none';
  let label: string | undefined;
  const pipe = /^\s*\|([^|]*)\|/.exec(s.slice(end));
  if (pipe) {
    label = cleanLabel(pipe[1]!);
    end += pipe[0].length;
  }
  return { end, style: body.includes('.') ? 'dashed' : 'solid', arrow, ...(label ? { label } : {}) };
}

/** Parses a Mermaid flowchart (graph/flowchart) into nodes, edges and subgraph groups. */
export function parseMermaidFlowchart(src: string): ParsedFlowchart {
  const result: ParsedFlowchart = { direction: 'TB', nodes: [], edges: [], groups: [] };
  const known = new Map<string, { ref: string; text: string; shape: WbShape }>();
  const groupStack: { title: string; refs: string[] }[] = [];
  const touch = (n: { ref: string; text?: string; shape?: WbShape }): void => {
    let node = known.get(n.ref);
    if (!node) {
      node = { ref: n.ref, text: n.text ?? n.ref, shape: n.shape ?? 'rounded' };
      known.set(n.ref, node);
      result.nodes.push(node);
    } else if (n.text !== undefined) {
      node.text = n.text;
      node.shape = n.shape ?? node.shape;
    }
    const g = groupStack[groupStack.length - 1];
    if (g && !g.refs.includes(n.ref) && !groupStack.slice(0, -1).some((p) => p.refs.includes(n.ref))) g.refs.push(n.ref);
  };
  const lines = src
    .replace(/\r/g, '')
    .split('\n')
    .flatMap((l) => l.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/));
  for (const rawLine of lines) {
    const line = stripMermaidComment(rawLine).trim();
    if (!line || line.startsWith('```')) continue;
    const header = /^(graph|flowchart)\b\s*(TD|TB|BT|LR|RL)?/i.exec(line);
    if (header) {
      const d = (header[2] ?? 'TB').toUpperCase();
      result.direction = d === 'LR' || d === 'RL' ? 'LR' : 'TB';
      continue;
    }
    if (/^(classDef|class|style|linkStyle|click|direction|accTitle|accDescr|title)\b/.test(line)) continue;
    if (/^subgraph\s/i.test(line)) {
      const body = line.slice('subgraph'.length).trim();
      const withTitle = /^([\w-]+)\s*\[(.*)\]$/.exec(body);
      const title = withTitle ? cleanLabel(withTitle[2]!) : cleanLabel(body);
      const group = { title: title || 'Gruppe', refs: [] as string[] };
      result.groups.push(group);
      groupStack.push(group);
      continue;
    }
    if (/^end$/i.test(line)) {
      const done = groupStack.pop();
      const parent = groupStack[groupStack.length - 1];
      if (done && parent) for (const r of done.refs) if (!parent.refs.includes(r)) parent.refs.push(r);
      continue;
    }
    // Chain: nodes (& nodes) arrow nodes ...
    let i = 0;
    const skip = (): void => {
      while (i < line.length && /\s/.test(line[i]!)) i++;
    };
    const readGroup = (): string[] | null => {
      const refs: string[] = [];
      for (;;) {
        skip();
        const n = parseNodeAt(line, i);
        if (!n) return refs.length ? refs : null;
        touch(n);
        refs.push(n.ref);
        i = n.end;
        skip();
        if (line[i] === '&') {
          i++;
          continue;
        }
        return refs;
      }
    };
    let left = readGroup();
    if (!left) continue;
    for (;;) {
      skip();
      const arrow = parseArrowAt(line, i);
      if (!arrow) break;
      i = arrow.end;
      const right = readGroup();
      if (!right) break;
      for (const from of left)
        for (const to of right)
          result.edges.push({
            from,
            to,
            ...(arrow.label ? { label: arrow.label } : {}),
            ...(arrow.style === 'dashed' ? { style: 'dashed' as const } : {}),
            ...(arrow.arrow !== 'end' ? { arrow: arrow.arrow } : {}),
          });
      left = right;
    }
  }
  result.groups = result.groups.filter((g) => g.refs.length);
  return result;
}

/* ------------------------------------------------------------------ apply (AI + tests) */

export interface ApplyContext {
  now: number;
  by: WbAuthor;
  newId: () => string;
}

const FRAME_PAD = 32;
const FRAME_HEAD = 36;

/**
 * Applies an AI/user batch to a board: clear, delete, update, then add nodes/edges/mermaid with
 * auto layout. New content is placed right of the existing content.
 */
export function applyWhiteboardOps(
  board: Whiteboard,
  payload: WhiteboardApplyPayload,
  ctx: ApplyContext,
): { board: Whiteboard; result: WhiteboardApplyResult } {
  const { now, by } = ctx;
  let nodes = board.nodes.map((n) => ({ ...n }));
  let edges = board.edges.map((e) => ({ ...e }));
  const deleted = { ...board.deleted };
  const res: WhiteboardApplyResult = { ok: true, refs: {}, addedNodes: [], addedEdges: [], updated: [], deleted: [], bounds: null, counts: { nodes: 0, edges: 0 } };
  const remove = (ids: Set<string>): void => {
    for (const id of ids) deleted[id] = now;
    nodes = nodes.filter((n) => !ids.has(n.id));
    const gone = new Set<string>();
    edges = edges.filter((e) => {
      const drop = ids.has(e.id) || ids.has(e.from) || ids.has(e.to);
      if (drop) gone.add(e.id);
      return !drop;
    });
    for (const id of gone) deleted[id] = now;
    res.deleted.push(...ids, ...[...gone].filter((g) => !ids.has(g)));
  };

  const skipped = new Set<string>();
  // Unlocks first, so "unlock + delete/move" works in one call.
  for (const patch of payload.update ?? []) {
    if (patch.locked !== false) continue;
    const n = nodes.find((x) => x.id === patch.id);
    if (n) delete n.locked;
  }
  if (payload.clear) remove(new Set([...nodes.filter((n) => !n.locked).map((n) => n.id), ...edges.map((e) => e.id)]));
  if (payload.deleteIds?.length) {
    for (const id of payload.deleteIds) if (nodes.some((n) => n.id === id && n.locked)) skipped.add(id);
    const ids = new Set(payload.deleteIds.filter((id) => nodes.some((n) => n.id === id && !n.locked) || edges.some((e) => e.id === id)));
    if (ids.size) remove(ids);
  }
  for (const patch of payload.update ?? []) {
    const n = nodes.find((x) => x.id === patch.id);
    if (!n) continue;
    if (patch.locked === false) delete n.locked;
    if (n.locked) {
      const touches = Object.keys(patch).some((k) => k !== 'id' && k !== 'locked');
      if (touches) skipped.add(n.id);
      continue;
    }
    if (typeof patch.text === 'string') n.text = patch.text.slice(0, 20000);
    if (patch.url !== undefined) {
      const url = sanitizeMediaUrl(patch.url);
      if (url) n.url = url;
      else delete n.url;
    }
    if (patch.poster !== undefined) {
      const poster = sanitizeMediaUrl(patch.poster);
      if (poster) n.poster = poster;
      else delete n.poster;
    }
    if (patch.title !== undefined) {
      const title = typeof patch.title === 'string' ? patch.title.trim().slice(0, 400) : '';
      if (title) n.title = title;
      else delete n.title;
    }
    const shape = pickShape(patch.shape);
    if (shape) n.shape = shape;
    const color = pick(patch.color, WB_COLORS);
    if (color) n.color = color;
    const type = pick(patch.type, WB_NODE_TYPES);
    if (type && type !== 'draw') n.type = type;
    const fs = fontSizeFor(patch.size);
    if (fs) n.fontSize = fs;

    for (const k of ['x', 'y', 'w', 'h'] as const) {
      if (typeof patch[k] !== 'number' || !Number.isFinite(patch[k]) || patch[k] === n[k]) continue;
      if (n.locked) skipped.add(n.id);
      else n[k] = k === 'w' || k === 'h' ? clampSize(patch[k]!) : clampCoord(patch[k]!);
    }
    if (patch.locked === true) n.locked = true;
    n.updatedAt = now;
    res.updated.push(n.id);
  }

  // Collect additions (explicit + mermaid).
  type Pending = { ref: string; input: WbNodeInput; id: string; w: number; h: number; fixed: boolean };
  const pending: Pending[] = [];
  const pendingEdges: WbEdgeInput[] = [...(payload.edges ?? [])];
  let groups: { title: string; refs: string[] }[] = [];
  let direction: 'TB' | 'LR' = payload.layout === 'LR' ? 'LR' : 'TB';
  const refUsed = new Set<string>();
  const addPending = (raw: WbNodeInput): void => {
    let input = raw;
    const tbl = tableMarkdown(raw.table);
    if (tbl) input = { ...input, type: input.type === 'shape' || input.type === 'text' ? input.type : 'note', text: [input.text?.trim(), tbl].filter(Boolean).join('\n\n') };
    const svgUrl = svgDataUrl(raw.svg);
    if (svgUrl) input = { ...input, type: 'image', url: svgUrl, text: input.text ?? '' };
    if (input.type === 'draw' && !cleanPoints(input.points)) return;
    const safeUrl = sanitizeMediaUrl(input.url);
    const safeText = typeof input.text === 'string' ? input.text : (input.title ?? safeUrl ?? '');
    if (typeof safeText !== 'string') return;
    let ref = input.ref?.trim() || `n${pending.length + 1}`;
    while (refUsed.has(ref)) ref = `${ref}_`;
    refUsed.add(ref);
    const type = pick(input.type, WB_NODE_TYPES) ?? (pendingEdges.length || payload.mermaid ? 'shape' : 'note');
    const shape = type === 'shape' ? pickShape(input.shape) ?? 'rounded' : undefined;
    let est = estimateNodeSize(type, safeText, shape);
    const fsz = fontSizeFor(input.size);
    if (fsz && (type === 'text' || type === 'shape' || type === 'note')) {
      const k = fsz / (type === 'text' ? 16 : 14);
      est = { w: Math.round(est.w * Math.max(1, k * 0.9)), h: Math.round(est.h * Math.max(1, k)) };
    }
    if (type === 'draw') {
      const pts = cleanPoints(input.points)!;
      let mx = 1;
      let my = 1;
      for (let i = 0; i < pts.length; i += 2) {
        mx = Math.max(mx, pts[i]!);
        my = Math.max(my, pts[i + 1]!);
      }
      est = { w: Math.round(mx + 4), h: Math.round(my + 4) };
    }
    const hasPoster = Boolean(sanitizeMediaUrl(input.poster));
    const estH = type === 'link' && hasPoster ? Math.max(est.h, 210) : est.h;
    pending.push({
      ref,
      input: { ...input, type, text: safeText, ...(shape ? { shape } : {}) },
      id: ctx.newId(),
      w: clampSize(type === 'draw' ? est.w : num(input.w, est.w)),
      h: clampSize(type === 'draw' ? est.h : num(input.h, estH)),
      fixed: typeof input.x === 'number' && typeof input.y === 'number',
    });
  };
  for (const n of payload.nodes ?? []) addPending(n);
  if (payload.mermaid?.trim()) {
    const flow = parseMermaidFlowchart(payload.mermaid);
    if (!payload.layout || payload.layout === 'auto') direction = flow.direction;
    const refMap = new Map<string, string>();
    const room = Math.max(0, MAX_NEW_NODES - pending.length);
    if (flow.nodes.length > room) throw new Error(`mermaid: max ${MAX_NEW_NODES} nodes per call (got ${flow.nodes.length + pending.length})`);
    if (flow.edges.length + pendingEdges.length > MAX_NEW_NODES) throw new Error(`mermaid: max ${MAX_NEW_NODES} edges per call`);
    for (const n of flow.nodes) {
      const before = pending.length;
      addPending({ ref: n.ref, type: 'shape', shape: n.shape, text: n.text });
      refMap.set(n.ref, pending[before]!.ref);
    }
    for (const e of flow.edges) pendingEdges.push({ ...e, from: refMap.get(e.from) ?? e.from, to: refMap.get(e.to) ?? e.to });
    groups = flow.groups.map((g) => ({ title: g.title, refs: g.refs.map((r) => refMap.get(r) ?? r) }));
  }

  const resolve = (key: string): string | null => {
    const p = pending.find((x) => x.ref === key);
    if (p) return p.id;
    if (res.refs[key]) return res.refs[key]!;
    if (nodes.some((n) => n.id === key)) return key;
    return null;
  };

  // Layout the non-fixed pending nodes.
  const free = pending.filter((p) => !p.fixed && p.input.type !== 'frame');
  const layoutMode = payload.layout ?? 'auto';
  let flowDir: 'TB' | 'LR' | null = null;
  if (free.length && layoutMode !== 'none') {
    const internalEdges = pendingEdges
      .map((e) => ({ from: pending.find((p) => p.ref === e.from)?.id, to: pending.find((p) => p.ref === e.to)?.id }))
      .filter((e): e is { from: string; to: string } => !!e.from && !!e.to);
    const items = free.map((p) => ({ id: p.id, w: p.w, h: p.h }));
    const useFlow = layoutMode === 'TB' || layoutMode === 'LR' || (layoutMode === 'auto' && internalEdges.length > 0);
    const positions = useFlow ? layoutFlow(items, internalEdges, direction) : layoutGrid(items);
    if (useFlow) flowDir = direction;
    const existing = boardBounds(nodes);
    const pad = payload.title ? FRAME_PAD : 0;
    const head = payload.title ? FRAME_HEAD : 0;
    const originX = existing ? existing.x + existing.w + 120 + pad : pad;
    const originY = existing ? existing.y + head + pad : head + pad;
    for (const p of free) {
      const pos = positions.get(p.id) ?? { x: 0, y: 0 };
      p.input.x = originX + pos.x;
      p.input.y = originY + pos.y;
    }
  } else {
    for (const p of free) {
      p.input.x = num(p.input.x, 0);
      p.input.y = num(p.input.y, 0);
    }
  }

  const created: WbNode[] = [];
  for (const p of pending) {
    const node: WbNode = {
      id: p.id,
      type: p.input.type ?? 'note',
      x: Math.round(clampCoord(num(p.input.x, 0))),
      y: Math.round(clampCoord(num(p.input.y, 0))),
      w: Math.round(p.w),
      h: Math.round(p.h),
      text: (p.input.text ?? '').slice(0, 20000),
      createdBy: by,
      createdAt: now,
      updatedAt: now,
    };
    const url = sanitizeMediaUrl(p.input.url);
    if (url) node.url = url;
    const poster = sanitizeMediaUrl(p.input.poster);
    if (poster) node.poster = poster;
    if (typeof p.input.title === 'string' && p.input.title.trim()) node.title = p.input.title.trim().slice(0, 400);
    const shp = pickShape(p.input.shape);
    if (shp) node.shape = shp;
    const color = pick(p.input.color, WB_COLORS);
    if (color) node.color = color;
    const fsz = fontSizeFor(p.input.size);
    if (fsz) node.fontSize = fsz;
    if (p.input.locked === true) node.locked = true;
    if (node.type === 'draw') {
      node.points = cleanPoints(p.input.points)!;
      node.drawW = node.w;
      node.drawH = node.h;
      node.strokeWidth = Math.min(40, Math.max(1, num(p.input.strokeWidth, 3)));
    }
    created.push(node);
    res.refs[p.ref] = p.id;
  }

  // Frames: subgraphs and the call title.
  const frames: WbNode[] = [];
  const frameAround = (title: string, members: WbNode[], color: WbColor): WbNode | null => {
    const b = boardBounds(members);
    if (!b) return null;
    return {
      id: ctx.newId(),
      type: 'frame',
      x: b.x - FRAME_PAD,
      y: b.y - FRAME_PAD - FRAME_HEAD,
      w: b.w + FRAME_PAD * 2,
      h: b.h + FRAME_PAD * 2 + FRAME_HEAD,
      text: title,
      color,
      createdBy: by,
      createdAt: now,
      updatedAt: now,
    };
  };
  for (const g of groups) {
    const members = created.filter((n) => g.refs.some((r) => res.refs[r] === n.id));
    const f = frameAround(g.title, members, 'blue');
    if (f) frames.push(f);
  }
  // Structured overview: every section becomes a titled frame holding a diagram and/or cards.
  const sectionEdges: WbEdge[] = [];
  const sections = (payload.sections ?? []).filter((sec) => sec && typeof sec.title === 'string').slice(0, 24);
  if (sections.length) {
    const blocks: { frame: WbNode; inner: WbNode[]; subFrames: WbNode[] }[] = [];
    for (const sec of sections) {
      const color = pick(sec.color, WB_COLORS) ?? 'gray';
      const inner: WbNode[] = [];
      const subFrames: WbNode[] = [];
      let top = 0;
      if (typeof sec.mermaid === 'string' && sec.mermaid.trim()) {
        const sub = applyWhiteboardOps(emptyWhiteboard(now), { mermaid: sec.mermaid }, ctx);
        const b = boardBounds(sub.board.nodes);
        if (b) {
          for (const n of sub.board.nodes) {
            n.x -= b.x;
            n.y -= b.y;
            (n.type === 'frame' ? subFrames : inner).push(n);
          }
          sectionEdges.push(...sub.board.edges);
          for (const [r, id] of Object.entries(sub.result.refs)) if (!(r in res.refs)) res.refs[r] = id;
          top = b.h + 28;
        }
      }
      const items = (sec.items ?? [])
        .map((it): WbNodeInput | null => {
          if (typeof it === 'string') return { text: it };
          if (!it || typeof it !== 'object') return null;
          if (it.type === 'draw') return null; // freehand needs points + position: use nodes instead
          const tbl = tableMarkdown(it.table);
          if (tbl) it = { ...it, text: [it.text?.trim(), tbl].filter(Boolean).join('\n\n') };
          const svgUrl = svgDataUrl(it.svg);
          if (svgUrl) it = { ...it, type: 'image', url: svgUrl };
          if (typeof it.text === 'string' || typeof it.url === 'string' || typeof it.title === 'string') {
            return { ...it, text: typeof it.text === 'string' ? it.text : '' };
          }
          return null;
        })
        .filter((it): it is WbNodeInput => !!it)
        .slice(0, 60);
      if (items.length) {
        const cols = Math.max(1, Math.min(4, Math.round(num(sec.columns, items.length <= 3 ? 1 : 2))));
        const types = items.map((it) => pick(it.type, WB_NODE_TYPES) ?? 'note');
        const cardW = Math.round(
          Math.min(420, Math.max(220, ...items.map((it, i) => num(it.w, estimateNodeSize(types[i]!, it.text ?? '', pickShape(it.shape)).w)))),
        );
        const heights = items.map((it, i) => {
          const t = types[i]!;
          if (t === 'image' || t === 'video' || t === 'link') {
            const est = estimateNodeSize(t, it.text ?? '');
            const posterH = t === 'link' && sanitizeMediaUrl(it.poster) ? 210 : est.h;
            return Math.round(num(it.h, posterH));
          }
          const wrapped = (it.text ?? '').split('\n').reduce((acc, l) => acc + Math.max(1, Math.ceil((l.length * 7.2) / (cardW - 32))), 0);
          return Math.round(num(it.h, Math.max(72, wrapped * 21 + 32)));
        });
        const gap = 20;
        for (let row = 0; row * cols < items.length; row++) {
          const rowH = Math.max(...heights.slice(row * cols, row * cols + cols));
          for (let c = 0; c < cols && row * cols + c < items.length; c++) {
            const i = row * cols + c;
            const it = items[i]!;
            const node: WbNode = {
              id: ctx.newId(),
              type: types[i]!,
              x: c * (cardW + gap),
              y: top,
              w: cardW,
              h: rowH,
              text: (it.text ?? '').slice(0, 20000),
              color: pick(it.color, WB_COLORS) ?? color,
              createdBy: by,
              createdAt: now,
              updatedAt: now,
            };
            const url = sanitizeMediaUrl(it.url);
            if (url) node.url = url;
            const poster = sanitizeMediaUrl(it.poster);
            if (poster) node.poster = poster;
            if (typeof it.title === 'string' && it.title.trim()) node.title = it.title.trim().slice(0, 400);
            const shape = types[i] === 'shape' ? pickShape(it.shape) ?? 'rounded' : undefined;
            if (shape) node.shape = shape;
            const fsz = fontSizeFor(it.size);
            if (fsz) node.fontSize = fsz;
            if (it.ref?.trim() && !(it.ref.trim() in res.refs)) res.refs[it.ref.trim()] = node.id;
            inner.push(node);
          }
          top += rowH + gap;
        }
      }
      const b = boardBounds(inner) ?? { x: 0, y: 0, w: 260, h: 60 };
      const frame: WbNode = {
        id: ctx.newId(),
        type: 'frame',
        x: b.x - FRAME_PAD,
        y: b.y - FRAME_PAD - FRAME_HEAD,
        w: Math.max(260, b.w + FRAME_PAD * 2),
        h: b.h + FRAME_PAD * 2 + FRAME_HEAD,
        text: sec.title.trim().slice(0, 200) || 'Abschnitt',
        color,
        createdBy: by,
        createdAt: now,
        updatedAt: now,
      };
      blocks.push({ frame, inner, subFrames });
    }
    const perRow = Math.max(1, Math.min(6, Math.round(num(payload.sectionColumns, Math.min(3, blocks.length)))));
    const before = boardBounds([...created, ...frames]);
    const existing = boardBounds(nodes);
    const pad = payload.title ? FRAME_PAD : 0;
    const head = payload.title ? FRAME_HEAD : 0;
    const ox = before ? before.x : existing ? existing.x + existing.w + 120 + pad : pad;
    let cy = before ? before.y + before.h + 80 : existing ? existing.y + head + pad : head + pad;
    const gapX = 56;
    const gapY = 64;
    for (let r = 0; r * perRow < blocks.length; r++) {
      const row = blocks.slice(r * perRow, r * perRow + perRow);
      const rowH = Math.max(...row.map((bl) => bl.frame.h));
      let cx = ox;
      for (const bl of row) {
        const dx = cx - bl.frame.x;
        const dy = cy - bl.frame.y;
        for (const n of [bl.frame, ...bl.subFrames, ...bl.inner]) {
          n.x = Math.round(n.x + dx);
          n.y = Math.round(n.y + dy);
        }
        bl.frame.h = rowH;
        frames.push(bl.frame, ...bl.subFrames);
        created.push(...bl.inner);
        cx += bl.frame.w + gapX;
      }
      cy += rowH + gapY;
    }
  }
  if (payload.title?.trim() && (created.length || frames.length)) {
    const f = frameAround(payload.title.trim(), [...created, ...frames], 'gray');
    if (f) frames.unshift(f);
  }
  // Frames go first so they render below their content.
  nodes = [...frames, ...nodes, ...created];
  for (const n of [...frames, ...created]) delete deleted[n.id];
  res.addedNodes.push(...frames.map((f) => f.id), ...created.map((n) => n.id));

  for (const e of sectionEdges) {
    edges.push(e);
    res.addedEdges.push(e.id);
  }
  for (const e of pendingEdges) {
    const from = resolve(e.from);
    const to = resolve(e.to);
    if (!from || !to) continue;
    const edge: WbEdge = { id: ctx.newId(), from, to, createdBy: by, createdAt: now, updatedAt: now };
    if (e.label) edge.label = String(e.label).slice(0, 500);
    if (e.style === 'dashed') edge.style = 'dashed';
    if (e.arrow === 'both' || e.arrow === 'none') edge.arrow = e.arrow;
    const route = pick(e.route, WB_ROUTES);
    if (route && route !== 'elbow') edge.route = route;
    const color = pick(e.color, WB_COLORS);
    if (color) edge.color = color;
    const fs = pick(e.fromSide, WB_SIDES);
    if (fs) edge.fromSide = fs;
    const ts = pick(e.toSide, WB_SIDES);
    if (ts) edge.toSide = ts;
    // Back edges of an auto-laid-out flow (loops like "nein → zurück") run around the side
    // instead of on top of the forward arrow.
    if (flowDir && !fs && !ts) {
      const a = created.find((n) => n.id === from);
      const b = created.find((n) => n.id === to);
      if (a && b) {
        const back = flowDir === 'LR' ? b.x + b.w / 2 < a.x + a.w / 2 - 1 : b.y + b.h / 2 < a.y + a.h / 2 - 1;
        if (back) edge.fromSide = edge.toSide = flowDir === 'LR' ? 'bottom' : 'right';
      }
    }
    edges.push(edge);
    res.addedEdges.push(edge.id);
  }

  const touched = [...frames, ...created];
  res.bounds = boardBounds(touched.length ? touched : nodes.filter((n) => res.updated.includes(n.id)));
  const next: Whiteboard = { version: 1, nodes, edges, deleted, updatedAt: now };
  if (skipped.size) res.lockedSkipped = [...skipped];
  res.counts = { nodes: nodes.length, edges: edges.length };
  if (!touched.length && !res.updated.length && !res.deleted.length && !res.addedEdges.length) {
    res.ok = false;
    res.detail = 'Nichts geändert: sections, nodes, edges, mermaid, update oder deleteIds angeben.';
  }
  return { board: next, result: res };
}

/** Compact view of a board for the AI (text truncated, frames listed per node). */
export function summarizeWhiteboard(board: Whiteboard, project: string | null, maxText = 240): WhiteboardSummary {
  const frames = board.nodes.filter((n) => n.type === 'frame');
  const inside = (n: WbNode, f: WbNode): boolean => n.x >= f.x && n.y >= f.y && n.x + n.w <= f.x + f.w && n.y + n.h <= f.y + f.h;
  return {
    project,
    counts: { nodes: board.nodes.length, edges: board.edges.length },
    bounds: boardBounds(board.nodes),
    nodes: board.nodes.map((n) => {
      const frame = n.type === 'frame' ? undefined : frames.find((f) => inside(n, f));
      return {
        id: n.id,
        type: n.type,
        text: n.text.length > maxText ? `${n.text.slice(0, maxText)}…` : n.text,
        ...(n.url ? { url: n.url } : {}),
        ...(n.poster ? { poster: n.poster } : {}),
        ...(n.title ? { title: n.title } : {}),
        x: n.x,
        y: n.y,
        w: n.w,
        h: n.h,
        ...(n.shape ? { shape: n.shape } : {}),
        ...(n.color ? { color: n.color } : {}),
        ...(n.fontSize ? { size: n.fontSize } : {}),
        ...(n.locked ? { locked: true } : {}),
        by: n.createdBy,
        ...(frame ? { frame: frame.id } : {}),
      };
    }),
    edges: board.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, ...(e.label ? { label: e.label } : {}), ...(e.fromSide ? { fromSide: e.fromSide } : {}), ...(e.toSide ? { toSide: e.toSide } : {}) })),
  };
}
