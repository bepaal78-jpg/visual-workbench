import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UIAnnotation } from '@visual-workbench/core';
import { extractSyncConfig, mergeSyncedProject, projectSyncKey, type SyncedProjectDoc } from './profileSync.js';

function ann(id: string, updatedAt: string, comment = ''): UIAnnotation {
  return {
    id,
    author: 'user',
    surface: 'mobile',
    deviceLabel: 'iPhone 16 Pro',
    routeOrActivity: '/messenger/',
    rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
    comment,
    status: 'open',
    selectedForPrompt: true,
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt,
  };
}

describe('profileSync helpers', () => {
  it('computes identical sync keys regardless of trailing slashes', () => {
    assert.equal(projectSyncKey('/home/dev/projects/Acme-2.0'), projectSyncKey('/home/dev/projects/Acme-2.0/'));
    assert.notEqual(projectSyncKey('/home/dev/projects/Acme-2.0'), projectSyncKey('/home/dev/projects/Acme-v2'));
  });

  it('extracts only portable config keys', () => {
    const out = extractSyncConfig({
      projectPath: 'C:\\local\\path',
      activeMobileProfileId: 'iphone-16-pro',
      activeDesktopPresetId: '1440x900',
      desktopPreviewMode: 'web',
    });
    assert.equal('projectPath' in out, false);
    assert.equal(out.activeMobileProfileId, 'iphone-16-pro');
    assert.equal(out.activeDesktopPresetId, '1440x900');
    assert.equal(out.desktopPreviewMode, 'web');
  });

  it('merges annotations, deletions, counters and newer config across PC and Laptop', () => {
    const tOld = '2026-12-18T10:00:00.000Z';
    const tNew = '2026-12-18T12:00:00.000Z';
    const local: SyncedProjectDoc = {
      version: 1,
      remotePath: '/home/dev/projects/Acme-2.0',
      environmentId: 'env-1',
      updatedAt: 1000,
      updatedBy: 'pc-1',
      configUpdatedAt: 100,
      config: { activeMobileProfileId: 'pixel-9' },
      annotations: [ann('M1', tOld, 'old on pc'), ann('M3', tNew, 'added on pc')],
      deleted: { M2: Date.parse(tNew) },
      counters: { D: 0, M: 3, AI: 0 },
    };
    const remote: SyncedProjectDoc = {
      version: 1,
      remotePath: '/home/dev/projects/Acme-2.0',
      environmentId: 'env-1',
      updatedAt: 2000,
      updatedBy: 'laptop-1',
      configUpdatedAt: 500,
      config: { activeMobileProfileId: 'iphone-16-pro', desktopPreviewMode: 'web' },
      annotations: [ann('M1', tNew, 'edited on laptop'), ann('M2', tOld, 'deleted on pc'), ann('D1', tNew, 'desktop on laptop')],
      deleted: {},
      counters: { D: 1, M: 2, AI: 0 },
    };
    const { merged, changedLocal, changedRemote } = mergeSyncedProject(local, remote);
    assert.equal(changedLocal, true);
    assert.equal(changedRemote, true);
    assert.equal(merged.config.activeMobileProfileId, 'iphone-16-pro');
    assert.equal(merged.config.desktopPreviewMode, 'web');
    assert.deepEqual(
      merged.annotations.map((a) => [a.id, a.comment]),
      [
        ['D1', 'desktop on laptop'],
        ['M1', 'edited on laptop'],
        ['M3', 'added on pc'],
      ],
    );
    assert.deepEqual(merged.counters, { D: 1, M: 3, AI: 0 });
  });
});
