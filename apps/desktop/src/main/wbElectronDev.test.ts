import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyChanges, fastBuild, outputRoot } from './wbElectronDev.js';

test('fast build drops check-only steps', () => {
  assert.equal(fastBuild('tsc --noEmit && node build.mjs'), 'node build.mjs');
  assert.equal(fastBuild('npm run typecheck && esbuild src/x.ts && eslint .'), 'esbuild src/x.ts');
  assert.equal(fastBuild('tsc -p . && node copy.mjs'), 'tsc -p . && node copy.mjs');
  assert.equal(fastBuild('tsc --noEmit'), null);
  assert.equal(fastBuild(undefined), null);
});

test('output root from package main', () => {
  assert.equal(outputRoot('dist/main/app.cjs'), 'dist');
  assert.equal(outputRoot('./out/main.js'), 'out');
  assert.equal(outputRoot('main.js'), null);
  assert.equal(outputRoot('src/main.js'), null);
});

test('changes map to the smallest action', () => {
  const entry = '/p/dist/main/app.cjs';
  assert.equal(classifyChanges([], entry, null), 'none');
  assert.equal(classifyChanges(['/p/dist/ui/shell.css', '/p/dist/ui/shell.css.map'], entry, null), 'css');
  assert.equal(classifyChanges(['/p/dist/ui/shell.css', '/p/dist/ui/shell.js'], entry, null), 'reload');
  assert.equal(classifyChanges(['/p/dist/preload/shell.cjs'], entry, null), 'reload');
  assert.equal(classifyChanges(['/p/dist/main/app.cjs'], entry, null), 'restart');
  assert.equal(classifyChanges(['/p/dist/main/blocker-worker.cjs'], entry, new Set(['/p/dist/main/app.cjs'])), 'restart');
  assert.equal(classifyChanges(['/p/dist/lib/x.cjs'], entry, new Set(['/p/dist/lib/x.cjs'])), 'restart');
  assert.equal(classifyChanges(['/p/dist/lib/x.cjs'], entry, new Set(['/p/dist/main/app.cjs'])), 'reload');
});
