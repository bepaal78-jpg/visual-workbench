import path from 'node:path';
import { isUiFile, type AiActivityStep, type SurfaceType } from '@visual-workbench/core';
import type { AiDrawPayload } from './aiOverlay.js';

/*
 * Shows every UI edit of the AI in the live previews, one after the other: pointer + highlight sit on
 * the changed element as soon as the page has it. Edits that arrive while another one is shown wait in
 * a short queue, so a quick series of edits is visible as a series instead of only its last one.
 */

/** Tries after an edit arrived (ms): hot reload usually needs 50–500 ms, big pages up to 2.5 s. */
const TRIES = [0, 120, 250, 450, 800, 1400, 2500];
/** With more edits waiting, one that can't be located yet gives way after this long. */
const BUSY_LIMIT = 1000;
/** Every located edit stays at least this long before the pointer moves on. */
const HOLD = 900;
const MAX_WAITING = 4;
/** An edit that waited this long is history, not "right now". */
const STALE = 30_000;
/** The pointer leaves the page this long after the last located edit. */
const CLEAR_AFTER = 12_000;
/** A full page reload wipes the pointer: show it again on the new page within this time. */
const REDRAW_WINDOW = 15_000;
/** Before that, an unrelated page change (counter, clock) must not be taken for the edit. */
const GUESS_AFTER = 440;
/** Without hot reload the page needs a real reload when the edit still isn't visible by then. */
const FORCE_RELOAD_AFTER = 900;
/** Server code of projects without hot reload also changes the page. */
const SOURCE = /\.(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|cs|php|json|ya?ml|toml|md)$/i;

export interface AiEditShowDeps {
  root(): string | null;
  /** Surfaces that show the live project right now. */
  surfaces(): SurfaceType[];
  /** null = this surface has no page to draw on. */
  draw(surface: SurfaceType, payload: AiDrawPayload): Promise<{ found: boolean; how: string } | null>;
  hasHmr(): boolean;
  reload(surface: SurfaceType): void;
  clear(): void;
  /** The edit is visible in this step's previews (for the timeline picture). */
  onShown?(step: AiActivityStep, surfaces: SurfaceType[]): void;
}

interface Job {
  step: AiActivityStep;
  queuedAt: number;
}

export function payloadOf(step: AiActivityStep): AiDrawPayload {
  const frags = step.fragments ?? [];
  const selectors = frags.filter((f) => f.startsWith('css:')).map((f) => f.slice(4));
  return {
    label: step.file ? `KI · ${path.basename(step.file.replace(/\\/g, '/'))}${selectors[0] ? ` · ${selectors[0]}` : ''}` : '',
    texts: frags.filter((f) => !f.startsWith('.') && !f.startsWith('css:')),
    classes: frags.filter((f) => f.startsWith('.')).map((f) => f.slice(1)),
    selectors,
    since: (Date.parse(step.at) || Date.now()) - 600,
    frame: true,
    onlyIfFound: true,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class AiEditShow {
  private waiting: Job[] = [];
  private current: Job | null = null;
  private last: { payload: AiDrawPayload; at: number } | null = null;
  private clearTimer: NodeJS.Timeout | null = null;
  private pageShownAt: Partial<Record<SurfaceType, number>> = {};
  private redrawSeq: Partial<Record<SurfaceType, number>> = {};
  private stopped = false;

  constructor(private readonly deps: AiEditShowDeps) {}

  add(step: AiActivityStep): void {
    if (this.stopped || (step.kind !== 'edit' && step.kind !== 'write') || step.status === 'failed') return;
    if (!isUiFile(step.file, this.deps.root())) {
      if (step.status === 'completed' && SOURCE.test(step.file ?? '')) void this.reloadIfNeeded(Date.now());
      return;
    }
    // Still being written and no text known yet: nothing to point at.
    if (step.status === 'running' && !step.fragments?.length) return;
    const job: Job = { step, queuedAt: Date.now() };
    const same = this.waiting.findIndex((j) => j.step.file === step.file);
    if (same >= 0) this.waiting[same] = job;
    else this.waiting.push(job);
    if (this.waiting.length > MAX_WAITING) this.waiting.shift();
    if (!this.current) void this.run();
  }

  /** A page finished loading: its first render must not count as the edit, so locate by content only. */
  pageShown(surface: SurfaceType): void {
    this.pageShownAt[surface] = Date.now();
    const last = this.last;
    if (!last || Date.now() - last.at > REDRAW_WINDOW) return;
    const seq = (this.redrawSeq[surface] = (this.redrawSeq[surface] ?? 0) + 1);
    void (async () => {
      const started = Date.now();
      for (const t of TRIES) {
        await sleep(Math.max(0, started + t - Date.now()));
        if (this.stopped || this.redrawSeq[surface] !== seq || this.last !== last) return;
        const res = await this.deps.draw(surface, { ...last.payload, since: Date.now() + 60_000, keepOnMiss: true });
        if (!res || res.found) return;
      }
    })();
  }

  stop(): void {
    this.stopped = true;
    this.waiting = [];
    if (this.clearTimer) clearTimeout(this.clearTimer);
    this.clearTimer = null;
  }

  /** Another project was opened: nothing of the old one may appear there. */
  reset(): void {
    this.waiting = [];
    this.current = null;
    this.last = null;
    if (this.clearTimer) clearTimeout(this.clearTimer);
    this.clearTimer = null;
  }

  private superseded(job: Job): boolean {
    return this.stopped || this.current !== job || this.waiting.some((j) => j.step.file === job.step.file);
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      const job = this.waiting.shift();
      if (!job) return;
      if (Date.now() - job.queuedAt > STALE) continue;
      this.current = job;
      const payload = payloadOf(job.step);
      this.last = { payload, at: Date.now() };
      const surfaces = this.deps.surfaces();
      const found = await Promise.all(surfaces.map((s) => this.show(s, job, payload).catch(() => false)));
      const shown = surfaces.filter((_, i) => found[i]);
      if (this.current !== job) {
        // reset() while drawing; a newer run() owns `current` if there is one.
        if (this.current) return;
        continue;
      }
      if (shown.length) {
        this.scheduleClear();
        this.deps.onShown?.(job.step, shown);
        const until = Date.now() + HOLD;
        // A newer state of the same file may take over at once; other files wait their turn.
        while (Date.now() < until && !this.superseded(job)) await sleep(60);
      }
      if (this.current !== job) return; // reset() while holding
      this.current = null;
    }
  }

  private async show(surface: SurfaceType, job: Job, payload: AiDrawPayload): Promise<boolean> {
    const started = Date.now();
    let found = false;
    let reloaded = false;
    for (let i = 0; i < TRIES.length; i++) {
      await sleep(Math.max(0, started + TRIES[i]! - Date.now()));
      if (this.superseded(job)) return found;
      const freshPage = (this.pageShownAt[surface] ?? 0) >= job.queuedAt;
      const busy = this.waiting.length > 0 && Date.now() - started >= BUSY_LIMIT;
      const final = i === TRIES.length - 1 || busy;
      const res = await this.deps.draw(surface, {
        ...payload,
        since: reloaded || freshPage ? Date.now() + 60_000 : payload.since,
        keepOnMiss: found || !final,
        // Hot reload needs a moment; until then only accept places that name the edit itself.
        strict: found || (!final && Date.now() - started < GUESS_AFTER),
      });
      if (!res) {
        // Page is just being replaced (reload/navigation): keep trying, it comes back.
        if (final) return found;
        continue;
      }
      if (res.found) {
        found = true;
        // Rule or changed element: exact. A text/class match may still be the old page: look again shortly.
        if (res.how === 'css' || res.how === 'mutation' || Date.now() - started >= 700) return true;
        continue;
      }
      if (final) return found;
      if (!found && !reloaded && !freshPage && job.step.status === 'completed' && !this.deps.hasHmr() && Date.now() - started >= FORCE_RELOAD_AFTER) {
        reloaded = true;
        this.deps.reload(surface);
      }
    }
    return found;
  }

  private async reloadIfNeeded(since: number): Promise<void> {
    if (this.deps.hasHmr()) return;
    await sleep(FORCE_RELOAD_AFTER);
    if (this.stopped) return;
    for (const s of this.deps.surfaces()) {
      if ((this.pageShownAt[s] ?? 0) >= since) continue;
      this.pageShownAt[s] = Date.now(); // several files saved together: one reload
      this.deps.reload(s);
    }
  }

  private scheduleClear(): void {
    if (this.clearTimer) clearTimeout(this.clearTimer);
    this.clearTimer = setTimeout(() => {
      this.clearTimer = null;
      this.last = null;
      this.deps.clear();
    }, CLEAR_AFTER);
  }
}
