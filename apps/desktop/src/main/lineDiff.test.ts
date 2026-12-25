import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stepFragments } from './aiOverlay.js';
import { lineDiff } from './lineDiff.js';

describe('lineDiff', () => {
  it('is empty when nothing changed (also with other line endings)', () => {
    assert.equal(lineDiff('a\nb', 'a\nb'), '');
    assert.equal(lineDiff('a\r\nb', 'a\nb'), '');
  });

  it('reports only the changed lines', () => {
    const d = lineDiff('one\ntwo\nthree\nfour', 'one\nTWO\nthree\nfour\nfive').split('\n');
    assert.deepEqual(d.filter((l) => l[0] !== ' ').sort(), ['+TWO', '+five', '-two']);
    assert.ok(d.includes(' three'), 'unchanged line between two changes stays context');
  });

  it('handles new, emptied and very large files', () => {
    assert.equal(lineDiff('', 'a\nb'), '+a\n+b');
    assert.equal(lineDiff('a', ''), '-a');
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    const d = lineDiff(big.join('\n'), big.map((l) => l.toUpperCase()).join('\n'));
    assert.equal(d.split('\n').length, 10_000);
  });

  it('leads to the CSS rule around a changed declaration', () => {
    const css = '.a {\n  color: red;\n}\n.hero {\n  padding: 4px;\n  color: blue;\n}\n';
    const d = lineDiff(css, css.replace('blue', 'green'));
    assert.deepEqual(stepFragments('x.css', '  color: green;', d), ['css:.hero']);
  });
});
