import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationStatus } from '@visual-workbench/core';
import { AnnotationRunTracker } from './annotationRunTracker.js';

function setup(initial: Record<string, AnnotationStatus>) {
  const status = new Map<string, AnnotationStatus>(Object.entries(initial));
  const notes = new Map<string, string>();
  let busy: boolean | null = null;
  let last: string | null = null;
  let t = 0;
  const tracker = new AnnotationRunTracker({
    isBusy: async () => busy,
    lastRunStatus: () => last,
    getStatus: (id) => status.get(id) ?? null,
    setStatus: (id, st, note) => {
      status.set(id, st);
      if (note) notes.set(id, note);
    },
    log: () => undefined,
    now: () => t,
    pollMs: 60_000,
  });
  return {
    tracker,
    status,
    notes,
    setBusy: (v: boolean | null) => (busy = v),
    setLast: (v: string | null) => (last = v),
    advance: (ms: number) => (t += ms),
  };
}

describe('AnnotationRunTracker', () => {
  it('moves sent markings to resolved once the AI run is over', async () => {
    const s = setup({ D1: 'queued', M2: 'queued' });
    s.tracker.track(['D1', 'M2'], 'thread-1');
    s.setBusy(true);
    await s.tracker.poll();
    assert.equal(s.status.get('D1'), 'in_progress');
    s.setBusy(false);
    await s.tracker.poll(); // first idle check only
    assert.equal(s.status.get('D1'), 'in_progress');
    await s.tracker.poll();
    assert.equal(s.status.get('D1'), 'resolved');
    assert.equal(s.status.get('M2'), 'resolved');
    assert.match(s.notes.get('D1') ?? '', /Automatisch/);
    assert.equal(s.tracker.pending(), 0);
    s.tracker.dispose();
  });

  it('a short idle flicker between tool steps does not resolve', async () => {
    const s = setup({ D1: 'queued' });
    s.tracker.track(['D1'], 't');
    s.setBusy(true);
    await s.tracker.poll();
    s.setBusy(false);
    await s.tracker.poll();
    s.setBusy(true);
    await s.tracker.poll();
    s.setBusy(false);
    await s.tracker.poll();
    assert.equal(s.status.get('D1'), 'in_progress');
    s.tracker.dispose();
  });

  it('an interrupted run puts the markings back to open', async () => {
    const s = setup({ D1: 'queued' });
    s.tracker.track(['D1'], 't');
    s.setBusy(true);
    await s.tracker.poll();
    s.setBusy(false);
    s.setLast('interrupted');
    await s.tracker.poll();
    await s.tracker.poll();
    assert.equal(s.status.get('D1'), 'open');
    s.tracker.dispose();
  });

  it('never resolves without having seen the AI work, and gives up after the start timeout', async () => {
    const s = setup({ D1: 'queued' });
    s.tracker.track(['D1'], 't');
    s.setBusy(false);
    await s.tracker.poll();
    await s.tracker.poll();
    assert.equal(s.status.get('D1'), 'queued');
    s.advance(11 * 60_000);
    await s.tracker.poll();
    assert.equal(s.tracker.pending(), 0);
    assert.equal(s.status.get('D1'), 'queued');
    s.tracker.dispose();
  });

  it('skips markings resolved, reopened or deleted meanwhile', async () => {
    const s = setup({ D1: 'queued', D2: 'queued' });
    s.tracker.track(['D1', 'D2'], 't');
    s.status.set('D1', 'resolved');
    s.status.delete('D2');
    await s.tracker.poll();
    assert.equal(s.tracker.pending(), 0);
    s.tracker.dispose();
  });

  it('a re-sent marking only belongs to the newest batch', async () => {
    const s = setup({ D1: 'queued', D2: 'queued' });
    s.tracker.track(['D1', 'D2'], 'a');
    s.tracker.track(['D2'], 'b');
    assert.equal(s.tracker.pending(), 2);
    s.tracker.dispose();
  });
});
