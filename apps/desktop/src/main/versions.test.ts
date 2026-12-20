import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildVersions, classifyName, detectBasePath, serveStatic, stemOf, type FolderFacts } from './versions.js';

describe('version detection', () => {
  it('derives the product stem from versioned names', () => {
    assert.equal(stemOf('Acme-v2'), 'acme');
    assert.equal(stemOf('Acme-2.0'), 'acme');
    assert.equal(stemOf('acme-website-new'), 'acme');
    assert.equal(stemOf('Shop_20261030'), 'shop');
  });

  it('classifies siblings as version, related app or unrelated', () => {
    assert.equal(classifyName('Acme', 'acme'), 'version');
    assert.equal(classifyName('Acme-2.0', 'acme'), 'version');
    assert.equal(classifyName('acme-v3-final', 'acme'), 'version');
    assert.equal(classifyName('acme-website-new', 'acme'), 'related');
    assert.equal(classifyName('acmely', 'acme'), null);
    assert.equal(classifyName('other', 'acme'), null);
  });

  it('lists only real versions of this project (no other apps, no loose folders)', () => {
    const facts: FolderFacts[] = [
      { name: 'Acme-v2', path: '/p/Acme-v2', markers: ['package.json'], servable: [], mtime: 9 },
      {
        name: 'Acme-2.0',
        path: '/p/Acme-2.0',
        markers: ['package.json'],
        servable: [{ rel: 'public', mtime: 5, size: 10 }],
        mtime: 5,
      },
      {
        name: 'acme-website-new',
        path: '/p/acme-website-new',
        markers: ['package.json'],
        servable: [{ rel: 'dist', mtime: 7, size: 10 }],
        mtime: 7,
      },
      { name: 'Acme', path: '/p/Acme', markers: ['index.html'], servable: [{ rel: '.', mtime: 3, size: 10 }], mtime: 3 },
      { name: 'unrelated', path: '/p/unrelated', markers: ['package.json'], servable: [], mtime: 1 },
      { name: 'Acme-alt', path: '/p/Acme-alt', markers: [], servable: [], mtime: 1 },
    ];
    const list = buildVersions(facts, '/p/Acme-v2/', 'acme', true);
    assert.deepEqual(
      list.map((v) => [v.name, v.group, v.kind]),
      [
        ['Acme-2.0', 'version', 'project'],
        ['Acme', 'version', 'static'],
      ],
    );
    assert.equal(list[1]!.location, '/p/Acme');
  });

  it('prefers live project over a stale static build when source files are newer', () => {
    const facts: FolderFacts[] = [
      {
        name: 'Acme-2.0',
        path: '/p/Acme-2.0',
        markers: ['package.json'],
        servable: [{ rel: 'out', mtime: 1000, size: 100 }],
        mtime: 500_000,
      },
      {
        name: 'Acme-1.0',
        path: '/p/Acme-1.0',
        markers: ['package.json'],
        servable: [{ rel: 'out', mtime: 500_000, size: 100 }],
        mtime: 500_000,
      },
    ];
    const list = buildVersions(facts, '/p/Acme-v2', 'acme', true);
    assert.deepEqual(
      list.map((v) => [v.name, v.kind]),
      [
        ['Acme-2.0', 'project'],
        ['Acme-1.0', 'static'],
      ],
    );
  });
});

describe('static version server', () => {
  it('serves an export built with a base path under that path', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wb-base-'));
    try {
      mkdirSync(path.join(root, '_next', 'static'), { recursive: true });
      writeFileSync(path.join(root, '_next', 'static', 'app.js'), 'ok()');
      writeFileSync(path.join(root, 'index.html'), '<script src="/acme2/_next/static/app.js"></script><a href="/about">x</a>');
      assert.equal(detectBasePath(root), '/acme2');
      const s = await serveStatic(root);
      try {
        assert.equal(s.basePath, '/acme2');
        const asset = await fetch(`http://127.0.0.1:${s.port}/acme2/_next/static/app.js`);
        assert.equal(await asset.text(), 'ok()');
        const page = await fetch(`http://127.0.0.1:${s.port}/acme2/`);
        assert.match(await page.text(), /app\.js/);
      } finally {
        s.close();
      }
      writeFileSync(path.join(root, 'index.html'), '<script src="/_next/static/app.js"></script>');
      assert.equal(detectBasePath(root), '');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not follow a symlink/junction out of the version folder', async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'wb-sym-'));
    try {
      const root = path.join(base, 'v1');
      const secret = path.join(base, 'secret');
      mkdirSync(root);
      mkdirSync(secret);
      writeFileSync(path.join(root, 'index.html'), 'hi');
      writeFileSync(path.join(secret, 'key.txt'), 'TOP_SECRET');
      symlinkSync(secret, path.join(root, 'leak'), 'junction');
      const s = await serveStatic(root);
      try {
        // Fresh sockets (no fetch keep-alive pool): the fixed port was just used by the test above.
        const get = (p: string): Promise<{ status: number; body: string }> =>
          new Promise((resolve, reject) => {
            http
              .get({ host: '127.0.0.1', port: s.port, path: p, agent: false }, (res) => {
                let body = '';
                res.on('data', (c: Buffer) => (body += c.toString()));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
              })
              .on('error', reject);
          });
        assert.equal((await get('/leak/key.txt')).status, 403);
        assert.deepEqual(await get('/'), { status: 200, body: 'hi' });
      } finally {
        s.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
