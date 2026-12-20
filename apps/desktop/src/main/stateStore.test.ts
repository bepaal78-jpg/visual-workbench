import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PROJECT_FILE_NAME, StateStore, USER_CONFIG_FILE_NAME } from './stateStore.js';

describe('StateStore with damaged files', () => {
  it('ignores malformed recent projects and annotation counters', () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'wb-state-'));
    try {
      const ud = path.join(base, 'ud');
      const proj = path.join(base, 'acme');
      mkdirSync(ud);
      mkdirSync(proj);
      writeFileSync(path.join(ud, USER_CONFIG_FILE_NAME), JSON.stringify({ recentProjects: 'not-an-array', config: [] }));
      writeFileSync(path.join(proj, PROJECT_FILE_NAME), JSON.stringify({ counters: { D: 'abc', M: -5, AI: null }, deletedAnnotations: [] }));
      const store = new StateStore(ud);
      store.loadUserConfig();
      assert.doesNotThrow(() => store.openProject(proj, { framework: 'web-generic' }));
      assert.equal(store.getRecentProjects().length, 1);
      const a = store.addAnnotation({ surface: 'desktop', rect: { x: 0, y: 0, width: 0.1, height: 0.1 }, comment: 'x' });
      assert.equal(a.id, 'D1');
      store.flush();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
