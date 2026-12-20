import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffFolders, sourceRootOf, unifiedDiff } from './versionDiff.js';

test('unifiedDiff marks changed lines with context', () => {
  const out = unifiedDiff('a\nb\nc\nd\ne', 'a\nb\nX\nd\ne\nf', 'x.txt');
  assert.deepEqual(out.filter((l) => /^[-+][^-+]/.test(l)), ['-c', '+X', '+f']);
  assert.ok(out.some((l) => l.startsWith('@@')));
});

test('unifiedDiff of identical text has no hunks', () => {
  assert.equal(unifiedDiff('a\nb', 'a\nb', 'y').length, 2);
});

test('diffFolders finds added, removed and modified files and skips node_modules/.env', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wb-diff-'));
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  for (const d of [a, b]) mkdirSync(path.join(d, 'src'), { recursive: true });
  for (const d of [a, b]) mkdirSync(path.join(d, 'node_modules'), { recursive: true });
  writeFileSync(path.join(a, 'src', 'same.ts'), 'x');
  writeFileSync(path.join(b, 'src', 'same.ts'), 'x');
  writeFileSync(path.join(a, 'src', 'mod.ts'), 'one\ntwo');
  writeFileSync(path.join(b, 'src', 'mod.ts'), 'one\nthree');
  writeFileSync(path.join(a, 'gone.ts'), 'g');
  writeFileSync(path.join(b, 'new.ts'), 'n');
  writeFileSync(path.join(b, 'node_modules', 'dep.js'), 'd');
  writeFileSync(path.join(b, '.env'), 'SECRET=1');
  const res = diffFolders(a, b);
  assert.deepEqual(res.files, [
    { path: 'gone.ts', change: 'removed' },
    { path: 'new.ts', change: 'added' },
    { path: 'src/mod.ts', change: 'modified' },
  ]);
  assert.match(res.diff, /-two\n\+three/);
  assert.equal(diffFolders(a, b, 'src').files.length, 1);
});

test('sourceRootOf maps a build folder to its project', () => {
  assert.equal(sourceRootOf('/root/app-v2/dist'), '/root/app-v2');
  assert.equal(sourceRootOf('/root/app-v2'), '/root/app-v2');
  assert.equal(sourceRootOf('/x/dist', '/y'), '/y');
});
