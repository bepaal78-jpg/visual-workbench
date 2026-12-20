import { useSyncExternalStore } from 'react';
import type { WbBoardSlot } from '@visual-workbench/core';

/** Top-level page of the main window: the live previews or the project's whiteboard. */
export type WorkbenchPage = 'workspace' | 'whiteboard';

const KEY = 't3wb:page';
const BOARD_KEY = 't3wb:board';
let page: WorkbenchPage = (() => {
  try {
    return window.localStorage.getItem(KEY) === '"whiteboard"' ? 'whiteboard' : 'workspace';
  } catch {
    return 'workspace';
  }
})();
let activeBoard: WbBoardSlot = (() => {
  try {
    return window.localStorage.getItem(BOARD_KEY) === '"ai"' ? 'ai' : 'collab';
  } catch {
    return 'collab';
  }
})();
/** The AI changed a board while the user looked elsewhere. */
let unseenAi = false;
let unseenBoard: WbBoardSlot | null = null;
/** Node ids the AI just added – the canvas zooms to them once. */
let pendingReveal: string[] | null = null;
const listeners = new Set<() => void>();
const emit = (): void => listeners.forEach((l) => l());

export function setWorkbenchPage(next: WorkbenchPage): void {
  if (next === page) return;
  page = next;
  if (next === 'whiteboard') {
    unseenAi = false;
    if (unseenBoard === activeBoard) unseenBoard = null;
  }
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* memory only */
  }
  emit();
}

export function setWhiteboardSlot(next: WbBoardSlot): void {
  if (next === activeBoard) return;
  activeBoard = next;
  if (unseenBoard === next) unseenBoard = null;
  try {
    window.localStorage.setItem(BOARD_KEY, JSON.stringify(next));
  } catch {
    /* memory only */
  }
  emit();
}

export function getWorkbenchPage(): WorkbenchPage {
  return page;
}

export function noteWhiteboardAiChange(reveal: string[] | null, slot: WbBoardSlot = 'collab'): void {
  if (reveal?.length) {
    pendingReveal = reveal;
    activeBoard = slot;
    page = 'whiteboard';
    unseenAi = false;
    unseenBoard = null;
    try {
      window.localStorage.setItem(KEY, JSON.stringify(page));
      window.localStorage.setItem(BOARD_KEY, JSON.stringify(activeBoard));
    } catch {
      /* memory only */
    }
  } else {
    if (page !== 'whiteboard') unseenAi = true;
    if (page !== 'whiteboard' || activeBoard !== slot) unseenBoard = slot;
  }
  emit();
}

export function takePendingReveal(): string[] | null {
  const r = pendingReveal;
  pendingReveal = null;
  return r;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useWorkbenchPage(): {
  page: WorkbenchPage;
  activeBoard: WbBoardSlot;
  unseenAi: boolean;
  unseenBoard: WbBoardSlot | null;
  revealTick: string[] | null;
} {
  const p = useSyncExternalStore(subscribe, () => page);
  const b = useSyncExternalStore(subscribe, () => activeBoard);
  const u = useSyncExternalStore(subscribe, () => unseenAi);
  const ub = useSyncExternalStore(subscribe, () => unseenBoard);
  const r = useSyncExternalStore(subscribe, () => pendingReveal);
  return { page: p, activeBoard: b, unseenAi: u, unseenBoard: ub, revealTick: r };
}
