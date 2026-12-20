import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Supervisor } from './supervisor.js';

describe('Supervisor', () => {
  it('starts, lists and records failures', async () => {
    const s = new Supervisor();
    s.register({ name: 'a', start: () => undefined });
    s.register({ name: 'b', start: () => Promise.reject(new Error('port busy')) });
    s.register({ name: 'c' });
    assert.equal(await s.start('a'), true);
    assert.equal(await s.start('b'), false);
    const list = s.list();
    assert.equal(list.find((x) => x.name === 'a')?.status, 'running');
    assert.equal(list.find((x) => x.name === 'b')?.status, 'failed');
    assert.equal(list.find((x) => x.name === 'b')?.error, 'port busy');
    assert.equal(list.find((x) => x.name === 'c')?.status, 'running');
  });

  it('refuses duplicate names', () => {
    const s = new Supervisor();
    s.register({ name: 'x' });
    assert.throws(() => s.register({ name: 'x' }));
  });

  it('stops in reverse order, survives errors, is bounded and idempotent', async () => {
    const s = new Supervisor();
    const order: string[] = [];
    s.register({ name: 'first', stop: () => void order.push('first') });
    s.register({ name: 'broken', stop: () => Promise.reject(new Error('boom')) });
    s.register({ name: 'hangs', stop: () => new Promise(() => undefined) });
    s.register({ name: 'last', stop: () => void order.push('last') });
    const t0 = Date.now();
    const p = s.stopAll(150);
    assert.equal(s.stopAll(150), p);
    await p;
    assert.ok(Date.now() - t0 < 1000);
    assert.deepEqual(order, ['last', 'first']);
    assert.equal(s.list().find((x) => x.name === 'broken')?.status, 'failed');
    assert.equal(s.list().find((x) => x.name === 'hangs')?.status, 'running');
  });

  it('stopAllSync never throws', () => {
    const s = new Supervisor();
    let ran = 0;
    s.register({ name: 'a', stopSync: () => void ran++ });
    s.register({ name: 'b', stopSync: () => { throw new Error('x'); } });
    s.stopAllSync();
    assert.equal(ran, 1);
  });
});
