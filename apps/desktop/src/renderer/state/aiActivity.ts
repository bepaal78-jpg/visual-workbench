import { useSyncExternalStore } from 'react';
import type { AiActivityView } from '../../preload/api';

/**
 * Live "where is the AI working" feed (main/t3Activity.ts reads it from T3's database).
 * One subscription for the whole window, shared by the preview pill and the drawer tab.
 */
export interface AiActivitySnapshot extends AiActivityView {
  thumbs: Record<string, string>;
}

const EMPTY: AiActivitySnapshot = { running: false, threadId: null, steps: [], thumbs: {} };
let snapshot: AiActivitySnapshot = EMPTY;
const listeners = new Set<() => void>();
let started = false;

function emit(): void {
  for (const l of listeners) l();
}

function start(): void {
  if (started) return;
  started = true;
  const api = window.workbench;
  if (!api?.getAiActivity) return;
  void api
    .getAiActivity()
    .then((info) => {
      const withThumbs = info as AiActivityView & { thumbs?: Record<string, string> };
      snapshot = { ...withThumbs, thumbs: withThumbs.thumbs ?? {} };
      emit();
    })
    .catch(() => undefined);
  api.onAiActivity?.((info) => {
    // Keep thumbnails of steps that are still listed.
    const keep: Record<string, string> = {};
    for (const s of info.steps) if (snapshot.thumbs[s.id]) keep[s.id] = snapshot.thumbs[s.id]!;
    snapshot = { ...info, thumbs: keep };
    emit();
  });
  api.onAiStepThumb?.(({ id, dataUrl }) => {
    snapshot = { ...snapshot, thumbs: { ...snapshot.thumbs, [id]: dataUrl } };
    emit();
  });
}

function subscribe(cb: () => void): () => void {
  start();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useAiActivity(): AiActivitySnapshot {
  return useSyncExternalStore(subscribe, () => snapshot);
}
