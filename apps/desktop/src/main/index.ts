/**
 * Electron main process of the Visual Workbench.
 *
 * `electron` is loaded via `createRequire` (not an ESM import): when the app is started
 * with ELECTRON_RUN_AS_NODE=1 (common in VS Code / agent terminals) Electron behaves like
 * plain Node, `electron` resolves to the npm shim (binary path string) and the ESM
 * loader of Electron 35 even crashes on `import electron from 'electron'`
 * (cjsPreparseModuleExports). In that case we relaunch ourselves without the variable.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const electron = createRequire(import.meta.url)('electron') as typeof import('electron');
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function relaunchWithoutRunAsNode(): void {
  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE'];
  const args = path.basename(process.execPath).toLowerCase() === 'electron.exe' ? [appRoot, ...process.argv.slice(2)] : process.argv.slice(2);
  const child = spawn(process.execPath, args, { env, stdio: 'inherit', windowsHide: false });
  child.once('exit', (code) => process.exit(code ?? 0));
  child.once('error', (err) => {
    console.error('[workbench] relaunch failed', err);
    process.exit(1);
  });
}

if (typeof (electron as unknown) === 'string' || !electron?.app) {
  relaunchWithoutRunAsNode();
} else {
  void import('./workbenchApp.js')
    .then(({ runWorkbench }) => runWorkbench(electron))
    .catch((err) => {
      console.error('[workbench] fatal startup error', err);
      electron.app?.exit(1);
    });
}
