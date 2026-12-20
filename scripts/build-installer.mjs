// Builds the Windows setup (dist-installer/Visual-Workbench-Setup-<version>.exe) from dist-app/.
// Needs NSIS (makensis), on Windows or Linux. Run scripts/build-win-app.mjs first.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;
const src = path.join(rootDir, 'dist-app');
if (!existsSync(path.join(src, 'Visual Workbench.exe'))) throw new Error('dist-app fehlt – zuerst scripts/build-win-app.mjs ausführen.');
const outDir = path.join(rootDir, 'dist-installer');
mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `Visual-Workbench-Setup-${version}.exe`);
execFileSync(
  'makensis',
  ['-V2', `-DVERSION=${version}`, `-DSRC=${src}`, `-DOUT=${out}`, `-DICON=${path.join(rootDir, 'apps', 'desktop', 'build', 'icon.ico')}`, path.join(rootDir, 'scripts', 'installer.nsi')],
  { stdio: 'inherit' },
);
console.log('Done:', out);
