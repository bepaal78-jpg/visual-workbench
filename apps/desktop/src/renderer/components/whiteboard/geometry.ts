import type { WbColor, WbEdge, WbNode, Whiteboard } from '@visual-workbench/core';


export interface Pt {
  x: number;
  y: number;
}

export type Side = 'top' | 'right' | 'bottom' | 'left';

export const center = (n: WbNode): Pt => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 });

export function anchor(n: WbNode, side: Side): Pt {
  switch (side) {
    case 'top':
      return { x: n.x + n.w / 2, y: n.y };
    case 'bottom':
      return { x: n.x + n.w / 2, y: n.y + n.h };
    case 'left':
      return { x: n.x, y: n.y + n.h / 2 };
    default:
      return { x: n.x + n.w, y: n.y + n.h / 2 };
  }
}

const dir: Record<Side, Pt> = { top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };

/** Picks the facing sides of two boxes (vertical flow preferred when they overlap horizontally). */
export function pickSides(a: WbNode, b: WbNode): [Side, Side] {
  const ca = center(a);
  const cb = center(b);
  const dx = cb.x - ca.x;
  const dy = cb.y - ca.y;
  const gapX = Math.max(0, Math.abs(dx) - (a.w + b.w) / 2);
  const gapY = Math.max(0, Math.abs(dy) - (a.h + b.h) / 2);
  if (gapY >= gapX * 0.6 && gapY > 0) return dy > 0 ? ['bottom', 'top'] : ['top', 'bottom'];
  if (gapX > 0) return dx > 0 ? ['right', 'left'] : ['left', 'right'];
  return Math.abs(dy) > Math.abs(dx) ? (dy > 0 ? ['bottom', 'top'] : ['top', 'bottom']) : dx > 0 ? ['right', 'left'] : ['left', 'right'];
}

export interface EdgeGeometry {
  d: string;
  mid: Pt;
  start: Pt;
  end: Pt;
  endDir: Pt;
  startDir: Pt;
}

/** Smooth cubic connector between two nodes (or a node and a free point while dragging). */
export function edgePath(a: WbNode, b: WbNode | Pt): EdgeGeometry {
  let s1: Side;
  let s2: Side | null = null;
  let end: Pt;
  if ('w' in b) {
    [s1, s2] = pickSides(a, b);
    end = anchor(b, s2);
  } else {
    const ca = center(a);
    const dx = b.x - ca.x;
    const dy = b.y - ca.y;
    s1 = Math.abs(dy) * a.w > Math.abs(dx) * a.h ? (dy > 0 ? 'bottom' : 'top') : dx > 0 ? 'right' : 'left';
    end = b;
  }
  const start = anchor(a, s1);
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const k = Math.max(24, Math.min(140, dist * 0.42));
  const d1 = dir[s1];
  const d2 = s2 ? dir[s2] : { x: -(end.x - start.x) / (dist || 1), y: -(end.y - start.y) / (dist || 1) };
  const c1 = { x: start.x + d1.x * k, y: start.y + d1.y * k };
  const c2 = { x: end.x + d2.x * k, y: end.y + d2.y * k };
  const t = 0.5;
  const mt = 1 - t;
  const mid = {
    x: mt ** 3 * start.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t ** 3 * end.x,
    y: mt ** 3 * start.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t ** 3 * end.y,
  };
  return {
    d: `M ${start.x} ${start.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${end.x} ${end.y}`,
    mid,
    start,
    end,
    endDir: { x: -d2.x, y: -d2.y },
    startDir: { x: -d1.x, y: -d1.y },
  };
}

/** Slim arrow head with a notched back (tip on the node border). */
export function arrowHead(tip: Pt, direction: Pt, size = 10): string {
  const len = Math.hypot(direction.x, direction.y) || 1;
  const ux = direction.x / len;
  const uy = direction.y / len;
  const bx = tip.x - ux * size;
  const by = tip.y - uy * size;
  const px = -uy * size * 0.5;
  const py = ux * size * 0.5;
  const nx = tip.x - ux * size * 0.72;
  const ny = tip.y - uy * size * 0.72;
  return `M ${tip.x} ${tip.y} L ${bx + px} ${by + py} L ${nx} ${ny} L ${bx - px} ${by - py} Z`;
}

/* ------------------------------------------------------------ routing */

const STUB = 22;
const RADIUS = 12;

/** Ports on a side: centred, or spread along the side when several connectors share it. */
function sideAnchor(n: WbNode, side: Side, offset: number): Pt {
  const p = anchor(n, side);
  if (!offset) return p;
  return side === 'top' || side === 'bottom' ? { x: p.x + offset, y: p.y } : { x: p.x, y: p.y + offset };
}

/** Right-angled route between two ports leaving in directions d1 / arriving against d2. */
function elbowPoints(start: Pt, d1: Pt, end: Pt, d2: Pt, a: WbNode, b: WbNode): Pt[] {
  const vertical1 = d1.x === 0;
  const vertical2 = d2.x === 0;
  const p1 = { x: start.x + d1.x * STUB, y: start.y + d1.y * STUB };
  const p2 = { x: end.x + d2.x * STUB, y: end.y + d2.y * STUB };
  if (vertical1 && vertical2) {
    if (Math.abs(start.x - end.x) < 1.5) return [start, end];
    if ((end.y - start.y) * d1.y > STUB) {
      const my = Math.round((start.y + end.y) / 2);
      return [start, { x: start.x, y: my }, { x: end.x, y: my }, end];
    }
    const mx = Math.abs(start.x - end.x) > (a.w + b.w) / 2 ? (start.x + end.x) / 2 : Math.max(a.x + a.w, b.x + b.w) + STUB;
    return [start, p1, { x: mx, y: p1.y }, { x: mx, y: p2.y }, p2, end];
  }
  if (!vertical1 && !vertical2) {
    if (Math.abs(start.y - end.y) < 1.5) return [start, end];
    if ((end.x - start.x) * d1.x > STUB) {
      const mx = Math.round((start.x + end.x) / 2);
      return [start, { x: mx, y: start.y }, { x: mx, y: end.y }, end];
    }
    const my = Math.abs(start.y - end.y) > (a.h + b.h) / 2 ? (start.y + end.y) / 2 : Math.max(a.y + a.h, b.y + b.h) + STUB;
    return [start, p1, { x: p1.x, y: my }, { x: p2.x, y: my }, p2, end];
  }
  // One vertical, one horizontal: a single corner when it lies on both ways.
  const corner = vertical1 ? { x: start.x, y: end.y } : { x: end.x, y: start.y };
  const ok1 = vertical1 ? (corner.y - start.y) * d1.y > 0 : (corner.x - start.x) * d1.x > 0;
  const ok2 = vertical2 ? (corner.y - end.y) * d2.y > 0 : (corner.x - end.x) * d2.x > 0;
  if (ok1 && ok2) return [start, corner, end];
  return vertical1 ? [start, p1, { x: p2.x, y: p1.y }, p2, end] : [start, p1, { x: p1.x, y: p2.y }, p2, end];
}

/** Polyline → SVG path with rounded corners. */
function roundedPath(pts: Pt[]): string {
  const clean: Pt[] = [];
  for (const p of pts) {
    const last = clean[clean.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.5 && Math.abs(last.y - p.y) < 0.5) continue;
    // drop the middle of three collinear points
    const prev = clean[clean.length - 2];
    if (prev && last && ((Math.abs(prev.x - last.x) < 0.5 && Math.abs(last.x - p.x) < 0.5) || (Math.abs(prev.y - last.y) < 0.5 && Math.abs(last.y - p.y) < 0.5))) clean.pop();
    clean.push(p);
  }
  if (clean.length < 2) return '';
  let d = `M ${clean[0]!.x} ${clean[0]!.y}`;
  for (let i = 1; i < clean.length - 1; i++) {
    const a = clean[i - 1]!;
    const c = clean[i]!;
    const b = clean[i + 1]!;
    const r = Math.min(RADIUS, Math.hypot(c.x - a.x, c.y - a.y) / 2, Math.hypot(b.x - c.x, b.y - c.y) / 2);
    const u1 = unit(a, c);
    const u2 = unit(c, b);
    d += ` L ${c.x - u1.x * r} ${c.y - u1.y * r} Q ${c.x} ${c.y} ${c.x + u2.x * r} ${c.y + u2.y * r}`;
  }
  const last = clean[clean.length - 1]!;
  return `${d} L ${last.x} ${last.y}`;
}

function trimTowards(p: Pt, toward: Pt, by: number): Pt {
  const l = Math.hypot(toward.x - p.x, toward.y - p.y);
  if (l <= by * 2) return p;
  return { x: p.x + ((toward.x - p.x) * by) / l, y: p.y + ((toward.y - p.y) * by) / l };
}

function unit(a: Pt, b: Pt): Pt {
  const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
}

/** Point at half the polyline length (label position). */
function halfway(pts: Pt[]): Pt {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  let left = total / 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    if (l >= left && l > 0) return { x: a.x + ((b.x - a.x) * left) / l, y: a.y + ((b.y - a.y) * left) / l };
    left -= l;
  }
  return pts[0] ?? { x: 0, y: 0 };
}

/* ------------------------------------------------- obstacle avoidance */

const CLEAR = 16; // gap kept between a connector and any card it passes
const BEND = 48; // cost of one extra corner, in px of length

type Box = { x0: number; y0: number; x1: number; y1: number };

const inside = (b: Box, x: number, y: number): boolean => x > b.x0 + 0.5 && x < b.x1 - 0.5 && y > b.y0 + 0.5 && y < b.y1 - 0.5;

function segmentHits(p: Pt, q: Pt, boxes: Box[]): boolean {
  const x0 = Math.min(p.x, q.x);
  const x1 = Math.max(p.x, q.x);
  const y0 = Math.min(p.y, q.y);
  const y1 = Math.max(p.y, q.y);
  for (const b of boxes) {
    if (x1 <= b.x0 + 0.5 || x0 >= b.x1 - 0.5 || y1 <= b.y0 + 0.5 || y0 >= b.y1 - 0.5) continue;
    return true;
  }
  return false;
}

function pathHits(pts: Pt[], boxes: Box[]): boolean {
  for (let i = 1; i < pts.length; i++) if (segmentHits(pts[i - 1]!, pts[i]!, boxes)) return true;
  return false;
}

/** Tiny binary heap keyed by f. */
class Heap {
  private items: { f: number; k: number }[] = [];
  get size(): number {
    return this.items.length;
  }
  push(f: number, k: number): void {
    const a = this.items;
    a.push({ f, k });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p]!.f <= a[i]!.f) break;
      [a[p], a[i]] = [a[i]!, a[p]!];
      i = p;
    }
  }
  pop(): number {
    const a = this.items;
    const top = a[0]!.k;
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l]!.f < a[m]!.f) m = l;
        if (r < a.length && a[r]!.f < a[m]!.f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!];
        i = m;
      }
    }
    return top;
  }
}

const DIRS: Pt[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

/**
 * Orthogonal route from p1 (leaving along d1) to p2 (arriving along arrive) around the boxes:
 * A* over the grid of all box borders and channel middles, few corners preferred.
 */
function detour(p1: Pt, d1: Pt, p2: Pt, arrive: Pt, boxes: Box[], used: Box[]): Pt[] | null {
  const xsSet = new Set<number>([p1.x, p2.x]);
  const ysSet = new Set<number>([p1.y, p2.y]);
  for (const b of boxes) {
    xsSet.add(b.x0);
    xsSet.add(b.x1);
    ysSet.add(b.y0);
    ysSet.add(b.y1);
  }
  const withMiddles = (set: Set<number>): number[] => {
    const v = [...set].sort((a, b) => a - b);
    const out: number[] = [];
    for (let i = 0; i < v.length; i++) {
      out.push(v[i]!);
      if (i + 1 < v.length && v[i + 1]! - v[i]! > 8) out.push(Math.round((v[i]! + v[i + 1]!) / 2));
    }
    return out;
  };
  const xs = withMiddles(xsSet);
  const ys = withMiddles(ysSet);
  const W = xs.length;
  const H = ys.length;
  if (W * H > 90_000) return null;
  // Half-step lattice (grid points and the middles between them), rasterised once.
  const W2 = W * 2 - 1;
  const H2 = H * 2 - 1;
  const X2 = new Float64Array(W2);
  const Y2 = new Float64Array(H2);
  for (let k = 0; k < W2; k++) X2[k] = k % 2 ? (xs[(k - 1) / 2]! + xs[(k + 1) / 2]!) / 2 : xs[k / 2]!;
  for (let k = 0; k < H2; k++) Y2[k] = k % 2 ? (ys[(k - 1) / 2]! + ys[(k + 1) / 2]!) / 2 : ys[k / 2]!;
  const firstAbove = (arr: Float64Array, v: number): number => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (arr[m]! > v) hi = m;
      else lo = m + 1;
    }
    return lo;
  };
  const paint = (grid: Uint8Array, x0: number, y0: number, x1: number, y1: number): void => {
    const i0 = firstAbove(X2, x0);
    const j0 = firstAbove(Y2, y0);
    for (let j = j0; j < H2 && Y2[j]! < y1; j++) for (let i = i0; i < W2 && X2[i]! < x1; i++) grid[j * W2 + i] = 1;
  };
  const blocked = new Uint8Array(W2 * H2);
  for (const b of boxes) paint(blocked, b.x0 + 0.5, b.y0 + 0.5, b.x1 - 0.5, b.y1 - 0.5);
  const busy = new Uint8Array(W2 * H2);
  for (const u of used) paint(busy, u.x0 - 0.01, u.y0 - 0.01, u.x1 + 0.01, u.y1 + 0.01);
  const free = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) free[j * W + i] = blocked[j * 2 * W2 + i * 2] ? 0 : 1;
  const si = xs.indexOf(p1.x);
  const sj = ys.indexOf(p1.y);
  const ti = xs.indexOf(p2.x);
  const tj = ys.indexOf(p2.y);
  if (si < 0 || sj < 0 || ti < 0 || tj < 0) return null;
  free[sj * W + si] = 1;
  free[tj * W + ti] = 1;
  const dirIndex = (d: Pt): number => DIRS.findIndex((q) => q.x === d.x && q.y === d.y);
  const N = W * H * 4;
  const g = new Float64Array(N).fill(Infinity);
  const from = new Int32Array(N).fill(-1);
  const heap = new Heap();
  const start = (sj * W + si) * 4 + Math.max(0, dirIndex(d1));
  g[start] = 0;
  heap.push(0, start);
  const arriveIdx = dirIndex(arrive);
  let best = -1;
  while (heap.size) {
    const k = heap.pop();
    const cell = k >> 2;
    const di = k & 3;
    const i = cell % W;
    const j = (cell / W) | 0;
    if (i === ti && j === tj) {
      best = k;
      if (di === arriveIdx) break;
      // arriving from the side costs one more corner; keep looking a little
      continue;
    }
    const gk = g[k]!;
    for (let nd = 0; nd < 4; nd++) {
      const d = DIRS[nd]!;
      if (d.x === -DIRS[di]!.x && d.y === -DIRS[di]!.y) continue; // no U-turn on the spot
      const ni = i + d.x;
      const nj = j + d.y;
      if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
      if (!free[nj * W + ni]) continue;
      const ax = xs[i]!;
      const ay = ys[j]!;
      const bx = xs[ni]!;
      const by = ys[nj]!;
      const mid = (j + nj) * W2 + (i + ni);
      if (blocked[mid]) continue;
      const len = Math.abs(bx - ax) + Math.abs(by - ay);
      let cost = gk + len + (nd !== di ? BEND : 0) + (busy[mid] ? len * 0.6 : 0);
      if (ni === ti && nj === tj && nd !== arriveIdx) cost += BEND;
      const nk = (nj * W + ni) * 4 + nd;
      if (cost >= g[nk]!) continue;
      g[nk] = cost;
      from[nk] = k;
      heap.push(cost + Math.abs(xs[ti]! - bx) + Math.abs(ys[tj]! - by), nk);
    }
  }
  if (best < 0) return null;
  const cells: Pt[] = [];
  for (let k = best; k >= 0; k = from[k]!) {
    const cell = k >> 2;
    cells.push({ x: xs[cell % W]!, y: ys[(cell / W) | 0]! });
    if (k === start) break;
  }
  return cells.reverse();
}

const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];

/** Cards around a connector (inflated by CLEAR); its own two cards are not in the list. */
function nearbyBoxes(cards: WbNode[], a: WbNode, b: WbNode): Box[] {
  const reach = { x0: Math.min(a.x, b.x) - 500, y0: Math.min(a.y, b.y) - 500, x1: Math.max(a.x + a.w, b.x + b.w) + 500, y1: Math.max(a.y + a.h, b.y + b.h) + 500 };
  const boxes: Box[] = [];
  for (const n of cards) {
    if (n.id === a.id || n.id === b.id) continue;
    if (n.x > reach.x1 || n.x + n.w < reach.x0 || n.y > reach.y1 || n.y + n.h < reach.y0) continue;
    boxes.push({ x0: n.x - CLEAR, y0: n.y - CLEAR, x1: n.x + n.w + CLEAR, y1: n.y + n.h + CLEAR });
  }
  return boxes;
}

/** One way around the cards between two ports, with its cost (length, corners, tight gaps). */
function routeAround(start: Pt, d1: Pt, end: Pt, d2: Pt, boxes: Box[], own: Box[], used: Box[]): { pts: Pt[]; cost: number } | null {
  const p1 = { x: start.x + d1.x * STUB, y: start.y + d1.y * STUB };
  const p2 = { x: end.x + d2.x * STUB, y: end.y + d2.y * STUB };
  // A port opening into a narrow gap: that neighbour is only kept at its real edge, at a price.
  let squeeze = 0;
  const local = boxes.map((b) => {
    if (!inside(b, p1.x, p1.y) && !inside(b, p2.x, p2.y)) return b;
    const raw = { x0: b.x0 + CLEAR - 2, y0: b.y0 + CLEAR - 2, x1: b.x1 - CLEAR + 2, y1: b.y1 - CLEAR + 2 };
    squeeze += 400;
    return raw;
  });
  if ([...local, ...own].some((b) => inside(b, p1.x, p1.y) || inside(b, p2.x, p2.y))) return null;
  const way = detour(p1, d1, p2, { x: -d2.x, y: -d2.y }, [...local, ...own], used);
  if (!way) return null;
  const pts = [start, ...way, end];
  let cost = squeeze;
  for (let i = 1; i < pts.length; i++) {
    cost += Math.abs(pts[i]!.x - pts[i - 1]!.x) + Math.abs(pts[i]!.y - pts[i - 1]!.y);
    if (i > 1) {
      const u = unit(pts[i - 2]!, pts[i - 1]!);
      const v = unit(pts[i - 1]!, pts[i]!);
      if (Math.abs(u.x - v.x) > 0.01 || Math.abs(u.y - v.y) > 0.01) cost += BEND;
    }
  }
  return { pts, cost };
}

const spreadable = (n: WbNode): boolean => n.type !== 'shape' || !n.shape || ['rect', 'rounded', 'pill', 'cylinder'].includes(n.shape);

/**
 * Geometry for every connector of a board: ports facing each other, several connectors on one
 * side spread apart (ordered by where they go, so they do not cross), routed per edge.route.
 */
export function routeEdges(edges: WbEdge[], byId: Map<string, WbNode>, opts: { avoid?: boolean } = {}): Map<string, EdgeGeometry> {
  type End = { edge: WbEdge; node: WbNode; other: WbNode; side: Side; isStart: boolean };
  const sides = new Map<string, [Side, Side]>();
  const groups = new Map<string, End[]>();
  for (const e of edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b || a.id === b.id) continue;
    const auto = pickSides(a, b);
    const pair: [Side, Side] = [e.fromSide ?? auto[0], e.toSide ?? auto[1]];
    sides.set(e.id, pair);
    for (const end of [
      { edge: e, node: a, other: b, side: pair[0], isStart: true },
      { edge: e, node: b, other: a, side: pair[1], isStart: false },
    ]) {
      const key = `${end.node.id}:${end.side}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(end);
    }
  }
  const offsets = new Map<string, number>(); // `${edgeId}:s|e`
  for (const list of groups.values()) {
    if (list.length < 2 || !spreadable(list[0]!.node)) continue;
    const n = list[0]!.node;
    const horizontalSide = list[0]!.side === 'top' || list[0]!.side === 'bottom';
    const length = horizontalSide ? n.w : n.h;
    list.sort((p, q) => {
      const cp = center(p.other);
      const cq = center(q.other);
      return horizontalSide ? cp.x - cq.x : cp.y - cq.y;
    });
    const step = Math.min(26, (length * 0.7) / list.length);
    list.forEach((end, i) => offsets.set(`${end.edge.id}:${end.isStart ? 's' : 'e'}`, (i - (list.length - 1) / 2) * step));
  }
  const out = new Map<string, EdgeGeometry>();
  const cards = [...byId.values()].filter((n) => n.type !== 'frame');
  const used: Box[] = [];
  for (const e of edges) {
    const pair = sides.get(e.id);
    if (!pair) continue;
    const a = byId.get(e.from)!;
    const b = byId.get(e.to)!;
    const start = sideAnchor(a, pair[0], offsets.get(`${e.id}:s`) ?? 0);
    const end = sideAnchor(b, pair[1], offsets.get(`${e.id}:e`) ?? 0);
    const d1 = dir[pair[0]];
    const d2 = dir[pair[1]];
    const route = e.route ?? 'elbow';
    if (route === 'curve') {
      out.set(e.id, curveBetween(start, d1, end, d2));
      continue;
    }
    let pts = route === 'straight' ? [start, end] : elbowPoints(start, d1, end, d2, a, b);
    if (route === 'elbow' && opts.avoid !== false) {
      const boxes = nearbyBoxes(cards, a, b);
      const own = [a, b].map((n) => ({ x0: n.x - 1, y0: n.y - 1, x1: n.x + n.w + 1, y1: n.y + n.h + 1 }));
      if (pathHits(pts, boxes) || pathHits(pts.slice(1, -1), own)) {
        // Try the planned ports first, then every other pair of sides; keep the cheapest clean way.
        let best: { pts: Pt[]; cost: number } | null = null;
        const tries: [Pt, Pt, Pt, Pt][] = [[start, d1, end, d2]];
        for (const s1 of SIDES) for (const s2 of SIDES) if (s1 !== pair[0] || s2 !== pair[1]) tries.push([anchor(a, s1), dir[s1], anchor(b, s2), dir[s2]]);
        const direct = Math.abs(end.x - start.x) + Math.abs(end.y - start.y);
        for (const [s, sd, t, td] of tries) {
          const way = routeAround(s, sd, t, td, boxes, own, used);
          if (way && (!best || way.cost < best.cost)) best = way;
          // the planned ports found a short, plain way: good enough
          if (best && best.cost <= direct * 1.25 + BEND * 2) break;
        }
        if (best) pts = best.pts;
      }
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1]!;
        const q = pts[i]!;
        used.push({ x0: Math.min(p.x, q.x) - 3, y0: Math.min(p.y, q.y) - 3, x1: Math.max(p.x, q.x) + 3, y1: Math.max(p.y, q.y) + 3 });
      }
    }
    const last = pts[pts.length - 1]!;
    const prev = pts[pts.length - 2]!;
    const first = pts[0]!;
    const second = pts[1]!;
    // The line stops inside the arrow head instead of poking through its tip.
    const arrow = e.arrow ?? 'end';
    const drawn = pts.slice();
    if (arrow !== 'none') drawn[drawn.length - 1] = trimTowards(last, prev, 6);
    if (arrow === 'both') drawn[0] = trimTowards(first, second, 6);
    out.set(e.id, {
      d: roundedPath(drawn),
      mid: halfway(pts),
      start: first,
      end: last,
      endDir: unit(prev, last),
      startDir: unit(second, first),
    });
  }
  return out;
}

function curveBetween(start: Pt, d1: Pt, end: Pt, d2: Pt): EdgeGeometry {
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const k = Math.max(24, Math.min(140, dist * 0.42));
  const c1 = { x: start.x + d1.x * k, y: start.y + d1.y * k };
  const c2 = { x: end.x + d2.x * k, y: end.y + d2.y * k };
  const mid = { x: 0.125 * start.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * end.x, y: 0.125 * start.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * end.y };
  return { d: `M ${start.x} ${start.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${end.x} ${end.y}`, mid, start, end, endDir: { x: -d2.x, y: -d2.y }, startDir: { x: -d1.x, y: -d1.y } };
}

export function rectsIntersect(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function containsRect(outer: WbNode, inner: WbNode): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/** Topmost node at a world point (frames only by their title bar or when nothing else hits). */
export function nodeAt(board: Whiteboard, p: Pt): WbNode | null {
  for (let i = board.nodes.length - 1; i >= 0; i--) {
    const n = board.nodes[i]!;
    if (n.type === 'frame') continue;
    if (p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h) return n;
  }
  for (let i = board.nodes.length - 1; i >= 0; i--) {
    const n = board.nodes[i]!;
    if (n.type !== 'frame') continue;
    if (p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + 36) return n;
  }
  return null;
}

/** Edge style per color (dark theme). */
export const EDGE_COLOR: Record<WbColor, string> = {
  gray: '#8b8f98',
  blue: '#6b8cff',
  green: '#34d399',
  yellow: '#facc15',
  orange: '#fb923c',
  red: '#f87171',
  purple: '#a78bfa',
  pink: '#f472b6',
  teal: '#2dd4bf',
};

/** Card fills for notes/shapes/frames (tinted on the dark canvas). */
export const NODE_COLOR: Record<WbColor, { bg: string; border: string; ink: string; note: string }> = {
  gray: { bg: 'rgb(255 255 255 / 0.05)', border: 'rgb(255 255 255 / 0.22)', ink: '#e5e7eb', note: '#2a2c31' },
  blue: { bg: 'rgb(99 132 255 / 0.14)', border: 'rgb(110 140 255 / 0.6)', ink: '#dbe4ff', note: '#1f2a4d' },
  green: { bg: 'rgb(52 211 153 / 0.13)', border: 'rgb(52 211 153 / 0.55)', ink: '#d1fae5', note: '#163a2f' },
  yellow: { bg: 'rgb(250 204 21 / 0.13)', border: 'rgb(250 204 21 / 0.55)', ink: '#fef3c7', note: '#3d3413' },
  orange: { bg: 'rgb(251 146 60 / 0.13)', border: 'rgb(251 146 60 / 0.55)', ink: '#ffedd5', note: '#40281a' },
  red: { bg: 'rgb(248 113 113 / 0.13)', border: 'rgb(248 113 113 / 0.55)', ink: '#fee2e2', note: '#421f22' },
  purple: { bg: 'rgb(167 139 250 / 0.14)', border: 'rgb(167 139 250 / 0.6)', ink: '#ede9fe', note: '#2e2550' },
  pink: { bg: 'rgb(244 114 182 / 0.13)', border: 'rgb(244 114 182 / 0.55)', ink: '#fce7f3', note: '#422036' },
  teal: { bg: 'rgb(45 212 191 / 0.13)', border: 'rgb(45 212 191 / 0.55)', ink: '#ccfbf1', note: '#143936' },
};

export function edgeLabelText(e: WbEdge): string {
  return e.label ?? '';
}
