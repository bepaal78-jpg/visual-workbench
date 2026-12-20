import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_GUARD_JS, ISLAND_HOST_JS, PREWARM_JS, navigateJs } from '../renderer/lib/t3Island.js';

test('island scripts are valid JavaScript', () => {
  for (const js of [CHAT_GUARD_JS, ISLAND_HOST_JS, PREWARM_JS, navigateJs('http://127.0.0.1:3773/settings/general')]) {
    assert.doesNotThrow(() => new Function(js));
  }
});

test('chat guard only remembers real chat routes', () => {
  const m = CHAT_GUARD_JS.match(/if \(!(\/.*\/)\.test\(location\.pathname\)\)/);
  assert.ok(m, 'route regex present');
  const re = new Function(`return ${m[1]}`)() as RegExp;
  assert.ok(re.test('/settings/general'));
  assert.ok(re.test('/usage'));
  assert.ok(!re.test('/draft/abc'));
  assert.ok(!re.test('/settingsx'));
});

test('island scripts do not depend on animation frames (hidden views get none)', () => {
  assert.ok(!/requestAnimationFrame/.test(CHAT_GUARD_JS + ISLAND_HOST_JS));
});

test('island CSS never nests :has() (Chromium drops such rules entirely)', () => {
  for (const js of [CHAT_GUARD_JS, ISLAND_HOST_JS]) {
    for (const m of js.matchAll(/:has\(/g)) {
      let depth = 1;
      let i = m.index + 5;
      for (; i < js.length && depth > 0; i++) {
        if (js[i] === '(') depth++;
        else if (js[i] === ')') depth--;
      }
      assert.ok(!js.slice(m.index + 5, i).includes(':has('), `nested :has in ${js.slice(m.index, i)}`);
    }
  }
});
