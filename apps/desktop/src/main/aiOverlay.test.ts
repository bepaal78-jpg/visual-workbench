import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addedLinesOfDiff, cssSelectorsOfEdit, editFragments, stepFragments } from './aiOverlay.js';
import { describe, it } from 'node:test';

test('editFragments pulls visible text and class names out of an edit', () => {
  const f = editFragments(`<button className="rounded-xl bg-violet-600 px-4">Jetzt kostenlos testen</button>\n<p>{t('x')}</p>`);
  assert.ok(f.texts.includes('jetzt kostenlos testen'));
  assert.ok(f.classes.includes('bg-violet-600'));
});

test('editFragments ignores imports and file paths', () => {
  const f = editFragments(`import { Button } from './ui/button.tsx';\nconst x = useState(0);`);
  assert.deepEqual(f.texts, []);
});

test('addedLinesOfDiff keeps only added lines', () => {
  assert.equal(addedLinesOfDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new line\n same'), 'new line');
});

describe('cssSelectorsOfEdit / stepFragments', () => {
  it('finds the rule of a one-line CSS edit in a diff', () => {
    const diff = [
      '--- a/src/style.css',
      '+++ b/src/style.css',
      '@@ -3,7 +3,7 @@',
      ' .hero{padding:40px 24px}',
      '-.cta{padding:8px 14px;background:#ccc}',
      '+.cta{padding:14px 28px;background:#2563eb}',
      ' .list{display:flex}',
    ].join('\n');
    assert.deepEqual(cssSelectorsOfEdit('/x/src/style.css', diff, true), ['.cta']);
  });
  it('finds the enclosing selector of a changed declaration in a multi-line rule', () => {
    const diff = ['@@ -1,5 +1,5 @@', ' .newsletter button,', ' .btn:hover {', '-  color: red;', '+  color: blue;', ' }', ' .x { a: b }'].join('\n');
    assert.deepEqual(cssSelectorsOfEdit('a.scss', diff, true), ['.newsletter button', '.btn']);
    const diff2 = ['@@ -1,5 +1,5 @@', ' .newsletter button, .btn:hover {', '-  color: red;', '+  color: blue;', ' }', ' .x { a: b }'].join('\n');
    assert.deepEqual(cssSelectorsOfEdit('a.scss', diff2, true), ['.newsletter button', '.btn']);
  });
  it('ignores non-style files and keeps texts for markup', () => {
    assert.deepEqual(cssSelectorsOfEdit('index.html', '.cta{a:b}', false), []);
    const f = stepFragments('index.html', '<button class="cta">Jetzt entdecken</button>');
    assert.ok(f.includes('jetzt entdecken'));
    assert.deepEqual(stepFragments('s.css', '.top{background:#1e3a8a}\nnav a{color:#fff}'), ['css:.top', 'css:nav a']);
  });
  it('points a rewritten markup line only at its new texts', () => {
    const diff = [
      '@@ -1,1 +1,1 @@',
      '-<section class="hero"><h2>Willkommen</h2><p>Frische Produkte</p><button class="cta">Jetzt kaufen</button></section>',
      '+<section class="hero"><h2>Willkommen im Testladen</h2><p>Frische Produkte</p><button class="cta">Jetzt kaufen</button></section>',
    ].join('\n');
    assert.deepEqual(stepFragments('index.html', addedLinesOfDiff(diff), diff), ['willkommen im testladen']);
  });
});
