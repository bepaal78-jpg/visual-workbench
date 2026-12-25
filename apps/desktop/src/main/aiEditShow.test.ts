import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AiActivityStep, SurfaceType } from '@visual-workbench/core';
import { AiEditShow, type AiEditShowDeps } from './aiEditShow.js';
import type { AiDrawPayload } from './aiOverlay.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const step = (file: string, text: string, status: AiActivityStep['status'] = 'completed'): AiActivityStep =>
  ({ id: file + text, threadId: 't', kind: 'edit', status, file, label: file, fragments: text ? [text] : [], at: new Date().toISOString() }) as AiActivityStep;

function setup(over: Partial<AiEditShowDeps> = {}) {
  const drawn: { surface: SurfaceType; p: AiDrawPayload; found: boolean }[] = [];
  const reloads: SurfaceType[] = [];
  const page = new Set<string>();
  const show = new AiEditShow({
    root: () => '/p',
    surfaces: () => ['desktop', 'mobile'],
    draw: async (surface, p) => {
      const found = p.texts.some((t) => page.has(t));
      drawn.push({ surface, p, found });
      return { found, how: found ? 'mutation' : 'none' };
    },
    hasHmr: () => true,
    reload: (s) => reloads.push(s),
    clear: () => undefined,
    ...over,
  });
  return { show, drawn, reloads, page };
}

describe('AiEditShow', () => {
  it('shows an edit in both previews as soon as the page has it', async () => {
    const { show, drawn, page } = setup();
    show.add(step('/p/src/App.tsx', 'hello'));
    await wait(60);
    assert.ok(drawn.length && drawn.every((d) => !d.found && d.p.keepOnMiss));
    page.add('hello');
    await wait(250);
    assert.deepEqual(new Set(drawn.filter((d) => d.found).map((d) => d.surface)), new Set(['desktop', 'mobile']));
    show.stop();
  });

  it('shows a quick series one after the other, not only the last edit', async () => {
    const { show, drawn, page } = setup();
    for (const t of ['a1', 'b1']) page.add(t);
    show.add(step('/p/src/A.tsx', 'a1'));
    show.add(step('/p/src/B.tsx', 'b1'));
    await wait(1300);
    show.stop();
    assert.deepEqual([...new Set(drawn.filter((d) => d.found).map((d) => d.p.texts[0]))], ['a1', 'b1']);
  });

  it('a newer state of the same file takes over at once', async () => {
    const { show, drawn, page } = setup();
    page.add('v2');
    show.add(step('/p/src/A.tsx', 'v1'));
    await wait(30);
    show.add(step('/p/src/A.tsx', 'v2'));
    await wait(350);
    show.stop();
    assert.ok(drawn.some((d) => d.found && d.p.texts[0] === 'v2'));
  });

  it('draws nothing for server code, tests and commands', async () => {
    const { show, drawn, reloads } = setup();
    show.add(step('/p/server/db.ts', 'x'));
    show.add(step('/p/src/App.test.tsx', 'x'));
    show.add({ ...step('/p/src/App.tsx', 'x'), kind: 'command' });
    await wait(50);
    show.stop();
    assert.equal(drawn.length + reloads.length, 0);
  });

  it('reloads once per preview without hot reload, and not when the page reloaded itself', async () => {
    const a = setup({ hasHmr: () => false });
    a.show.add(step('/p/index.html', 'new'));
    const b = setup({ hasHmr: () => false });
    b.show.add(step('/p/index.html', 'new'));
    await wait(100);
    b.show.pageShown('desktop');
    b.show.pageShown('mobile');
    await wait(2600);
    a.show.stop();
    b.show.stop();
    assert.deepEqual([...a.reloads].sort(), ['desktop', 'mobile']);
    assert.deepEqual(b.reloads, []);
    assert.equal(a.drawn.at(-1)!.p.keepOnMiss, false); // the last try removes a pointer that would be wrong now
  });

  it('puts the pointer back after a full page reload', async () => {
    const { show, drawn, page } = setup();
    page.add('hello');
    show.add(step('/p/src/App.tsx', 'hello'));
    await wait(50);
    const before = drawn.length;
    show.pageShown('desktop');
    await wait(50);
    show.stop();
    assert.ok(drawn.slice(before).some((d) => d.surface === 'desktop' && d.found && d.p.since > Date.now()));
  });
});
