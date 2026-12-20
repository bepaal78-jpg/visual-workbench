import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Builds from before the rename are called 'T3 Visual Workbench.exe'.
const brandedExe = ['Visual Workbench.exe', 'T3 Visual Workbench.exe']
  .map((name) => path.join(rootDir, 'dist-app', name))
  .find((p) => existsSync(p)) ?? path.join(rootDir, 'dist-app', 'Visual Workbench.exe');
const desktopDir = path.join(rootDir, 'apps', 'desktop');
const electronExe = path.join(
  rootDir,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron',
);

const useBranded = process.platform === 'win32' && existsSync(brandedExe);
const exe = useBranded ? brandedExe : electronExe;
const args = useBranded ? process.argv.slice(2) : [desktopDir, ...process.argv.slice(2)];

// npm 11 skips install scripts, so a fresh `npm install` has no Electron binary yet: fetch it once.
const electronInstall = path.join(rootDir, 'node_modules', 'electron', 'install.js');
if (!useBranded && !existsSync(exe) && existsSync(electronInstall)) {
  console.log('Electron binary missing – downloading it once …');
  spawnSync(process.execPath, [electronInstall], { cwd: path.dirname(electronInstall), stdio: 'inherit' });
}

if (!existsSync(exe)) {
  console.error(`Workbench executable nicht gefunden: ${exe}`);
  process.exit(1);
}

const env = { ...process.env, NODE_ENV: 'production' };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(exe, args, {
  cwd: rootDir,
  env,
  detached: true,
  stdio: 'ignore',
  windowsHide: false,
});
child.unref();
