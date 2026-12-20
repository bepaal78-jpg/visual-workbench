// Boot loader of the packaged Visual Workbench.
// Starts the newest update from %APPDATA%/Visual Workbench/updates (see src/main/updater.ts)
// when it is newer than the built-in app code, else the built-in one. A version that fails to
// start twice in a row is marked bad and skipped.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let entry = path.join(here, 'dist-electron', 'main', 'index.js');

function cmp(a, b) {
  const p = (v) => {
    const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v));
    return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
  };
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

try {
  const appData = process.env.APPDATA;
  if (appData && process.platform === 'win32' && !process.env.WB_NO_UPDATES) {
    // Same folder choice as workbenchApp.ts: installs from before the rename keep the old one.
    const legacy = path.join(appData, 'T3 Visual Workbench');
    const dir = path.join(existsSync(legacy) ? legacy : path.join(appData, 'Visual Workbench'), 'updates');
    const builtin = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8')).version;
    const active = JSON.parse(readFileSync(path.join(dir, 'active.json'), 'utf8'));
    let bad = null;
    try { bad = JSON.parse(readFileSync(path.join(dir, 'bad.json'), 'utf8')).version; } catch { /* none */ }
    const root = path.join(dir, String(active.dir));
    const main = path.join(root, 'dist-electron', 'main', 'index.js');
    if (/^[\w.-]+$/.test(String(active.dir)) && active.version !== bad && cmp(active.version, builtin) > 0 && existsSync(main)) {
      const stateFile = path.join(dir, 'boot-state.json');
      let attempts = 0;
      try {
        const st = JSON.parse(readFileSync(stateFile, 'utf8'));
        if (st.version === active.version) attempts = Number(st.attempts) || 0;
      } catch { /* first start */ }
      if (attempts >= 2) {
        writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ version: active.version, at: new Date().toISOString() }));
      } else {
        // Plain-node starts (ELECTRON_RUN_AS_NODE) only relaunch themselves: don't count them.
        if (!process.env.ELECTRON_RUN_AS_NODE) writeFileSync(stateFile, JSON.stringify({ version: active.version, attempts: attempts + 1 }));
        globalThis.__wbBoot = { version: active.version, root, stateFile };
        entry = main;
      }
    }
  }
} catch {
  /* no update installed → built-in app */
}

await import(pathToFileURL(entry).href);
