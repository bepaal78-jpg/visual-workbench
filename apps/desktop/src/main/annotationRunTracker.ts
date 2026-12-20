import type { AnnotationStatus } from '@visual-workbench/core';

/*
 * Markings sent to the open chat move to "Erledigt" by themselves once the AI has worked on them:
 *   sent → queued → (chat shows the AI running) in_progress → (run over) resolved.
 * The run state comes from T3's own composer (stop button) or T3's database – no tokens, no CLI.
 * A run that was interrupted or never started leaves the markings open/queued.
 * Polls only while a sent batch is waiting; otherwise no timer at all.
 */

export interface RunTrackerDeps {
  /** true = AI of that chat works, false = idle, null = can't tell right now. */
  isBusy(threadId: string | null): Promise<boolean | null>;
  /** Status of the thread's latest run in T3's database ('completed', 'failed', 'interrupted', …) or null. */
  lastRunStatus?(threadId: string | null): string | null;
  getStatus(id: string): AnnotationStatus | null;
  setStatus(id: string, status: AnnotationStatus, note?: string): void;
  log(...args: unknown[]): void;
  now?(): number;
  pollMs?: number;
}

interface Batch {
  ids: string[];
  threadId: string | null;
  sentAt: number;
  sawBusy: boolean;
  idleChecks: number;
}

/** Give up waiting for a run to start after this long (the message may have been queued behind another run). */
const START_TIMEOUT_MS = 10 * 60_000;
/** A run never takes longer than this; afterwards the batch is dropped (markings stay as they are). */
const MAX_AGE_MS = 4 * 60 * 60_000;
/** "Idle" must be seen this many polls in a row (the stop button flickers between tool steps). */
const IDLE_CONFIRM = 2;

const FAILED = new Set(['failed', 'error', 'interrupted', 'cancelled', 'canceled', 'stopped']);

export class AnnotationRunTracker {
  private batches: Batch[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;

  constructor(private readonly deps: RunTrackerDeps) {}

  /** Markings were submitted to the chat `threadId`. */
  track(ids: string[], threadId: string | null): void {
    if (!ids.length) return;
    const set = new Set(ids);
    // A marking re-sent in a newer batch belongs to that batch only.
    for (const b of this.batches) b.ids = b.ids.filter((id) => !set.has(id));
    this.batches = this.batches.filter((b) => b.ids.length);
    this.batches.push({ ids: [...set], threadId, sentAt: this.now(), sawBusy: false, idleChecks: 0 });
    this.schedule(1500);
  }

  pending(): number {
    return this.batches.reduce((n, b) => n + b.ids.length, 0);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.batches = [];
  }

  /** One check of every waiting batch (exposed for tests). */
  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const now = this.now();
      const keep: Batch[] = [];
      for (const b of this.batches) {
        // Markings deleted or already resolved/reopened by hand (or by the AI via MCP) need no tracking.
        b.ids = b.ids.filter((id) => {
          const st = this.deps.getStatus(id);
          return st === 'open' || st === 'queued' || st === 'in_progress';
        });
        if (!b.ids.length || now - b.sentAt > MAX_AGE_MS) continue;
        const busy = await this.deps.isBusy(b.threadId);
        if (busy === true) {
          b.idleChecks = 0;
          if (!b.sawBusy) {
            b.sawBusy = true;
            for (const id of b.ids) if (this.deps.getStatus(id) !== 'in_progress') this.deps.setStatus(id, 'in_progress');
          }
          keep.push(b);
          continue;
        }
        if (busy === false && b.sawBusy) {
          b.idleChecks++;
          if (b.idleChecks < IDLE_CONFIRM) {
            keep.push(b);
            continue;
          }
          const last = this.deps.lastRunStatus?.(b.threadId) ?? null;
          if (last && FAILED.has(last)) {
            this.deps.log(`run tracker: run ${last} – ${b.ids.join(',')} back to open`);
            for (const id of b.ids) this.deps.setStatus(id, 'open');
          } else {
            this.deps.log(`run tracker: run done – ${b.ids.join(',')} → resolved`);
            for (const id of b.ids) this.deps.setStatus(id, 'resolved', 'Automatisch erledigt nach dem KI-Lauf');
          }
          continue;
        }
        if (!b.sawBusy && now - b.sentAt > START_TIMEOUT_MS) {
          this.deps.log(`run tracker: no run seen for ${b.ids.join(',')} – stop waiting`);
          continue;
        }
        keep.push(b);
      }
      this.batches = keep;
    } finally {
      this.polling = false;
      if (this.batches.length) this.schedule(this.deps.pollMs ?? 2500);
    }
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
