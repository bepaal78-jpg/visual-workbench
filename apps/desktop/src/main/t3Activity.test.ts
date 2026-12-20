import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AiActivityInfo, AiActivityStep } from '@visual-workbench/core';
import { T3Activity } from './t3Activity.js';

function make() {
  const events: { info: AiActivityInfo; fresh: AiActivityStep[] }[] = [];
  const a = new T3Activity({
    projectRoots: () => [],
    projectThreadIds: () => [],
    onChange: (info, fresh) => events.push({ info, fresh }),
    log: () => undefined,
  });
  return { a, events };
}
const ROOT = '/home/dev/projects/app';
const LOCAL = path.join('/mirror', 'app');
const map = (p: string): string | null => (p.startsWith(ROOT + '/') ? path.join(LOCAL, ...p.slice(ROOT.length + 1).split('/')) : null);
const edit = (id: string, runId: string, file: string, status = 'completed') => ({
  id,
  runId,
  threadId: 't1',
  type: 'file_change',
  status,
  updatedAt: new Date().toISOString(),
  fileName: file,
  diff: '+<h1>Hallo</h1>',
});

describe('server-side AI activity', () => {
  it('own run shows running immediately and maps files to the mirror', () => {
    const { a, events } = make();
    a.applyRemote({ runs: [{ runId: 'r1', threadId: 't1', ours: true }], items: [] }, ROOT, map);
    assert.equal(a.getInfo().running, true);
    a.applyRemote({ runs: [{ runId: 'r1', threadId: 't1', ours: true }], items: [edit('i1', 'r1', `${ROOT}/src/App.tsx`)] }, ROOT, map);
    const step = events.at(-1)!.fresh[0]!;
    assert.equal(step.file, path.join(LOCAL, 'src', 'App.tsx'));
    a.applyRemote({ runs: [], items: [] }, ROOT, map);
    assert.equal(a.getInfo().running, false);
  });

  it('a parent-folder chat counts only once it touches this project, then stays running', () => {
    const { a } = make();
    const runs = [{ runId: 'r2', threadId: 't2', ours: false }];
    a.applyRemote({ runs, items: [edit('x', 'r2', '/home/dev/projects/other/a.ts')] }, ROOT, map);
    assert.equal(a.getInfo().running, false);
    assert.equal(a.getInfo().steps.length, 0);
    a.applyRemote({ runs, items: [edit('y', 'r2', `${ROOT}/a.ts`)] }, ROOT, map);
    assert.equal(a.getInfo().running, true);
    a.applyRemote({ runs, items: [] }, ROOT, map);
    assert.equal(a.getInfo().running, true, 'heartbeat without new items keeps it running');
  });

  it('mirror change right after a live step is not shown twice', () => {
    const { a } = make();
    a.applyRemote({ runs: [{ runId: 'r1', threadId: 't1', ours: true }], items: [edit('i1', 'r1', `${ROOT}/src/App.tsx`)] }, ROOT, map);
    a.noteRemoteFileChange(path.join(LOCAL, 'src', 'App.tsx'));
    assert.equal(a.getInfo().steps.length, 1);
  });

  it('project switch keeps the server run state until the watcher stops', () => {
    const { a } = make();
    a.applyRemote({ runs: [{ runId: 'r1', threadId: 't1', ours: true }], items: [] }, ROOT, map);
    a.reset();
    assert.equal(a.getInfo().running, true);
    a.clearRemote();
    assert.equal(a.getInfo().running, false);
  });
});
