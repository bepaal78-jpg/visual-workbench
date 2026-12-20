import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCollector, errorKey } from './autoErrors.js';

test('dedups with counts, take() marks errors as read', () => {
  const c = new ErrorCollector();
  c.reset('/p');
  c.add('seite', 'TypeError: a is undefined');
  c.add('seite', '2026-12-16T10:00:00.000Z TypeError: a is undefined');
  c.add('server', 'Module not found: x');
  const r = c.take();
  assert.equal(r.total, 2);
  assert.equal(r.errors.find((e) => e.source === 'seite')?.count, 2);
  assert.equal(c.take().total, 0);
});

test('keep leaves them; noise is ignored; reset per project', () => {
  const c = new ErrorCollector();
  c.reset('/a');
  c.add('server', 'Dev-Server unerwartet beendet (Code 255)');
  c.add('server', 'boom');
  assert.equal(c.take({ keep: true }).total, 1);
  assert.equal(c.take({ keep: true }).total, 1);
  c.reset('/b');
  assert.equal(c.getProject(), '/b');
  assert.equal(c.take().total, 0);
  assert.equal(errorKey('x abcdef0123456789 y'), errorKey('x 0123456789abcdef y'));
});
