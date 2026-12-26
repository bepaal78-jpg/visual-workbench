import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  ArrowRight,
  Copy,
  CornerDownRight,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Link2,
  Slash,
  Frame,
  Hand,
  Maximize,
  Minus,
  MousePointer2,
  Plus,
  Redo2,
  Spline,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  X,
  Lock,
  LockOpen,
  PenLine,
} from 'lucide-react';
import {
  boardBounds,
  domainOfUrl,
  emptyWhiteboard,
  estimateNodeSize,
  mergeWhiteboards,
  normalizeWhiteboard,
  parseVideoEmbed,
  sanitizeMediaUrl,
  WB_COLORS,
  type WbColor,
  type WbEdge,
  type WbNode,
  type WbNodeType,
  type WbShape,
  type Whiteboard,
} from '@visual-workbench/core';
import { cn } from '../../lib/format';
import { Button, IconButton, ModalShell, Select, TextInput, Z_INDEX } from '../ui';
import { useWorkbenchState } from '../../state/WorkbenchContext';
import { takePendingReveal, setWhiteboardSlot, useWorkbenchPage } from '../../state/workbenchPage';
import type { WhiteboardInfo } from '../../../preload/api';
import { MarkdownLite, toggleTaskLine } from './markdownLite';
import { arrowHead, containsRect, edgePath, EDGE_COLOR, NODE_COLOR, nodeAt, rectsIntersect, routeEdges, type EdgeGeometry, type Pt, type Side } from './geometry';

type Tool = 'select' | 'hand' | 'note' | 'shape' | 'text' | 'frame' | 'connect' | 'draw';
interface View {
  x: number;
  y: number;
  zoom: number;
}
type Corner = 'nw' | 'ne' | 'sw' | 'se';

type Drag =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'move'; start: Pt; origin: Map<string, Pt>; snap: Whiteboard; moved: boolean }
  | { kind: 'marquee'; start: Pt; additive: boolean; base: Set<string> }
  | { kind: 'resize'; id: string; corner: Corner; start: Pt; orig: WbNode; snap: Whiteboard }
  | { kind: 'connect'; from: string }
  | { kind: 'create'; type: WbNodeType; start: Pt }
  | { kind: 'draw'; pts: Pt[] };

const COLOR_LABEL: Record<WbColor, string> = {
  gray: 'Grau',
  blue: 'Blau',
  green: 'Grün',
  yellow: 'Gelb',
  orange: 'Orange',
  red: 'Rot',
  purple: 'Lila',
  pink: 'Pink',
  teal: 'Türkis',
};
const MIN_ZOOM = 0.02;
const MAX_ZOOM = 3;
const SAVE_DELAY = 350;
const HISTORY_MAX = 120;

let stampSeed = 0;
const stamp = (): number => (stampSeed = Math.max(Date.now(), stampSeed + 1));
const newId = (): string => `wb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const clampZoom = (z: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
const isTyping = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable);
};

/** Undo/redo for a synced board: restored items get a fresh timestamp so the LWW merge keeps them. */
function restoreSnapshot(current: Whiteboard, snap: Whiteboard): Whiteboard {
  const now = stamp();
  const deleted = { ...current.deleted };
  const snapIds = new Set([...snap.nodes.map((n) => n.id), ...snap.edges.map((e) => e.id)]);
  for (const x of [...current.nodes, ...current.edges]) if (!snapIds.has(x.id)) deleted[x.id] = now;
  const curN = new Map(current.nodes.map((n) => [n.id, n]));
  const curE = new Map(current.edges.map((e) => [e.id, e]));
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const nodes = snap.nodes.map((n) => {
    const c = curN.get(n.id);
    if (c && same(c, n)) return c;
    delete deleted[n.id];
    return { ...n, updatedAt: now };
  });
  const edges = snap.edges.map((e) => {
    const c = curE.get(e.id);
    if (c && same(c, e)) return c;
    delete deleted[e.id];
    return { ...e, updatedAt: now };
  });
  return { version: 1, nodes, edges, deleted, updatedAt: now };
}

const TOOLS: { id: Tool; label: string; key: string; icon: ReactNode }[] = [
  { id: 'select', label: 'Auswählen', key: 'V', icon: <MousePointer2 size={15} /> },
  { id: 'hand', label: 'Verschieben', key: 'H', icon: <Hand size={15} /> },
  { id: 'note', label: 'Notiz', key: 'N', icon: <StickyNote size={15} /> },
  { id: 'shape', label: 'Form', key: 'R', icon: <Square size={15} /> },
  { id: 'text', label: 'Text', key: 'T', icon: <Type size={15} /> },
  { id: 'frame', label: 'Rahmen', key: 'F', icon: <Frame size={15} /> },
  { id: 'connect', label: 'Verbinden', key: 'C', icon: <Spline size={15} /> },
  { id: 'draw', label: 'Stift', key: 'P', icon: <PenLine size={15} /> },
];

const SHAPES: { id: WbShape; label: string }[] = [
  { id: 'rounded', label: 'Abgerundet' },
  { id: 'rect', label: 'Rechteck' },
  { id: 'pill', label: 'Pille' },
  { id: 'ellipse', label: 'Ellipse' },
  { id: 'diamond', label: 'Raute' },
  { id: 'hexagon', label: 'Sechseck' },
  { id: 'parallelogram', label: 'Parallelogramm' },
  { id: 'cylinder', label: 'Datenbank' },
  { id: 'document', label: 'Dokument' },
  { id: 'queue', label: 'Warteschlange' },
  { id: 'cloud', label: 'Wolke' },
  { id: 'person', label: 'Person' },
];

/* -------------------------------------------------------------------------- */

export function WhiteboardCanvas() {
  const { api, state } = useWorkbenchState();
  const { activeBoard, unseenBoard } = useWorkbenchPage();
  const projectSig = `${state.config.projectPath ?? ''}|${state.remoteProject?.remotePath ?? ''}`;
  const [info, setInfo] = useState<Omit<WhiteboardInfo, 'board'> | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [board, setBoardState] = useState<Whiteboard>(() => emptyWhiteboard());
  const [claim, setClaim] = useState<{ x: number; y: number; w: number; h: number; label?: string } | null>(null);
  const boardRef = useRef(board);
  const infoRef = useRef(info);
  infoRef.current = info;
  const setBoard = useCallback((next: Whiteboard | ((prev: Whiteboard) => Whiteboard)) => {
    setBoardState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      boardRef.current = value;
      return value;
    });
  }, []);

  /* ---------------- load + live updates ---------------- */
  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    if (!api.getWhiteboard) {
      setLoaded(true);
      return;
    }
    void api.getWhiteboard(activeBoard).then(
      (res) => {
        if (cancelled) return;
        if (res) {
          setInfo({ key: res.key, slot: res.slot ?? activeBoard, project: res.project, name: res.name });
          setBoard(normalizeWhiteboard(res.board));
        } else {
          setInfo(null);
          setBoard(emptyWhiteboard());
        }
        undoRef.current = [];
        redoRef.current = [];
        setSelection(new Set());
        setSelectedEdge(null);
        setLoaded(true);
      },
      () => !cancelled && setLoaded(true),
    );
    return () => {
      cancelled = true;
    };
  }, [api, projectSig, activeBoard, setBoard]);

  useEffect(() => {
    if (!api.onWhiteboard) return;
    return api.onWhiteboard((ev) => {
      if (ev.key !== infoRef.current?.key) return;
      if (ev.claim !== undefined) setClaim(ev.claim);
      if (ev.board) setBoard((prev) => mergeWhiteboards(prev, normalizeWhiteboard(ev.board)).merged);
    });
  }, [api, setBoard]);

  /* ---------------- saving ---------------- */
  const saveTimer = useRef<number | null>(null);
  const flush = useCallback(() => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const key = infoRef.current?.key;
    if (!key || !api.saveWhiteboard) return;
    void api.saveWhiteboard(key, boardRef.current).catch(() => undefined);
  }, [api]);
  const scheduleSave = useCallback(() => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(flush, SAVE_DELAY);
  }, [flush]);
  useEffect(() => () => flush(), [flush, info?.key]);

  /* ---------------- history ---------------- */
  const undoRef = useRef<Whiteboard[]>([]);
  const redoRef = useRef<Whiteboard[]>([]);
  const [, bumpHistory] = useState(0);
  const [mediaDialog, setMediaDialog] = useState<'image' | 'video' | 'link' | null>(null);
  const remember = useCallback((snap: Whiteboard) => {
    undoRef.current.push(snap);
    if (undoRef.current.length > HISTORY_MAX) undoRef.current.shift();
    redoRef.current = [];
    bumpHistory((x) => x + 1);
  }, []);
  /** A finished user change: remember the board before it, apply, save. */
  const commit = useCallback(
    (fn: (prev: Whiteboard) => Whiteboard) => {
      const before = boardRef.current;
      const next = fn(before);
      if (next === before) return;
      remember(before);
      setBoard({ ...next, updatedAt: stamp() });
      scheduleSave();
    },
    [remember, scheduleSave, setBoard],
  );
  const undo = useCallback(() => {
    const snap = undoRef.current.pop();
    if (!snap) return;
    redoRef.current.push(boardRef.current);
    setBoard(restoreSnapshot(boardRef.current, snap));
    bumpHistory((x) => x + 1);
    scheduleSave();
  }, [scheduleSave, setBoard]);
  const redo = useCallback(() => {
    const snap = redoRef.current.pop();
    if (!snap) return;
    undoRef.current.push(boardRef.current);
    setBoard(restoreSnapshot(boardRef.current, snap));
    bumpHistory((x) => x + 1);
    scheduleSave();
  }, [scheduleSave, setBoard]);

  const addMediaNode = useCallback(
    (input: { type: 'image' | 'video' | 'link'; url: string; title?: string; text?: string; poster?: string }) => {
      const safeUrl = sanitizeMediaUrl(input.url);
      if (!safeUrl) return;
      const safePoster = sanitizeMediaUrl(input.poster);
      const caption = (input.text ?? '').trim();
      const title = (input.title ?? '').trim() || undefined;
      const est = estimateNodeSize(input.type, caption);
      const w = est.w;
      const h = input.type === 'link' && safePoster ? Math.max(est.h, 210) : est.h;
      const el = containerRef.current;
      const v = viewRef.current;
      const cx = el ? (el.clientWidth / 2 - v.x) / v.zoom : 200;
      const cy = el ? (el.clientHeight / 2 - v.y) / v.zoom : 200;
      const now = stamp();
      const node: WbNode = {
        id: newId(),
        type: input.type,
        x: Math.round(cx - w / 2),
        y: Math.round(cy - h / 2),
        w,
        h,
        text: caption,
        url: safeUrl,
        ...(safePoster ? { poster: safePoster } : {}),
        ...(title ? { title } : {}),
        color: input.type === 'video' ? 'purple' : input.type === 'image' ? 'teal' : 'blue',
        createdBy: 'user',
        createdAt: now,
        updatedAt: now,
      };
      commit((prev) => ({ ...prev, nodes: [...prev.nodes, node] }));
      setSelection(new Set([node.id]));
      setSelectedEdge(null);
      setTool('select');
      setMediaDialog(null);
    },
    [commit],
  );

  /* ---------------- view ---------------- */
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [view, setViewState] = useState<View>({ x: 80, y: 80, zoom: 1 });
  const viewRef = useRef(view);
  const setView = useCallback((v: View) => {
    viewRef.current = v;
    setViewState(v);
  }, []);
  // Remember the view per board.
  useEffect(() => {
    if (!info?.key) return;
    try {
      const raw = window.localStorage.getItem(`t3wb:wbview:${info.key}`);
      if (raw) {
        const v = JSON.parse(raw) as View;
        if (Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.zoom)) setView({ x: v.x, y: v.y, zoom: clampZoom(v.zoom) });
      }
    } catch {
      /* default view */
    }
  }, [info?.key, setView]);
  useEffect(() => {
    if (!info?.key) return;
    const t = window.setTimeout(() => {
      try {
        window.localStorage.setItem(`t3wb:wbview:${info.key}`, JSON.stringify(view));
      } catch {
        /* ignore */
      }
    }, 400);
    return () => window.clearTimeout(t);
  }, [view, info?.key]);

  const toWorld = useCallback((clientX: number, clientY: number): Pt => {
    const r = containerRef.current!.getBoundingClientRect();
    const v = viewRef.current;
    return { x: (clientX - r.left - v.x) / v.zoom, y: (clientY - r.top - v.y) / v.zoom };
  }, []);
  const zoomAt = useCallback(
    (factor: number, sx?: number, sy?: number) => {
      const el = containerRef.current;
      if (!el) return;
      const v = viewRef.current;
      const px = sx ?? el.clientWidth / 2;
      const py = sy ?? el.clientHeight / 2;
      const zoom = clampZoom(v.zoom * factor);
      const wx = (px - v.x) / v.zoom;
      const wy = (py - v.y) / v.zoom;
      setView({ zoom, x: px - wx * zoom, y: py - wy * zoom });
    },
    [setView],
  );
  const fitTo = useCallback(
    (nodes: WbNode[], maxZoom = 1.25) => {
      const el = containerRef.current;
      const b = boardBounds(nodes);
      if (!el || !b) return;
      const pad = 80;
      const zoom = clampZoom(Math.min((el.clientWidth - pad * 2) / Math.max(b.w, 1), (el.clientHeight - pad * 2 - 40) / Math.max(b.h, 1), maxZoom));
      setView({ zoom, x: (el.clientWidth - b.w * zoom) / 2 - b.x * zoom, y: (el.clientHeight - b.h * zoom) / 2 - b.y * zoom + 20 });
    },
    [setView],
  );
  const fitAll = useCallback(() => {
    if (boardRef.current.nodes.length) fitTo(boardRef.current.nodes);
    else setView({ x: 80, y: 80, zoom: 1 });
  }, [fitTo, setView]);

  // Wheel: two-finger trackpad swipe = pan, pinch (Chromium sends ctrlKey) or Ctrl+wheel = zoom at the
  // cursor, a classic mouse wheel = zoom. A gesture keeps its kind until the fingers rest briefly.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let gesture: { kind: 'pan' | 'zoom'; until: number } | null = null;
    const isMouseWheel = (e: WheelEvent): boolean => {
      if (e.deltaMode === 1 || e.deltaMode === 2) return true;
      if (e.deltaX !== 0) return false;
      const legacy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
      if (typeof legacy === 'number' && legacy !== 0) return legacy % 120 === 0 && Math.abs(e.deltaY) >= 50;
      return Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 100;
    };
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest('[data-wb-scroll]')) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const now = performance.now();
      if (e.ctrlKey || e.metaKey) {
        // Pinch: small smooth deltas; Ctrl+mouse wheel: big steps, damped below.
        const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        const k = Math.abs(step) >= 50 ? 0.0025 : 0.012;
        gesture = { kind: 'zoom', until: now + 160 };
        zoomAt(Math.exp(-Math.max(-60, Math.min(60, step)) * k), e.clientX - r.left, e.clientY - r.top);
        return;
      }
      const kind = gesture && now < gesture.until && gesture.kind === 'pan' ? 'pan' : isMouseWheel(e) && !e.shiftKey ? 'zoom' : 'pan';
      gesture = { kind, until: now + 160 };
      if (kind === 'pan') {
        const v = viewRef.current;
        const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
        const unit = e.deltaMode === 1 ? 16 : 1;
        setView({ ...v, x: v.x - dx * unit, y: v.y - dy * unit });
        return;
      }
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-delta * 0.0015), e.clientX - r.left, e.clientY - r.top);
    };
    // Safari/macOS WebKit pinch (not Chromium, harmless there).
    let lastScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      lastScale = (e as Event & { scale?: number }).scale ?? 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const ge = e as Event & { scale?: number; clientX?: number; clientY?: number };
      const scale = ge.scale ?? 1;
      const r = el.getBoundingClientRect();
      zoomAt(scale / lastScale, (ge.clientX ?? r.left + r.width / 2) - r.left, (ge.clientY ?? r.top + r.height / 2) - r.top);
      lastScale = scale;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('gesturestart', onGestureStart);
    el.addEventListener('gesturechange', onGestureChange);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('gesturestart', onGestureStart);
      el.removeEventListener('gesturechange', onGestureChange);
    };
  }, [setView, zoomAt]);

  // Touchscreen: two fingers = pan + pinch zoom.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let last: { cx: number; cy: number; dist: number } | null = null;
    const read = (t: TouchList) => {
      const a = t[0]!;
      const b = t[1]!;
      return { cx: (a.clientX + b.clientX) / 2, cy: (a.clientY + b.clientY) / 2, dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
    };
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      last = read(e.touches);
      // The first finger may have started a drag: two fingers mean navigate, not edit.
      dragRef.current = null;
      setDragKind(null);
      setMarquee(null);
      setCreateBox(null);
    };
    const onMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !last) return;
      e.preventDefault();
      const cur = read(e.touches);
      const r = el.getBoundingClientRect();
      const v = viewRef.current;
      setView({ ...v, x: v.x + cur.cx - last.cx, y: v.y + cur.cy - last.cy });
      if (last.dist > 0) zoomAt(cur.dist / last.dist, cur.cx - r.left, cur.cy - r.top);
      last = cur;
    };
    const onEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) last = null;
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', onEnd);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [setView, zoomAt]);

  // AI just drew something: zoom to it and let it glow.
  const { revealTick } = useWorkbenchPage();
  const [glow, setGlow] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!revealTick?.length || !loaded) return;
    const ids = new Set(revealTick);
    const hits = board.nodes.filter((n) => ids.has(n.id));
    if (!hits.length) return;
    takePendingReveal();
    fitTo(hits, 1.1);
    setGlow(ids);
  }, [revealTick, board, loaded, fitTo]);
  // Own effect: taking the reveal re-runs the one above, which must not cancel this timer.
  useEffect(() => {
    if (!glow.size) return;
    const t = window.setTimeout(() => setGlow(new Set()), 2600);
    return () => window.clearTimeout(t);
  }, [glow]);
  // First open of a board with content but no stored view: fit.
  const fittedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!loaded || !info?.key || fittedKey.current === info.key) return;
    fittedKey.current = info.key;
    let stored = false;
    try {
      stored = !!window.localStorage.getItem(`t3wb:wbview:${info.key}`);
    } catch {
      /* ignore */
    }
    if (!stored && boardRef.current.nodes.length) fitTo(boardRef.current.nodes);
  }, [loaded, info?.key, fitTo]);

  /* ---------------- selection + tools ---------------- */
  const [tool, setTool] = useState<Tool>('select');
  const [shapeKind, setShapeKind] = useState<WbShape>('rounded');
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; isNew: boolean } | null>(null);
  const [editingEdge, setEditingEdge] = useState<string | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const dragRef = useRef<Drag | null>(null);
  const [dragKind, setDragKind] = useState<Drag['kind'] | null>(null);
  const [marquee, setMarquee] = useState<{ a: Pt; b: Pt } | null>(null);
  const [penPts, setPenPts] = useState<Pt[] | null>(null);
  const [ghost, setGhost] = useState<{ from: string; to: Pt; target: string | null } | null>(null);
  const [createBox, setCreateBox] = useState<{ a: Pt; b: Pt; type: WbNodeType } | null>(null);
  const clipboard = useRef<{ nodes: WbNode[]; edges: WbEdge[] } | null>(null);

  const byId = useMemo(() => new Map(board.nodes.map((n) => [n.id, n])), [board.nodes]);
  // While cards are dragged the quick routes follow live; the way around other cards is found on drop.
  const live = dragKind === 'move' || dragKind === 'resize';
  // Routes only depend on where cards are, not on their text: typing does not re-route.
  const layoutKey = useMemo(() => board.nodes.map((n) => `${n.id}:${n.type}:${n.shape ?? ''}:${n.x}:${n.y}:${n.w}:${n.h}`).join('|'), [board.nodes]);
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const routes = useMemo(() => routeEdges(board.edges, byIdRef.current, { avoid: !live }), [board.edges, layoutKey, live]);

  const makeNode = useCallback(
    (type: WbNodeType, at: Pt, size?: { w: number; h: number }, extra: Partial<WbNode> = {}): WbNode => {
      const now = stamp();
      const shape = type === 'shape' ? extra.shape ?? shapeKind : undefined;
      const est = type === 'frame' ? { w: 560, h: 380 } : type === 'text' ? { w: 220, h: 40 } : type === 'note' ? { w: 220, h: 160 } : estimateNodeSize('shape', 'Text', shape);
      const w = Math.round(size?.w ?? est.w);
      const h = Math.round(size?.h ?? est.h);
      return {
        id: newId(),
        type,
        x: Math.round(size ? at.x : at.x - w / 2),
        y: Math.round(size ? at.y : at.y - h / 2),
        w,
        h,
        text: type === 'frame' ? 'Rahmen' : '',
        ...(shape ? { shape } : {}),
        color: type === 'note' ? 'yellow' : type === 'shape' ? 'blue' : type === 'frame' ? 'gray' : undefined,
        createdBy: 'user',
        createdAt: now,
        updatedAt: now,
        ...extra,
      } as WbNode;
    },
    [shapeKind],
  );

  const addNode = useCallback(
    (node: WbNode, edit = true) => {
      commit((prev) => ({
        ...prev,
        // Frames sit below everything else.
        nodes: node.type === 'frame' ? [node, ...prev.nodes] : [...prev.nodes, node],
      }));
      setSelection(new Set([node.id]));
      setSelectedEdge(null);
      if (edit) setEditing({ id: node.id, isNew: node.type !== 'frame' });
    },
    [commit],
  );

  const deleteSelection = useCallback(() => {
    if (selectedEdge) {
      const id = selectedEdge;
      commit((prev) => ({ ...prev, edges: prev.edges.filter((e) => e.id !== id), deleted: { ...prev.deleted, [id]: stamp() } }));
      setSelectedEdge(null);
      return;
    }
    if (!selection.size) return;
    const ids = new Set([...selection].filter((id) => !boardRef.current.nodes.find((n) => n.id === id)?.locked));
    if (!ids.size) return;
    commit((prev) => {
      const now = stamp();
      const deleted = { ...prev.deleted };
      for (const id of ids) deleted[id] = now;
      const edges = prev.edges.filter((e) => {
        const drop = ids.has(e.from) || ids.has(e.to);
        if (drop) deleted[e.id] = now;
        return !drop;
      });
      return { ...prev, nodes: prev.nodes.filter((n) => !ids.has(n.id)), edges, deleted };
    });
    setSelection(new Set());
  }, [commit, selection, selectedEdge]);

  const patchNodes = useCallback(
    (ids: Iterable<string>, patch: Partial<WbNode>) => {
      const set = new Set(ids);
      if (!set.size) return;
      commit((prev) => {
        const now = stamp();
        return { ...prev, nodes: prev.nodes.map((n) => (set.has(n.id) ? { ...n, ...patch, updatedAt: now } : n)) };
      });
    },
    [commit],
  );
  const patchEdge = useCallback(
    (id: string, patch: Partial<WbEdge>) => {
      commit((prev) => {
        const now = stamp();
        return {
          ...prev,
          edges: prev.edges.map((e) => {
            if (e.id !== id) return e;
            const next: WbEdge = { ...e, ...patch, updatedAt: now };
            if (!next.label) delete next.label;
            return next;
          }),
        };
      });
    },
    [commit],
  );

  const duplicate = useCallback(
    (src?: { nodes: WbNode[]; edges: WbEdge[] }, offset = 32) => {
      const nodes = src?.nodes ?? boardRef.current.nodes.filter((n) => selection.has(n.id));
      if (!nodes.length) return;
      const edges = src?.edges ?? boardRef.current.edges.filter((e) => selection.has(e.from) && selection.has(e.to));
      const map = new Map<string, string>();
      const now = stamp();
      const copies = nodes.map((n) => {
        const id = newId();
        map.set(n.id, id);
        return { ...n, id, x: n.x + offset, y: n.y + offset, createdBy: 'user' as const, createdAt: now, updatedAt: now };
      });
      const edgeCopies = edges
        .filter((e) => map.has(e.from) && map.has(e.to))
        .map((e) => ({ ...e, id: newId(), from: map.get(e.from)!, to: map.get(e.to)!, createdBy: 'user' as const, createdAt: now, updatedAt: now }));
      commit((prev) => ({
        ...prev,
        nodes: [...copies.filter((c) => c.type === 'frame'), ...prev.nodes, ...copies.filter((c) => c.type !== 'frame')],
        edges: [...prev.edges, ...edgeCopies],
      }));
      setSelection(new Set(copies.map((c) => c.id)));
    },
    [commit, selection],
  );

  /* ---------------- pointer handling ---------------- */
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-wb-ui]') || isTyping(target)) return;
    containerRef.current?.focus({ preventScroll: true });
    const p = toWorld(e.clientX, e.clientY);
    const start = (d: Drag) => {
      dragRef.current = d;
      setDragKind(d.kind);
      containerRef.current?.setPointerCapture(e.pointerId);
    };
    if (e.button === 1 || e.button === 2 || tool === 'hand' || spaceDown) {
      if (e.button === 2) return;
      e.preventDefault();
      start({ kind: 'pan', sx: e.clientX, sy: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y });
      return;
    }
    if (e.button !== 0) return;
    if (editing) setEditing(null);
    if (editingEdge) setEditingEdge(null);

    const port = target.closest<HTMLElement>('[data-wb-port]');
    if (port) {
      e.preventDefault();
      const from = port.dataset.wbPort!;
      start({ kind: 'connect', from });
      setGhost({ from, to: p, target: null });
      return;
    }
    const handle = target.closest<HTMLElement>('[data-wb-handle]');
    if (handle) {
      e.preventDefault();
      const id = handle.dataset.wbNodeId!;
      const node = byId.get(id);
      if (node) start({ kind: 'resize', id, corner: handle.dataset.wbHandle as Corner, start: p, orig: node, snap: boardRef.current });
      return;
    }
    if (tool === 'draw') {
      e.preventDefault();
      start({ kind: 'draw', pts: [p] });
      setPenPts([p]);
      return;
    }
    if (tool === 'note' || tool === 'shape' || tool === 'text' || tool === 'frame') {
      e.preventDefault();
      start({ kind: 'create', type: tool, start: p });
      setCreateBox({ a: p, b: p, type: tool });
      return;
    }
    const edgeEl = target.closest<HTMLElement>('[data-wb-edge]');
    if (edgeEl && tool === 'select') {
      setSelectedEdge(edgeEl.dataset.wbEdge!);
      setSelection(new Set());
      return;
    }
    const nodeEl = target.closest<HTMLElement>('[data-wb-node]');
    const node = nodeEl ? byId.get(nodeEl.dataset.wbNode!) ?? null : null;
    if (tool === 'connect') {
      if (node) {
        e.preventDefault();
        start({ kind: 'connect', from: node.id });
        setGhost({ from: node.id, to: p, target: null });
      } else {
        start({ kind: 'pan', sx: e.clientX, sy: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y });
      }
      return;
    }
    if (node) {
      if (target.closest('[data-wb-task]')) return;
      e.preventDefault();
      setSelectedEdge(null);
      let sel = selection;
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        sel = new Set(selection);
        if (sel.has(node.id)) sel.delete(node.id);
        else sel.add(node.id);
        setSelection(sel);
        if (!sel.has(node.id)) return;
      } else if (!selection.has(node.id)) {
        sel = new Set([node.id]);
        setSelection(sel);
      }
      // Moving a frame moves what is inside it.
      const moving = new Set(sel);
      for (const id of sel) {
        const f = byId.get(id);
        if (f?.type === 'frame') for (const n of boardRef.current.nodes) if (n.id !== f.id && containsRect(f, n)) moving.add(n.id);
      }
      const origin = new Map<string, Pt>();
      for (const id of moving) {
        const n = byId.get(id);
        if (n && !n.locked) origin.set(id, { x: n.x, y: n.y });
      }
      start({ kind: 'move', start: p, origin, snap: boardRef.current, moved: false });
      return;
    }
    // Empty canvas: marquee.
    setSelectedEdge(null);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    if (!additive) setSelection(new Set());
    start({ kind: 'marquee', start: p, additive, base: additive ? new Set(selection) : new Set() });
    setMarquee({ a: p, b: p });
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const p = toWorld(e.clientX, e.clientY);
    switch (d.kind) {
      case 'pan':
        setView({ ...viewRef.current, x: d.vx + (e.clientX - d.sx), y: d.vy + (e.clientY - d.sy) });
        break;
      case 'move': {
        const dx = p.x - d.start.x;
        const dy = p.y - d.start.y;
        if (!d.moved && Math.hypot(dx, dy) * viewRef.current.zoom < 3) return;
        d.moved = true;
        const now = stamp();
        setBoard((prev) => ({
          ...prev,
          nodes: prev.nodes.map((n) => {
            const o = d.origin.get(n.id);
            return o ? { ...n, x: Math.round(o.x + dx), y: Math.round(o.y + dy), updatedAt: now } : n;
          }),
        }));
        break;
      }
      case 'resize': {
        const dx = p.x - d.start.x;
        const dy = p.y - d.start.y;
        const o = d.orig;
        let { x, y, w, h } = o;
        if (d.corner.includes('e')) w = o.w + dx;
        if (d.corner.includes('s')) h = o.h + dy;
        if (d.corner.includes('w')) {
          w = o.w - dx;
          x = o.x + dx;
        }
        if (d.corner.includes('n')) {
          h = o.h - dy;
          y = o.y + dy;
        }
        const min = 32;
        if (w < min) {
          if (d.corner.includes('w')) x -= min - w;
          w = min;
        }
        if (h < min) {
          if (d.corner.includes('n')) y -= min - h;
          h = min;
        }
        const now = stamp();
        setBoard((prev) => ({
          ...prev,
          nodes: prev.nodes.map((n) => (n.id === d.id ? { ...n, x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), updatedAt: now } : n)),
        }));
        break;
      }
      case 'marquee': {
        setMarquee({ a: d.start, b: p });
        const r = { x: Math.min(d.start.x, p.x), y: Math.min(d.start.y, p.y), w: Math.abs(p.x - d.start.x), h: Math.abs(p.y - d.start.y) };
        const hit = new Set(d.base);
        for (const n of boardRef.current.nodes) {
          if (n.type === 'frame' ? r.x <= n.x && r.y <= n.y && r.x + r.w >= n.x + n.w && r.y + r.h >= n.y + n.h : rectsIntersect(r, n)) hit.add(n.id);
        }
        setSelection(hit);
        break;
      }
      case 'connect': {
        const over = nodeAt(boardRef.current, p);
        setGhost({ from: d.from, to: p, target: over && over.id !== d.from ? over.id : null });
        break;
      }
      case 'create':
        setCreateBox({ a: d.start, b: p, type: d.type });
        break;
      case 'draw': {
        const last = d.pts[d.pts.length - 1]!;
        if (Math.hypot(p.x - last.x, p.y - last.y) * viewRef.current.zoom < 2) break;
        d.pts.push(p);
        setPenPts([...d.pts]);
        break;
      }
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    setDragKind(null);
    try {
      containerRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    const p = toWorld(e.clientX, e.clientY);
    switch (d.kind) {
      case 'move':
        if (d.moved) {
          remember(d.snap);
          scheduleSave();
        }
        break;
      case 'resize':
        remember(d.snap);
        scheduleSave();
        break;
      case 'marquee':
        setMarquee(null);
        break;
      case 'draw': {
        setPenPts(null);
        const pts = d.pts;
        if (pts.length < 2) break;
        const xs = pts.map((q) => q.x);
        const ys = pts.map((q) => q.y);
        const pad = 4;
        const minX = Math.min(...xs) - pad;
        const minY = Math.min(...ys) - pad;
        const w = Math.max(8, Math.max(...xs) + pad - minX);
        const h = Math.max(8, Math.max(...ys) + pad - minY);
        const now = stamp();
        const node: WbNode = {
          id: newId(),
          type: 'draw',
          x: Math.round(minX),
          y: Math.round(minY),
          w: Math.round(w),
          h: Math.round(h),
          text: '',
          points: pts.flatMap((q) => [Math.round((q.x - minX) * 10) / 10, Math.round((q.y - minY) * 10) / 10]),
          drawW: Math.round(w),
          drawH: Math.round(h),
          strokeWidth: 3,
          createdBy: 'user',
          createdAt: now,
          updatedAt: now,
        };
        commit((prev) => ({ ...prev, nodes: [...prev.nodes, node] }));
        break;
      }
      case 'connect': {
        setGhost(null);
        const src = byId.get(d.from);
        if (!src) break;
        const over = nodeAt(boardRef.current, p);
        const now = stamp();
        if (over && over.id !== src.id) {
          const exists = boardRef.current.edges.some((x) => x.from === src.id && x.to === over.id);
          if (!exists) {
            const edge: WbEdge = { id: newId(), from: src.id, to: over.id, createdBy: 'user', createdAt: now, updatedAt: now };
            commit((prev) => ({ ...prev, edges: [...prev.edges, edge] }));
            setSelectedEdge(edge.id);
            setSelection(new Set());
          }
        } else if (Math.hypot(p.x - (src.x + src.w / 2), p.y - (src.y + src.h / 2)) > Math.max(src.w, src.h) * 0.75) {
          // Dropped on empty canvas: new box of the same kind, already connected.
          const type: WbNodeType = src.type === 'frame' || src.type === 'text' || src.type === 'draw' ? 'shape' : src.type;
          const node = makeNode(type, p, undefined, { ...(src.shape ? { shape: src.shape } : {}), ...(src.color ? { color: src.color } : {}) });
          const edge: WbEdge = { id: newId(), from: src.id, to: node.id, createdBy: 'user', createdAt: now, updatedAt: now };
          commit((prev) => ({ ...prev, nodes: [...prev.nodes, node], edges: [...prev.edges, edge] }));
          setSelection(new Set([node.id]));
          setEditing({ id: node.id, isNew: true });
        }
        break;
      }
      case 'create': {
        setCreateBox(null);
        const dx = Math.abs(p.x - d.start.x);
        const dy = Math.abs(p.y - d.start.y);
        const big = dx * viewRef.current.zoom > 12 && dy * viewRef.current.zoom > 12;
        const node = big
          ? makeNode(d.type, { x: Math.min(p.x, d.start.x), y: Math.min(p.y, d.start.y) }, { w: dx, h: dy })
          : makeNode(d.type, d.start);
        addNode(node);
        setTool('select');
        break;
      }
      default:
        break;
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-wb-ui]') || isTyping(target) || tool !== 'select') return;
    const edgeEl = target.closest<HTMLElement>('[data-wb-edge]');
    if (edgeEl) {
      setEditingEdge(edgeEl.dataset.wbEdge!);
      return;
    }
    // Pointer capture can retarget the dblclick to the canvas: hit-test the real point too.
    const nodeEl =
      target.closest<HTMLElement>('[data-wb-node]') ??
      document
        .elementsFromPoint(e.clientX, e.clientY)
        .map((el) => (el as HTMLElement).closest<HTMLElement>('[data-wb-node]'))
        .find((el): el is HTMLElement => !!el) ??
      null;
    if (nodeEl) {
      setEditing({ id: nodeEl.dataset.wbNode!, isNew: false });
      return;
    }
    addNode(makeNode('note', toWorld(e.clientX, e.clientY)));
  };

  /* ---------------- keyboard ---------------- */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isTyping(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (k === ' ' && !mod) {
      e.preventDefault();
      setSpaceDown(true);
      return;
    }
    if (mod && k === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && k === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod && k === 'a') {
      e.preventDefault();
      setSelection(new Set(boardRef.current.nodes.map((n) => n.id)));
      return;
    }
    if (mod && k === 'd') {
      e.preventDefault();
      duplicate();
      return;
    }
    if (mod && k === 'c') {
      const nodes = boardRef.current.nodes.filter((n) => selection.has(n.id));
      if (nodes.length) clipboard.current = { nodes, edges: boardRef.current.edges.filter((x) => selection.has(x.from) && selection.has(x.to)) };
      return;
    }
    if (mod && k === 'v' && clipboard.current) {
      e.preventDefault();
      duplicate(clipboard.current, 48);
      return;
    }
    if (mod && (k === '0' || k === '1')) {
      e.preventDefault();
      if (k === '0') setView({ ...viewRef.current, zoom: 1 });
      else fitAll();
      return;
    }
    if (mod && (k === '=' || k === '+')) {
      e.preventDefault();
      zoomAt(1.2);
      return;
    }
    if (mod && k === '-') {
      e.preventDefault();
      zoomAt(1 / 1.2);
      return;
    }
    if (mod || e.altKey) return;
    if (k === 'delete' || k === 'backspace') {
      e.preventDefault();
      deleteSelection();
      return;
    }
    if (k === 'escape') {
      setSelection(new Set());
      setSelectedEdge(null);
      setTool('select');
      return;
    }
    if (k === 'enter' && selection.size === 1) {
      e.preventDefault();
      setEditing({ id: [...selection][0]!, isNew: false });
      return;
    }
    if (k.startsWith('arrow') && selection.size) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0;
      const dy = k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0;
      commit((prev) => {
        const now = stamp();
        return { ...prev, nodes: prev.nodes.map((n) => (selection.has(n.id) ? { ...n, x: n.x + dx, y: n.y + dy, updatedAt: now } : n)) };
      });
      return;
    }
    if (k === '!' || (e.shiftKey && k === '1')) {
      fitAll();
      return;
    }
    const t = TOOLS.find((x) => x.key.toLowerCase() === k);
    if (t) {
      e.preventDefault();
      setTool(t.id);
    }
  };
  const onKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === ' ') setSpaceDown(false);
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (isTyping(e.target) || clipboard.current) return;
    const text = e.clipboardData.getData('text/plain').trim();
    if (!text) return;
    e.preventDefault();
    const el = containerRef.current!;
    const r = el.getBoundingClientRect();
    const at = toWorld(r.left + el.clientWidth / 2, r.top + el.clientHeight / 2);
    const size = estimateNodeSize('note', text);
    addNode(makeNode('note', at, undefined, { text, w: size.w, h: size.h }), false);
  };

  /* ---------------- text editing ---------------- */
  const finishEdit = (id: string, text: string, isNew: boolean) => {
    setEditing(null);
    const node = byId.get(id);
    if (!node) return;
    if (isNew && !text.trim() && (node.type === 'note' || node.type === 'text')) {
      // Empty new note: drop it again without an undo step.
      setBoard((prev) => ({ ...prev, nodes: prev.nodes.filter((n) => n.id !== id), deleted: { ...prev.deleted, [id]: stamp() } }));
      undoRef.current.pop();
      setSelection(new Set());
      scheduleSave();
      return;
    }
    if (text === node.text) return;
    let patch: Partial<WbNode> = { text };
    if (node.type === 'text') {
      const est = estimateNodeSize('text', text);
      patch = { ...patch, w: Math.max(node.w, est.w), h: Math.max(node.h, est.h) };
    }
    patchNodes([id], patch);
  };

  /* ---------------- render ---------------- */
  const frames = board.nodes.filter((n) => n.type === 'frame');
  const others = board.nodes.filter((n) => n.type !== 'frame');
  const selectedNodes = board.nodes.filter((n) => selection.has(n.id));
  const selBounds = boardBounds(selectedNodes);
  const panning = dragKind === 'pan' || spaceDown || tool === 'hand';
  const cursor = panning ? (dragKind === 'pan' ? 'grabbing' : 'grab') : tool === 'select' ? 'default' : 'crosshair';
  // Dot grid: coarser steps when zoomed far out, so it never turns into a dense pattern.
  let dot = 24 * view.zoom;
  while (dot < 12) dot *= 4;
  // Connector layer only as big as the content (overflow stays visible): no giant GPU layer.
  const svgBox = useMemo(() => {
    const b = boardBounds(board.nodes);
    const pad = 240;
    return b ? { x: Math.floor(b.x - pad), y: Math.floor(b.y - pad), w: Math.ceil(b.w + pad * 2), h: Math.ceil(b.h + pad * 2) } : { x: 0, y: 0, w: 1, h: 1 };
  }, [board.nodes]);
  const empty = loaded && !board.nodes.length;

  const portsVisible = tool === 'select' || tool === 'connect';

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden rounded-[inherit]">
      <div
        ref={containerRef}
        tabIndex={0}
        className="relative min-h-0 flex-1 overflow-hidden outline-none select-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent/50"
        style={{
          cursor,
          touchAction: 'none',
          backgroundColor: 'var(--color-canvas)',
          backgroundImage: 'radial-gradient(circle, rgb(255 255 255 / 0.09) 1px, transparent 1.2px)',
          backgroundSize: `${dot}px ${dot}px`,
          backgroundPosition: `${view.x}px ${view.y}px`,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={() => setSpaceDown(false)}
        onPaste={onPaste}
        onContextMenu={(e) => e.preventDefault()}
        data-wb-canvas
      >
        <div
          className="absolute top-0 left-0"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, transformOrigin: '0 0', width: 0, height: 0 }}
        >
          {frames.map((n) => (
            <NodeView
              key={n.id}
              node={n}
              selected={selection.has(n.id)}
              single={selection.size === 1}
              glow={glow.has(n.id)}
              editing={editing?.id === n.id ? editing : null}
              zoom={view.zoom}
              ports={false}
              onFinishEdit={finishEdit}
              onToggleTask={(line) => patchNodes([n.id], { text: toggleTaskLine(n.text, line) })}
            />
          ))}
          <svg
            className="pointer-events-none absolute overflow-visible"
            style={{ left: svgBox.x, top: svgBox.y, width: svgBox.w, height: svgBox.h }}
          >
            <g transform={`translate(${-svgBox.x} ${-svgBox.y})`}>
              {board.edges.map((edge) => {
                const g = routes.get(edge.id);
                if (!g) return null;
                return <EdgeView key={edge.id} edge={edge} g={g} selected={selectedEdge === edge.id} zoom={view.zoom} />;
              })}
              {ghost && byId.get(ghost.from) && (
                <GhostEdge from={byId.get(ghost.from)!} to={ghost.target ? byId.get(ghost.target) ?? ghost.to : ghost.to} />
              )}
            </g>
          </svg>
          {board.edges.map((edge) => {
            const g = routes.get(edge.id);
            if (!g || (!edge.label && editingEdge !== edge.id)) return null;
            return (
              <EdgeLabel
                key={edge.id}
                edge={edge}
                at={g.mid}
                selected={selectedEdge === edge.id}
                editing={editingEdge === edge.id}
                onDone={(label) => {
                  setEditingEdge(null);
                  if (label !== (edge.label ?? '')) patchEdge(edge.id, { label });
                }}
              />
            );
          })}
          {others.map((n) => (
            <NodeView
              key={n.id}
              node={n}
              selected={selection.has(n.id)}
              single={selection.size === 1}
              glow={glow.has(n.id)}
              editing={editing?.id === n.id ? editing : null}
              zoom={view.zoom}
              ports={portsVisible && !dragKind}
              target={ghost?.target === n.id}
              onFinishEdit={finishEdit}
              onToggleTask={(line) => patchNodes([n.id], { text: toggleTaskLine(n.text, line) })}
            />
          ))}
          {createBox && (
            <div
              className="pointer-events-none absolute rounded-md border border-dashed border-accent/80 bg-accent/10"
              style={{
                left: Math.min(createBox.a.x, createBox.b.x),
                top: Math.min(createBox.a.y, createBox.b.y),
                width: Math.abs(createBox.b.x - createBox.a.x),
                height: Math.abs(createBox.b.y - createBox.a.y),
              }}
            />
          )}
          {claim && (
            <div
              className="pointer-events-none absolute rounded-xl"
              style={{
                left: claim.x,
                top: claim.y,
                width: claim.w,
                height: claim.h,
                border: `${2 / view.zoom}px dashed var(--color-ai)`,
                background: 'rgb(167 139 250 / 0.05)',
                boxShadow: '0 0 32px 2px rgb(167 139 250 / 0.18)',
              }}
            >
              <span
                className="absolute flex animate-pulse items-center gap-1.5 rounded-full bg-ai px-2.5 font-semibold whitespace-nowrap text-black"
                style={{ left: 0, top: -30 / view.zoom, fontSize: 12 / view.zoom, lineHeight: `${22 / view.zoom}px` }}
              >
                KI arbeitet hier{claim.label ? <span data-no-i18n> – {claim.label}</span> : null}
              </span>
            </div>
          )}
          {penPts && penPts.length > 1 && (
            <svg className="pointer-events-none absolute overflow-visible" style={{ left: 0, top: 0, width: 1, height: 1 }}>
              <polyline
                points={penPts.map((p) => `${p.x},${p.y}`).join(' ')}
                fill="none"
                stroke="var(--color-fg)"
                strokeWidth={3}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
          {marquee && (
            <div
              className="pointer-events-none absolute border border-accent/70 bg-accent/10"
              style={{
                left: Math.min(marquee.a.x, marquee.b.x),
                top: Math.min(marquee.a.y, marquee.b.y),
                width: Math.abs(marquee.b.x - marquee.a.x),
                height: Math.abs(marquee.b.y - marquee.a.y),
                borderWidth: 1 / view.zoom,
              }}
            />
          )}
        </div>

        {empty && <EmptyHint name={info?.name ?? null} hasProject={!!info} />}

        {/* selection toolbar */}
        {!dragKind && !editing && (selBounds || selectedEdge) && (
          <SelectionBar
            view={view}
            bounds={selBounds}
            edge={selectedEdge ? board.edges.find((x) => x.id === selectedEdge) ?? null : null}
            edgeMid={(() => {
              return selectedEdge ? routes.get(selectedEdge)?.mid ?? null : null;
            })()}
            nodes={selectedNodes}
            onColor={(c) => (selectedEdge ? patchEdge(selectedEdge, { color: c }) : patchNodes(selection, { color: c }))}
            onShape={(s) => patchNodes(selectedNodes.filter((n) => n.type === 'shape').map((n) => n.id), { shape: s })}
            onEdgeStyle={(patch) => selectedEdge && patchEdge(selectedEdge, patch)}
            onEditLabel={() => selectedEdge && setEditingEdge(selectedEdge)}
            onDuplicate={() => duplicate()}
            onLock={(locked) => patchNodes(selection, { locked: locked || undefined })}
            onDelete={deleteSelection}
          />
        )}
      </div>

      {/* top-left: separated boards (user collab vs. clean AI log) */}
      <div data-wb-ui className="absolute top-3 left-3 flex items-center gap-2">
        <div role="tablist" aria-label="Whiteboard-Bereich" className="inline-flex h-8 items-center gap-0.5 rounded-[10px] bg-elevated/95 p-0.5 shadow-lg ring-1 ring-line">
          {([
            ['collab', 'Zusammenarbeit', 'Gemeinsames Board für Ideen, Wireframes & Notizen mit dem Nutzer'],
            ['ai', 'KI-Doku', 'Sauberes Protokoll der KI: Schritte, Architektur, Änderungen & Tests'],
          ] as const).map(([slot, label, tip]) => (
            <button
              key={slot}
              type="button"
              role="tab"
              aria-selected={activeBoard === slot}
              data-wb-slot={slot}
              title={tip}
              onClick={() => {
                flush();
                setWhiteboardSlot(slot);
              }}
              className={cn(
                'relative inline-flex h-7 items-center gap-1.5 rounded-[8px] px-2.5 text-[12px] font-medium transition-colors active:scale-[0.97]',
                activeBoard === slot ? 'bg-white/[0.12] text-fg' : 'text-muted hover:bg-white/[0.05] hover:text-fg',
              )}
            >
              <span>{label}</span>
              {unseenBoard === slot && activeBoard !== slot && (
                <span className="h-1.5 w-1.5 rounded-full bg-ai" aria-label="Neu von der KI" />
              )}
            </button>
          ))}
        </div>
        {info?.name && (
          <span className="pointer-events-none rounded-[8px] bg-elevated/90 px-2.5 py-1 text-[11.5px] text-muted ring-1 ring-line">
            {info.name}
          </span>
        )}
        {board.nodes.length > 0 && (
          <span className="pointer-events-none rounded-[8px] bg-elevated/90 px-2 py-1 text-[11px] text-muted ring-1 ring-line">
            {others.length} {others.length === 1 ? 'Element' : 'Elemente'} · {board.edges.length} {board.edges.length === 1 ? 'Verbindung' : 'Verbindungen'}
          </span>
        )}
      </div>

      {/* tools */}
      <div data-wb-ui className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-xl bg-elevated/95 p-1 shadow-lg ring-1 ring-line">
        {TOOLS.map((t) => (
          <ToolButton key={t.id} active={tool === t.id} label={`${t.label} (${t.key})`} onClick={() => setTool(t.id)}>
            {t.icon}
          </ToolButton>
        ))}
        <span className="mx-1 h-5 w-px bg-line" />
        <Select
          value={shapeKind}
          onChange={(e) => {
            setShapeKind(e.target.value as WbShape);
            setTool('shape');
          }}
          title="Form für neue Formen"
          className="h-7 min-w-[92px] rounded-lg border-transparent bg-transparent ps-2 pe-1.5 text-[11.5px] text-muted hover:bg-white/[0.06] hover:text-fg"
        >
          {SHAPES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </Select>
        <span className="mx-1 h-5 w-px bg-line" />
        <ToolButton label="Bild hinzufügen" onClick={() => setMediaDialog('image')}>
          <ImageIcon size={15} />
        </ToolButton>
        <ToolButton label="Video hinzufügen (MP4/YouTube/Vimeo/TikTok)" onClick={() => setMediaDialog('video')}>
          <Film size={15} />
        </ToolButton>
        <ToolButton label="Link-Karte hinzufügen" onClick={() => setMediaDialog('link')}>
          <Link2 size={15} />
        </ToolButton>
        <span className="mx-1 h-5 w-px bg-line" />
        <ToolButton label="Rückgängig (Strg+Z)" disabled={!undoRef.current.length} onClick={undo}>
          <Undo2 size={15} />
        </ToolButton>
        <ToolButton label="Wiederholen (Strg+Umschalt+Z)" disabled={!redoRef.current.length} onClick={redo}>
          <Redo2 size={15} />
        </ToolButton>
      </div>

      {mediaDialog && (
        <MediaAddDialog
          kind={mediaDialog}
          onClose={() => setMediaDialog(null)}
          onAdd={addMediaNode}
        />
      )}

      {/* zoom */}
      <div data-wb-ui className="absolute right-3 bottom-3 flex items-center gap-0.5 rounded-xl bg-elevated/95 p-1 shadow-lg ring-1 ring-line">
        <ToolButton label="Verkleinern (Strg+−)" onClick={() => zoomAt(1 / 1.2)}>
          <Minus size={14} />
        </ToolButton>
        <button
          type="button"
          onClick={() => setView({ ...viewRef.current, zoom: 1 })}
          title="100 % (Strg+0)"
          className="h-7 min-w-[48px] rounded-md px-1 text-[11.5px] text-muted tabular-nums hover:bg-white/[0.06] hover:text-fg"
        >
          {Math.round(view.zoom * 100)} %
        </button>
        <ToolButton label="Vergrößern (Strg++)" onClick={() => zoomAt(1.2)}>
          <Plus size={14} />
        </ToolButton>
        <ToolButton label="Alles zeigen (Umschalt+1)" onClick={fitAll}>
          <Maximize size={14} />
        </ToolButton>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */

function MediaAddDialog({
  kind,
  onClose,
  onAdd,
}: {
  kind: 'image' | 'video' | 'link';
  onClose: () => void;
  onAdd: (input: { type: 'image' | 'video' | 'link'; url: string; title?: string; text?: string; poster?: string }) => void;
}) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [poster, setPoster] = useState('');
  const [error, setError] = useState<string | null>(null);

  const label = kind === 'image' ? 'Bild hinzufügen' : kind === 'video' ? 'Video hinzufügen' : 'Link-Karte hinzufügen';
  const placeholder =
    kind === 'image'
      ? 'https://…/bild.png oder lokaler Pfad'
      : kind === 'video'
        ? 'MP4/WebM-URL, YouTube, Vimeo oder TikTok'
        : 'https://… (z. B. TikTok, Instagram, Artikel)';

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 400_000) {
      setError('Bild ist über 400 KB – besser per URL oder lokalem Pfad einfügen.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setUrl(reader.result);
        if (!title) setTitle(file.name);
        setError(null);
      }
    };
    reader.readAsDataURL(file);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!sanitizeMediaUrl(url)) {
      setError('Bitte gültige http(s)-, file://-, data:-URL oder lokalen Dateipfad angeben.');
      return;
    }
    onAdd({ type: kind, url, title, text, poster });
  };

  return (
    <ModalShell onClose={onClose} ariaLabel={label} zIndexClass={Z_INDEX.dialog} className="w-full max-w-md">
      <form onSubmit={submit} className="space-y-3 p-4 text-fg">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{label}</h3>
          <IconButton size="xs" label="Schließen" onClick={onClose}>
            <X size={15} />
          </IconButton>
        </div>

        <label className="block space-y-1">
          <span className="text-[11.5px] text-muted">URL / Dateipfad</span>
          <TextInput
            autoFocus
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setError(null);
            }}
            placeholder={placeholder}
            className="h-8"
          />
        </label>

        {kind === 'image' && (
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] border border-white/[0.08] bg-white/[0.04] px-2.5 py-1.5 text-[11.5px] text-muted hover:bg-white/[0.08] hover:text-fg">
            <ImageIcon size={13} /> Bilddatei einbetten (max. 400 KB)
            <input type="file" accept="image/*" onChange={onPickFile} className="hidden" />
          </label>
        )}

        <label className="block space-y-1">
          <span className="text-[11.5px] text-muted">Titel (optional)</span>
          <TextInput
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="z. B. Hook-Video Launch"
            className="h-8"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-[11.5px] text-muted">Beschreibung / Notiz (optional, Markdown)</span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            placeholder="z. B. CTA am Ende, Hashtags, Posting-Zeit…"
            className="w-full rounded-[10px] border border-white/[0.07] bg-white/[0.05] px-2.5 py-2 text-[13px] text-fg outline-none placeholder:text-muted/70 hover:bg-white/[0.07] focus:border-accent focus:ring-[3px] focus:ring-accent/25"
          />
        </label>

        {(kind === 'video' || kind === 'link') && (
          <label className="block space-y-1">
            <span className="text-[11.5px] text-muted">Vorschaubild-URL (optional)</span>
            <TextInput
              value={poster}
              onChange={(e) => setPoster(e.target.value)}
              placeholder="https://…/thumbnail.jpg"
              className="h-8"
            />
          </label>
        )}

        {error && <div className="text-xs text-danger">{error}</div>}

        <div className="flex justify-end gap-2 pt-1">
          <Button size="sm" variant="ghost" onClick={onClose}>
            Abbrechen
          </Button>
          <Button size="sm" variant="primary" type="submit">
            Hinzufügen
          </Button>
        </div>
      </form>
    </ModalShell>
  );
}

function ToolButton({ active, label, disabled, onClick, children }: { active?: boolean; label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 w-7 items-center justify-center rounded-[8px] transition-colors active:scale-[0.97] disabled:opacity-35',
        active ? 'bg-white/[0.12] text-fg' : 'text-muted hover:bg-white/[0.06] hover:text-fg',
      )}
    >
      {children}
    </button>
  );
}

function EmptyHint({ name, hasProject }: { name: string | null; hasProject: boolean }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="max-w-[440px] rounded-2xl bg-elevated/95 px-6 py-5 text-center ring-1 ring-line">
        <div className="mb-1 text-[15px] font-semibold text-fg">{hasProject ? `Whiteboard${name ? ` für ${name}` : ''}` : 'Kein Projekt offen'}</div>
        <p className="text-[12.5px] leading-relaxed text-muted">
          {hasProject ? (
            <>
              Doppelklick = Notiz · <b className="text-fg">N</b> Notiz · <b className="text-fg">R</b> Form · <b className="text-fg">T</b> Text · <b className="text-fg">F</b> Rahmen ·{' '}
              <b className="text-fg">C</b> Verbinden. Oder bitte die KI im Chat: „Zeichne den Ablauf als Flussdiagramm aufs Whiteboard“ – sie fügt Übersichten und Diagramme
              direkt hier ein.
            </>
          ) : (
            'Öffne ein Projekt – jedes Projekt hat sein eigenes Whiteboard.'
          )}
        </p>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- nodes */

function ShapeBackground({ shape, w, h, fill, stroke, width }: { shape: WbShape; w: number; h: number; fill: string; stroke: string; width: number }) {
  const sw = width;
  const i = sw / 2;
  let el: ReactNode = null;
  switch (shape) {
    case 'ellipse':
      el = <ellipse cx={w / 2} cy={h / 2} rx={w / 2 - i} ry={h / 2 - i} />;
      break;
    case 'diamond':
      el = <polygon points={`${w / 2},${i} ${w - i},${h / 2} ${w / 2},${h - i} ${i},${h / 2}`} strokeLinejoin="round" />;
      break;
    case 'hexagon': {
      const c = Math.min(w * 0.18, h / 2);
      el = <polygon points={`${c},${i} ${w - c},${i} ${w - i},${h / 2} ${w - c},${h - i} ${c},${h - i} ${i},${h / 2}`} strokeLinejoin="round" />;
      break;
    }
    case 'parallelogram': {
      const c = Math.min(w * 0.16, 28);
      el = <polygon points={`${c},${i} ${w - i},${i} ${w - c},${h - i} ${i},${h - i}`} strokeLinejoin="round" />;
      break;
    }
    case 'cylinder': {
      const ry = Math.min(14, h / 5);
      el = (
        <>
          <path d={`M ${i} ${ry} A ${w / 2 - i} ${ry} 0 0 1 ${w - i} ${ry} L ${w - i} ${h - ry} A ${w / 2 - i} ${ry} 0 0 1 ${i} ${h - ry} Z`} />
          <path d={`M ${i} ${ry} A ${w / 2 - i} ${ry} 0 0 0 ${w - i} ${ry}`} fill="none" />
        </>
      );
      break;
    }
    case 'document': {
      const wv = Math.min(12, h / 6);
      el = <path d={`M ${i} ${i} L ${w - i} ${i} L ${w - i} ${h - wv} C ${w * 0.75} ${h - wv * 2.6}, ${w * 0.25} ${h + wv * 0.6}, ${i} ${h - wv} Z`} strokeLinejoin="round" />;
      break;
    }
    case 'queue': {
      const rx = Math.min(14, w / 5);
      el = (
        <>
          <path d={`M ${rx} ${i} L ${w - rx} ${i} A ${rx} ${h / 2 - i} 0 0 1 ${w - rx} ${h - i} L ${rx} ${h - i} A ${rx} ${h / 2 - i} 0 0 1 ${rx} ${i} Z`} />
          <path d={`M ${w - rx} ${i} A ${rx} ${h / 2 - i} 0 0 0 ${w - rx} ${h - i}`} fill="none" />
        </>
      );
      break;
    }
    case 'cloud': {
      const sx = w / 100;
      const sy = h / 60;
      const P = (x: number, y: number) => `${x * sx} ${y * sy}`;
      el = (
        <path
          d={`M ${P(24, 54)} C ${P(6, 54)} ${P(2, 36)} ${P(16, 30)} C ${P(12, 12)} ${P(36, 4)} ${P(46, 16)} C ${P(54, 2)} ${P(80, 4)} ${P(80, 22)} C ${P(98, 22)} ${P(100, 50)} ${P(80, 54)} Z`}
          strokeLinejoin="round"
        />
      );
      break;
    }
    case 'person': {
      const r = Math.min(w, h) * 0.17;
      el = (
        <>
          <circle cx={w / 2} cy={r + i} r={r} />
          <path d={`M ${w * 0.18} ${h - i} C ${w * 0.18} ${r * 2.4}, ${w * 0.82} ${r * 2.4}, ${w * 0.82} ${h - i} Z`} strokeLinejoin="round" />
        </>
      );
      break;
    }
    default:
      return null;
  }
  return (
    <svg className="pointer-events-none absolute inset-0 overflow-visible" width={w} height={h} fill={fill} stroke={stroke} strokeWidth={sw}>
      {el}
    </svg>
  );
}

function NodeView({
  node,
  selected,
  single,
  glow,
  editing,
  zoom,
  ports,
  target,
  onFinishEdit,
  onToggleTask,
}: {
  node: WbNode;
  selected: boolean;
  single: boolean;
  glow: boolean;
  editing: { id: string; isNew: boolean } | null;
  zoom: number;
  ports: boolean;
  target?: boolean;
  onFinishEdit: (id: string, text: string, isNew: boolean) => void;
  onToggleTask: (line: number) => void;
}) {
  const color = NODE_COLOR[node.color ?? (node.type === 'note' ? 'yellow' : node.type === 'shape' ? 'blue' : 'gray')];
  const fontSize = node.fontSize ?? (node.type === 'text' ? 16 : 14);
  const svgShape = node.type === 'shape' && node.shape && ['ellipse', 'diamond', 'hexagon', 'parallelogram', 'cylinder', 'document', 'queue', 'cloud', 'person'].includes(node.shape);
  const ring = 1.5 / zoom;
  const base: CSSProperties = { left: node.x, top: node.y, width: node.w, height: node.h, fontSize };

  const handles = selected && single && (
    <>
      {(['nw', 'ne', 'sw', 'se'] as Corner[]).map((c) => (
        <span
          key={c}
          data-wb-handle={c}
          data-wb-node-id={node.id}
          className="pointer-events-auto absolute z-10 rounded-[3px] border-accent bg-canvas"
          style={{
            width: 9 / zoom,
            height: 9 / zoom,
            borderWidth: 1.5 / zoom,
            left: c.includes('w') ? -4.5 / zoom : undefined,
            right: c.includes('e') ? -4.5 / zoom : undefined,
            top: c.includes('n') ? -4.5 / zoom : undefined,
            bottom: c.includes('s') ? -4.5 / zoom : undefined,
            cursor: c === 'nw' || c === 'se' ? 'nwse-resize' : 'nesw-resize',
          }}
        />
      ))}
    </>
  );
  const selectionRing = (selected || glow || target) && (
    <span
      className={cn('pointer-events-none absolute rounded-[inherit]', glow && 'animate-pulse')}
      style={{
        inset: -3 / zoom,
        boxShadow: `0 0 0 ${ring}px ${glow ? 'var(--color-ai)' : target ? 'var(--color-ok)' : 'var(--color-accent)'}${glow ? ', 0 0 24px 2px rgb(167 139 250 / 0.45)' : ''}`,
        borderRadius: node.type === 'shape' && node.shape === 'pill' ? 9999 : 10,
      }}
    />
  );
  const aiBadge = node.createdBy === 'ai' && (
    <span
      className={cn(
        'pointer-events-none absolute rounded-full bg-ai/90 px-1.5 font-semibold text-black transition-opacity',
        // Only on hover or for the one selected card, so AI boards stay calm.
        !(selected && single) && 'opacity-0 group-hover:opacity-100',
      )}
      style={{ top: -7 / zoom, right: -6 / zoom, fontSize: Math.max(8, 9 / zoom), lineHeight: 1.5, transformOrigin: 'top right' }}
      title="Von der KI"
    >
      KI
    </span>
  );

  const lockBadge = node.locked && (
    <span
      className="pointer-events-none absolute flex items-center justify-center rounded-full bg-elevated text-muted"
      style={{ top: -7 / zoom, left: -6 / zoom, width: 16 / zoom, height: 16 / zoom, boxShadow: '0 0 0 1px rgb(255 255 255 / 0.12)' }}
      title="Gesperrt"
    >
      <Lock size={Math.max(8, 10 / zoom)} />
    </span>
  );

  if (node.type === 'draw') {
    const pts = node.points ?? [];
    let d = '';
    for (let k = 0; k + 1 < pts.length; k += 2) d += `${k ? ' L' : 'M'} ${pts[k]} ${pts[k + 1]}`;
    const stroke = node.color ? color.border : 'var(--color-fg)';
    return (
      <div data-wb-node={node.id} className="group absolute" style={{ ...base, cursor: node.locked ? 'default' : 'move' }}>
        <svg
          className="pointer-events-none absolute inset-0 overflow-visible"
          width={node.w}
          height={node.h}
          viewBox={`0 0 ${node.drawW || node.w} ${node.drawH || node.h}`}
          preserveAspectRatio="none"
        >
          <path d={d} fill="none" stroke={stroke} strokeWidth={node.strokeWidth ?? 3} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        {selectionRing}
        {!node.locked && handles}
        {lockBadge}
        {aiBadge}
      </div>
    );
  }

  if (node.type === 'frame') {
    return (
      <div className="group pointer-events-none absolute" style={base}>
        <div className="absolute inset-0 rounded-xl" style={{ background: 'rgb(255 255 255 / 0.018)', boxShadow: `inset 0 0 0 ${1.25 / zoom}px ${color.border}` }} />
        <div
          data-wb-node={node.id}
          className="pointer-events-auto absolute top-0 right-0 left-0 flex h-9 items-center gap-2 rounded-t-xl px-3"
          style={{ background: color.bg, cursor: 'move' }}
        >
          {editing ? (
            <EditBox node={node} isNew={editing.isNew} onDone={onFinishEdit} single />
          ) : (
            <span data-no-i18n={node.text ? true : undefined} className="truncate text-[14px] font-semibold" style={{ color: color.ink }}>
              {node.text || 'Rahmen'}
            </span>
          )}
        </div>
        {selectionRing}
        {!node.locked && handles}
        {lockBadge}
        {aiBadge}
      </div>
    );
  }

  if (node.type === 'image' || node.type === 'video' || node.type === 'link') {
    const safeUrl = sanitizeMediaUrl(node.url);
    const safePoster = sanitizeMediaUrl(node.poster);
    const domain = domainOfUrl(safeUrl);
    const videoInfo = node.type === 'video' ? parseVideoEmbed(safeUrl) : null;
    const isExternal = safeUrl && /^https?:\/\//i.test(safeUrl);
    const icon = node.type === 'image' ? <ImageIcon size={12} /> : node.type === 'video' ? <Film size={12} /> : <Link2 size={12} />;
    const headerTitle = node.title || domain || (node.type === 'image' ? 'Bild' : node.type === 'video' ? 'Video' : 'Link');

    return (
      <div
        data-wb-node={node.id}
        className="group absolute flex flex-col overflow-hidden rounded-xl bg-elevated text-fg"
        style={{
          ...base,
          boxShadow: `0 10px 24px -10px rgb(0 0 0 / 0.75), inset 0 0 0 ${Math.max(1.25, 1.5 / zoom)}px ${color.border}`,
        }}
      >
        <div
          className="flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[11.5px] font-medium select-none"
          style={{ background: color.bg, color: color.ink, cursor: 'move' }}
        >
          <span className="shrink-0 opacity-80">{icon}</span>
          <span data-no-i18n={node.title || domain ? true : undefined} className="min-w-0 flex-1 truncate">{headerTitle}</span>
          {isExternal && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              title="Im Browser öffnen"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-white/15"
            >
              <ExternalLink size={11} />
            </a>
          )}
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-black/40">
          {node.type === 'image' && safeUrl && (
            <>
              <img
                src={safeUrl}
                data-no-i18n={node.title || node.text ? true : undefined}
                alt={node.title || node.text || 'Whiteboard-Bild'}
                draggable={false}
                className="min-h-0 w-full flex-1 object-contain bg-black/30"
                onError={(e) => {
                  e.currentTarget.style.display = 'none';
                  e.currentTarget.nextElementSibling?.removeAttribute('hidden');
                }}
              />
              <div hidden className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 p-3 text-center text-[11.5px] text-muted">
                <ImageIcon size={18} className="opacity-60" />
                Bild konnte nicht geladen werden
              </div>
            </>
          )}

          {node.type === 'video' && videoInfo && (
            <div
              className="relative min-h-0 w-full flex-1 bg-black"
              onPointerDown={(e) => e.stopPropagation()}
            >
              {videoInfo.kind === 'direct' && (
                <video
                  src={videoInfo.src}
                  poster={safePoster}
                  controls
                  playsInline
                  preload="metadata"
                  className="h-full w-full object-contain"
                />
              )}
              {(videoInfo.kind === 'youtube' || videoInfo.kind === 'vimeo') && (
                <iframe
                  src={videoInfo.embedUrl}
                  title={headerTitle}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                  className="h-full w-full border-0"
                />
              )}
              {videoInfo.kind === 'tiktok' && (
                <div className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center">
                  {safePoster && (
                    <img src={safePoster} alt="" className="max-h-[60%] rounded-lg object-cover" draggable={false} />
                  )}
                  <a
                    href={videoInfo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/12 px-3 py-1.5 text-xs font-medium text-fg hover:bg-white/20"
                  >
                    <Film size={13} /> TikTok-Video öffnen
                  </a>
                </div>
              )}
            </div>
          )}

          {node.type === 'link' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {safePoster && (
                <img src={safePoster} alt="" draggable={false} className="h-24 w-full shrink-0 object-cover" />
              )}
              <div className="flex min-h-0 flex-1 flex-col gap-1 px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-[10.5px] text-muted">{domain || 'Link'}</span>
                  {isExternal && (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex shrink-0 items-center gap-1 rounded bg-white/10 px-1.5 py-0.5 text-[10.5px] font-medium text-fg hover:bg-white/20"
                    >
                      Öffnen <ExternalLink size={10} />
                    </a>
                  )}
                </div>
                {node.title && <div data-no-i18n className="truncate text-[13px] font-semibold text-fg">{node.title}</div>}
                {editing ? (
                  <div className="min-h-0 text-[12px] leading-snug text-fg">
                    <EditBox node={node} isNew={editing.isNew} onDone={onFinishEdit} />
                  </div>
                ) : (
                  node.text && (
                    <div className="min-h-0 overflow-hidden text-[12px] leading-snug text-muted">
                      <MarkdownLite text={node.text} onToggleTask={onToggleTask} />
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          {(node.type === 'image' || node.type === 'video') && (editing || node.text) && (
            <div className="shrink-0 border-t border-white/[0.07] bg-elevated/95 px-2.5 py-1.5 text-[11.5px] leading-snug text-fg/90">
              {editing ? (
                <EditBox node={node} isNew={editing.isNew} onDone={onFinishEdit} />
              ) : (
                <MarkdownLite text={node.text} onToggleTask={onToggleTask} />
              )}
            </div>
          )}
        </div>
        {ports &&
          (['top', 'right', 'bottom', 'left'] as Side[]).map((s) => (
            <span
              key={s}
              data-wb-port={node.id}
              title="Ziehen zum Verbinden"
              className="pointer-events-auto absolute z-10 rounded-full border border-accent bg-canvas hover:scale-125"
              style={{
                width: 10 / zoom,
                height: 10 / zoom,
                left: s === 'left' ? -5 / zoom : s === 'right' ? undefined : `calc(50% - ${5 / zoom}px)`,
                right: s === 'right' ? -5 / zoom : undefined,
                top: s === 'top' ? -5 / zoom : s === 'bottom' ? undefined : `calc(50% - ${5 / zoom}px)`,
                bottom: s === 'bottom' ? -5 / zoom : undefined,
                cursor: 'crosshair',
              }}
            />
          ))}
        {selectionRing}
        {!node.locked && handles}
        {lockBadge}
        {aiBadge}
      </div>
    );
  }

  const isNote = node.type === 'note';
  const isText = node.type === 'text';
  const radius = isNote ? 6 : node.shape === 'pill' ? 9999 : node.shape === 'rect' ? 6 : 14;
  const style: CSSProperties = {
    ...base,
    color: isText ? 'var(--color-fg)' : color.ink,
    ...(isNote
      ? { background: color.note, borderRadius: radius, boxShadow: '0 6px 18px -8px rgb(0 0 0 / 0.7), inset 0 0 0 1px rgb(255 255 255 / 0.06)' }
      : isText
        ? {}
        : svgShape
          ? {}
          : { background: color.bg, borderRadius: radius, boxShadow: `inset 0 0 0 ${Math.max(1.25, 1.5 / zoom)}px ${color.border}` }),
  };
  const centered = node.type === 'shape';
  return (
    <div data-wb-node={node.id} className="group absolute" style={{ ...style, cursor: 'move' }}>
      {svgShape && <ShapeBackground shape={node.shape!} w={node.w} h={node.h} fill={color.bg} stroke={color.border} width={Math.max(1.25, 1.5 / zoom)} />}
      <div
        className={cn(
          'relative h-full w-full overflow-hidden leading-[1.45] break-words',
          centered ? 'flex flex-col items-center justify-center px-4 py-2 text-center' : isText ? 'px-1 py-0.5' : 'px-3 py-2.5',
          centered && (node.shape === 'diamond' ? 'px-[18%]' : node.shape === 'hexagon' || node.shape === 'parallelogram' || node.shape === 'cloud' ? 'px-[14%]' : node.shape === 'person' ? 'justify-end pb-2' : node.shape === 'cylinder' ? 'pt-5' : ''),
        )}
      >
        {editing ? (
          <EditBox node={node} isNew={editing.isNew} onDone={onFinishEdit} />
        ) : node.text ? (
          <div className={centered ? 'w-full' : ''}>
            <MarkdownLite text={node.text} onToggleTask={onToggleTask} />
          </div>
        ) : (
          <span className="opacity-40">{isNote ? 'Notiz' : isText ? 'Text' : ''}</span>
        )}
      </div>
      {ports &&
        (['top', 'right', 'bottom', 'left'] as Side[]).map((s) => (
          <span
            key={s}
            data-wb-port={node.id}
            title="Ziehen zum Verbinden"
            className="absolute z-10 rounded-full border-accent bg-canvas opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent"
            style={{
              width: 11 / zoom,
              height: 11 / zoom,
              borderWidth: 2 / zoom,
              cursor: 'crosshair',
              ...(s === 'top' ? { top: -14 / zoom, left: `calc(50% - ${5.5 / zoom}px)` } : {}),
              ...(s === 'bottom' ? { bottom: -14 / zoom, left: `calc(50% - ${5.5 / zoom}px)` } : {}),
              ...(s === 'left' ? { left: -14 / zoom, top: `calc(50% - ${5.5 / zoom}px)` } : {}),
              ...(s === 'right' ? { right: -14 / zoom, top: `calc(50% - ${5.5 / zoom}px)` } : {}),
            }}
          />
        ))}
      {selectionRing}
      {!node.locked && handles}
      {lockBadge}
      {aiBadge}
    </div>
  );
}

function EditBox({ node, isNew, onDone, single }: { node: WbNode; isNew: boolean; onDone: (id: string, text: string, isNew: boolean) => void; single?: boolean }) {
  const [value, setValue] = useState(node.text === 'Rahmen' && isNew ? '' : node.text);
  const done = useRef(false);
  const finish = (text: string) => {
    if (done.current) return;
    done.current = true;
    onDone(node.id, text, isNew);
  };
  const ref = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);
  if (single) {
    return (
      <input
        ref={(el) => {
          ref.current = el;
        }}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => finish(value.trim() || 'Rahmen')}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' || e.key === 'Escape') finish(value.trim() || 'Rahmen');
        }}
        onPointerDown={(e) => e.stopPropagation()}
        className="w-full bg-transparent text-[14px] font-semibold text-fg outline-none"
      />
    );
  }
  return (
    <textarea
      ref={(el) => {
        ref.current = el;
      }}
      data-wb-scroll
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) finish(value);
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      placeholder={node.type === 'shape' ? 'Text' : '# Titel\n- Punkt\n[ ] Aufgabe'}
      className={cn('h-full w-full resize-none bg-transparent leading-[1.45] text-inherit outline-none placeholder:text-current/35', node.type === 'shape' && 'text-center')}
      style={{ fontSize: 'inherit' }}
    />
  );
}

/* ---------------------------------------------------------------- edges */

function EdgeView({ edge, g, selected, zoom }: { edge: WbEdge; g: EdgeGeometry; selected: boolean; zoom: number }) {
  const [hover, setHover] = useState(false);
  const stroke = selected ? 'var(--color-accent)' : EDGE_COLOR[edge.color ?? 'gray'];
  const width = Math.max(1.6, 1.8 / Math.max(zoom, 0.5)) * (hover && !selected ? 1.35 : 1);
  const arrow = edge.arrow ?? 'end';
  const head = Math.max(10, 11 / Math.max(zoom, 0.6));
  return (
    <g onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)} opacity={selected || hover ? 1 : 0.88}>
      <path d={g.d} fill="none" stroke="transparent" strokeWidth={14 / zoom} style={{ pointerEvents: 'stroke', cursor: 'pointer' }} data-wb-edge={edge.id} />
      {selected && <path d={g.d} fill="none" stroke="var(--color-accent)" strokeOpacity={0.25} strokeWidth={width + 6 / zoom} strokeLinecap="round" strokeLinejoin="round" />}
      <path
        d={g.d}
        fill="none"
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={edge.style === 'dashed' ? `${5 * width} ${4 * width}` : undefined}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {(arrow === 'end' || arrow === 'both') && <path d={arrowHead(g.end, g.endDir, head)} fill={stroke} stroke={stroke} strokeWidth={1} strokeLinejoin="round" />}
      {arrow === 'both' && <path d={arrowHead(g.start, g.startDir, head)} fill={stroke} stroke={stroke} strokeWidth={1} strokeLinejoin="round" />}
    </g>
  );
}

function GhostEdge({ from, to }: { from: WbNode; to: WbNode | Pt }) {
  const g = edgePath(from, to);
  return (
    <g>
      <path d={g.d} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeDasharray="6 5" />
      <path d={arrowHead(g.end, 'w' in to ? g.endDir : { x: to.x - g.start.x, y: to.y - g.start.y }, 11)} fill="var(--color-accent)" />
    </g>
  );
}

function EdgeLabel({ edge, at, selected, editing, onDone }: { edge: WbEdge; at: Pt; selected: boolean; editing: boolean; onDone: (label: string) => void }) {
  const [value, setValue] = useState(edge.label ?? '');
  const done = useRef(false);
  useEffect(() => {
    if (editing) {
      done.current = false;
      setValue(edge.label ?? '');
    }
  }, [editing, edge.label]);
  const finish = () => {
    if (done.current) return;
    done.current = true;
    onDone(value.trim());
  };
  return (
    <div className="absolute" style={{ left: at.x, top: at.y, transform: 'translate(-50%, -50%)' }}>
      {editing ? (
        <input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={finish}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' || e.key === 'Escape') finish();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          placeholder="Beschriftung"
          className="w-[140px] rounded-md bg-elevated px-2 py-0.5 text-center text-[12px] text-fg ring-1 ring-accent outline-none"
        />
      ) : (
        <span
          data-wb-edge={edge.id}
          data-no-i18n
          className={cn('block cursor-pointer rounded-full bg-elevated px-2 py-[1px] text-[11.5px] font-medium whitespace-nowrap text-fg/85 shadow-sm ring-1', selected ? 'ring-accent text-fg' : 'ring-line')}
        >
          {edge.label}
        </span>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- selection bar */

function SelectionBar({
  view,
  bounds,
  edge,
  edgeMid,
  nodes,
  onColor,
  onShape,
  onEdgeStyle,
  onEditLabel,
  onDuplicate,
  onLock,
  onDelete,
}: {
  view: View;
  bounds: { x: number; y: number; w: number; h: number } | null;
  edge: WbEdge | null;
  edgeMid: Pt | null;
  nodes: WbNode[];
  onColor: (c: WbColor) => void;
  onShape: (s: WbShape) => void;
  onEdgeStyle: (patch: Partial<WbEdge>) => void;
  onEditLabel: () => void;
  onDuplicate: () => void;
  onLock: (locked: boolean) => void;
  onDelete: () => void;
}) {
  const anchorPt = edge && edgeMid ? edgeMid : bounds ? { x: bounds.x + bounds.w / 2, y: bounds.y } : null;
  if (!anchorPt) return null;
  const sx = anchorPt.x * view.zoom + view.x;
  const sy = anchorPt.y * view.zoom + view.y - (edge ? 28 : 14);
  const current = edge ? edge.color ?? 'gray' : nodes[0]?.color;
  const shapes = nodes.filter((n) => n.type === 'shape');
  return (
    <div
      data-wb-ui
      className="absolute z-20 flex -translate-x-1/2 -translate-y-full items-center gap-1 rounded-xl bg-elevated/95 p-1 shadow-lg ring-1 ring-line"
      style={{ left: Math.max(150, sx), top: Math.max(52, sy) }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {WB_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          title={COLOR_LABEL[c]}
          aria-label={COLOR_LABEL[c]}
          aria-pressed={current === c}
          onClick={() => onColor(c)}
          className={cn('h-5 w-5 rounded-full ring-offset-1 ring-offset-elevated', current === c && 'ring-2 ring-fg/70')}
          style={{ background: EDGE_COLOR[c] }}
        />
      ))}
      {shapes.length > 0 && (
        <>
          <span className="mx-0.5 h-5 w-px bg-line" />
          <Select
            value={shapes[0]!.shape ?? 'rounded'}
            onChange={(e) => onShape(e.target.value as WbShape)}
            title="Form"
            className="h-7 min-w-[92px] rounded-lg border-transparent bg-transparent ps-2 pe-1.5 text-[11.5px] text-muted hover:bg-white/[0.06] hover:text-fg"
          >
            {SHAPES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </Select>
        </>
      )}
      {edge && (
        <>
          <span className="mx-0.5 h-5 w-px bg-line" />
          <ToolButton active={edge.style === 'dashed'} label="Gestrichelt" onClick={() => onEdgeStyle({ style: edge.style === 'dashed' ? 'solid' : 'dashed' })}>
            <Minus size={14} className="[stroke-dasharray:3_3]" />
          </ToolButton>
          <ToolButton
            label={`Pfeil: ${edge.arrow === 'both' ? 'beide Seiten' : edge.arrow === 'none' ? 'keiner' : 'Ende'}`}
            onClick={() => onEdgeStyle({ arrow: edge.arrow === undefined || edge.arrow === 'end' ? 'both' : edge.arrow === 'both' ? 'none' : 'end' })}
          >
            <ArrowRight size={14} />
          </ToolButton>
          <ToolButton
            label={`Linie: ${edge.route === 'curve' ? 'Kurve' : edge.route === 'straight' ? 'gerade' : 'rechtwinklig'}`}
            onClick={() => onEdgeStyle({ route: edge.route === undefined || edge.route === 'elbow' ? 'curve' : edge.route === 'curve' ? 'straight' : 'elbow' })}
          >
            {edge.route === 'curve' ? <Spline size={14} /> : edge.route === 'straight' ? <Slash size={14} /> : <CornerDownRight size={14} />}
          </ToolButton>
          <ToolButton label="Beschriftung" onClick={onEditLabel}>
            <Type size={14} />
          </ToolButton>
        </>
      )}
      {!edge && (
        <ToolButton label="Duplizieren (Strg+D)" onClick={onDuplicate}>
          <Copy size={14} />
        </ToolButton>
      )}
      {!edge && (
        <ToolButton label={nodes.every((n) => n.locked) ? 'Entsperren' : 'Sperren (KI und Ziehen lassen es in Ruhe)'} onClick={() => onLock(!nodes.every((n) => n.locked))}>
          {nodes.every((n) => n.locked) ? <LockOpen size={14} /> : <Lock size={14} />}
        </ToolButton>
      )}
      <ToolButton label="Löschen (Entf)" onClick={onDelete}>
        <Trash2 size={14} />
      </ToolButton>
    </div>
  );
}
