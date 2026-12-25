import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isUiFile } from './uiFile.js';

describe('isUiFile', () => {
  const yes = [
    'src/App.tsx',
    'C:\\work\\shop\\src\\components\\Card.tsx',
    '/srv/api/shop/src/App.vue',
    'index.html',
    'styles/main.scss',
    'main.js',
    'src/components/format.ts',
    'app/src/main/res/layout/activity_main.xml',
    'lib/home_page.dart',
  ];
  it('is true for files that shape the page', () => {
    for (const f of yes) assert.equal(isUiFile(f), true, f);
  });

  const no = [
    null,
    '',
    'package.json',
    'README.md',
    'src/server/index.ts',
    'src/App.test.tsx',
    'vite.config.js',
    'src/types.d.ts',
    'src/lib/db.ts',
    'app/api/users/route.ts',
    'scripts/build.js',
    'node_modules/x/index.js',
    'main.py',
  ];
  it('is false for logic, config, tests and docs', () => {
    for (const f of no) assert.equal(isUiFile(f), false, String(f));
  });

  it('judges only the part inside the project', () => {
    assert.equal(isUiFile('/home/me/scripts/shop/index.html', '/home/me/scripts/shop'), true);
    assert.equal(isUiFile('/home/me/shop/scripts/x.html', '/home/me/shop'), false);
  });
});
