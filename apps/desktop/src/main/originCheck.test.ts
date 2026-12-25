import assert from 'node:assert/strict';
import test from 'node:test';
import { sameOrigin, visibleBounds } from './originCheck.js';

test('sameOrigin compares the whole origin, not a prefix', () => {
  const o = 'http://127.0.0.1:3773';
  assert.equal(sameOrigin(`${o}/chat?x=1`, o), true);
  assert.equal(sameOrigin(o, `${o}/`), true);
  assert.equal(sameOrigin('http://127.0.0.1:37730/', o), false);
  assert.equal(sameOrigin('http://127.0.0.1:3773@evil.example/', o), false);
  assert.equal(sameOrigin('about:blank', o), false);
  assert.equal(sameOrigin('', o), false);
  assert.equal(sameOrigin(o, null), false);
});

test('visibleBounds drops windows on an unplugged monitor', () => {
  const main = { x: 0, y: 0, width: 1920, height: 1040 };
  const second = { x: 1920, y: 0, width: 1920, height: 1040 };
  const win = { x: 2200, y: 100, width: 800, height: 600 };
  assert.deepEqual(visibleBounds(win, [main, second]), win);
  assert.equal(visibleBounds(win, [main]), undefined);
  assert.equal(visibleBounds({ ...win, x: 100, y: -500 }, [main]), undefined);
  assert.equal(visibleBounds(undefined, [main]), undefined);
  assert.equal(visibleBounds({ x: NaN, y: 0, width: 5, height: 5 }, [main]), undefined);
});
