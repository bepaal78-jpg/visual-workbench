import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncWindowsShortcutIcons, type ShortcutLinkInfo, type ShortcutShellApi } from './winShortcuts.js';

test('syncWindowsShortcutIcons copies icon.ico, updates matching shortcuts once, and skips when unchanged', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-shortcuts-'));
  try {
    const appRoot = path.join(tmp, 'app');
    const userDataDir = path.join(tmp, 'userData');
    const startMenu = path.join(tmp, 'StartMenu');
    mkdirSync(path.join(appRoot, 'build'), { recursive: true });
    mkdirSync(startMenu, { recursive: true });

    writeFileSync(path.join(appRoot, 'build', 'icon.ico'), Buffer.from('NEW-ICO-V1'));
    const wbLnk = path.join(startMenu, 'Visual Workbench.lnk');
    const otherLnk = path.join(startMenu, 'Other Workbench.lnk');
    writeFileSync(wbLnk, 'lnk');
    writeFileSync(otherLnk, 'lnk');

    const links = new Map<string, ShortcutLinkInfo>([
      [wbLnk, { target: 'C:\\Apps\\Visual Workbench\\dist-app\\Visual Workbench.exe', icon: 'old.ico' }],
      [otherLnk, { target: 'C:\\Apps\\MySQL Workbench\\mysql.exe', icon: 'mysql.ico' }],
    ]);
    const writes: Array<{ p: string; icon?: string; iconIndex?: number; appUserModelId?: string }> = [];
    let cacheRefreshed = 0;

    const fakeShell: ShortcutShellApi = {
      readShortcutLink: (p) => links.get(p) ?? {},
      writeShortcutLink: (p, _op, opts) => {
        writes.push({ p, ...opts });
        links.set(p, { ...links.get(p), icon: opts.icon, iconIndex: opts.iconIndex });
        return true;
      },
    };

    const res1 = syncWindowsShortcutIcons({
      appRoot,
      userDataDir,
      searchDirs: [startMenu],
      shell: fakeShell,
      appUserModelId: 'com.t3workbench.desktop',
      refreshShellCache: () => { cacheRefreshed++; },
    });

    assert.equal(res1.skipped, false);
    assert.deepEqual(res1.updated, [wbLnk]);
    assert.equal(cacheRefreshed, 1);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.icon, path.join(userDataDir, 'app-icon.ico'));
    assert.equal(writes[0]?.iconIndex, 0);
    assert.equal(writes[0]?.appUserModelId, 'com.t3workbench.desktop');
    assert.equal(readFileSync(path.join(userDataDir, 'app-icon.ico'), 'utf8'), 'NEW-ICO-V1');

    // Second run with same icon hash must skip cleanly
    const res2 = syncWindowsShortcutIcons({
      appRoot,
      userDataDir,
      searchDirs: [startMenu],
      shell: fakeShell,
      appUserModelId: 'com.t3workbench.desktop',
      refreshShellCache: () => { cacheRefreshed++; },
    });
    assert.equal(res2.skipped, true);
    assert.equal(writes.length, 1);
    assert.equal(cacheRefreshed, 1);

    // Updating icon.ico triggers a new sync
    writeFileSync(path.join(appRoot, 'build', 'icon.ico'), Buffer.from('NEW-ICO-V2'));
    const res3 = syncWindowsShortcutIcons({
      appRoot,
      userDataDir,
      searchDirs: [startMenu],
      shell: fakeShell,
      appUserModelId: 'com.t3workbench.desktop',
      refreshShellCache: () => { cacheRefreshed++; },
    });
    assert.equal(res3.skipped, false);
    assert.deepEqual(res3.updated, [wbLnk]);
    assert.equal(cacheRefreshed, 2);
    assert.equal(readFileSync(path.join(userDataDir, 'app-icon.ico'), 'utf8'), 'NEW-ICO-V2');
    // A shortcut created later (e.g. the Start menu entry) still gets the logo, without an icon change.
    const lateLnk = path.join(startMenu, 'Late Visual Workbench.lnk');
    writeFileSync(lateLnk, 'lnk');
    links.set(lateLnk, { target: 'C:\\Tools\\T3-Visual-Workbench\\Visual Workbench.exe', icon: '', iconIndex: 0 });
    const res4 = syncWindowsShortcutIcons({ appRoot, userDataDir, searchDirs: [startMenu], shell: fakeShell, refreshShellCache: () => { cacheRefreshed++; } });
    assert.deepEqual(res4.updated, [lateLnk]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
