import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const rceditMod = require('rcedit');
const rcedit = typeof rceditMod === 'function' ? rceditMod : (rceditMod.rcedit ?? rceditMod.default);

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(rootDir, 'apps', 'desktop');
// WB_ELECTRON_DIST: an unpacked electron-vX-win32-x64.zip, for building the Windows app on Linux/macOS.
const electronDist = process.env.WB_ELECTRON_DIST || path.join(rootDir, 'node_modules', 'electron', 'dist');
// `--app-only <dir>`: only assemble the app code (what self-updates ship) into <dir>; dist-app stays untouched.
const appOnlyIdx = process.argv.indexOf('--app-only');
const appOnlyDir = appOnlyIdx >= 0 ? path.resolve(process.argv[appOnlyIdx + 1] ?? '') : null;
const outDir = path.join(rootDir, 'dist-app');
const appOutDir = appOnlyDir ?? path.join(outDir, 'resources', 'app');
const iconIco = path.join(desktopDir, 'build', 'icon.ico');
const exeTarget = path.join(outDir, 'Visual Workbench.exe');
// One version for app code, exe metadata and self-update (bumped by `npm run release`).
const version = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

if (!existsSync(iconIco)) {
  throw new Error(`Icon fehlt: ${iconIco}`);
}

if (appOnlyDir) {
  console.log(`Assembling app code ${version} into ${appOnlyDir} ...`);
  rmSync(appOnlyDir, { recursive: true, force: true });
} else {
  if (!existsSync(path.join(electronDist, 'electron.exe'))) {
    throw new Error('Electron runtime fehlt in node_modules/electron/dist');
  }
  console.log('Packing branded Visual Workbench.exe into dist-app/ ...');
  // Empty the folder instead of removing it: a shell whose cwd sits inside dist-app would make rmSync(outDir) fail with EPERM.
  if (existsSync(outDir)) {
    for (const entry of readdirSync(outDir)) rmSync(path.join(outDir, entry), { recursive: true, force: true });
  }
  cpSync(electronDist, outDir, { recursive: true });

  renameSync(path.join(outDir, 'electron.exe'), exeTarget);
  rmSync(path.join(outDir, 'resources', 'default_app.asar'), { force: true });
}

mkdirSync(appOutDir, { recursive: true });
cpSync(path.join(desktopDir, 'dist'), path.join(appOutDir, 'dist'), { recursive: true });
cpSync(path.join(desktopDir, 'dist-electron'), path.join(appOutDir, 'dist-electron'), { recursive: true, filter: (src) => !/\.test\.js(\.map)?$/.test(src) });
cpSync(path.join(desktopDir, 'build'), path.join(appOutDir, 'build'), { recursive: true });
// rcedit ships with the app: the running Workbench writes the current logo into the installed .exe
// (self-updates never replace the .exe, so Start menu / Explorer would keep the old icon).
{
  const rceditExe = path.join(path.resolve(path.dirname(require.resolve('rcedit')), '..'), 'bin', 'rcedit-x64.exe');
  if (existsSync(rceditExe)) {
    mkdirSync(path.join(appOutDir, 'build', 'tools'), { recursive: true });
    cpSync(rceditExe, path.join(appOutDir, 'build', 'tools', 'rcedit-x64.exe'));
  }
}
cpSync(path.join(desktopDir, 'boot.mjs'), path.join(appOutDir, 'boot.mjs'));
// Single-file MCP: the app installs it for T3 Code here, on new devices and on remote servers.
const mcpBundle = path.join(rootDir, 'packages', 'mcp-server', 'dist', 'workbench-mcp.mjs');
if (!existsSync(mcpBundle)) throw new Error(`MCP-Bundle fehlt: ${mcpBundle}`);
mkdirSync(path.join(appOutDir, 'mcp'), { recursive: true });
cpSync(mcpBundle, path.join(appOutDir, 'mcp', 'workbench-mcp.mjs'));
// License texts travel with the build (Apache-2.0 requires the scrcpy server's license next to it).
for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) cpSync(path.join(rootDir, f), path.join(appOutDir, f));
cpSync(path.join(rootDir, 'licenses'), path.join(appOutDir, 'licenses'), { recursive: true });

const pkgJson = {
  name: 'visual-workbench',
  version,
  private: true,
  type: 'module',
  // boot.mjs starts a downloaded update when it is newer than this built-in code.
  main: './boot.mjs',
};
writeFileSync(path.join(appOutDir, 'package.json'), JSON.stringify(pkgJson, null, 2));

for (const pkgName of ['core', 'adapters', 'mobile-bridge']) {
  const srcPkg = path.join(rootDir, 'packages', pkgName);
  const dstPkg = path.join(appOutDir, 'node_modules', '@visual-workbench', pkgName);
  mkdirSync(dstPkg, { recursive: true });
  cpSync(path.join(srcPkg, 'package.json'), path.join(dstPkg, 'package.json'));
  cpSync(path.join(srcPkg, 'dist'), path.join(dstPkg, 'dist'), { recursive: true });
}

// koffi (Win32 calls for docking native app windows into the desktop preview) + its prebuilt binary.
// Part of the app code, so updates from the server bring it along too.
{
  const nm = path.join(appOutDir, 'node_modules');
  const koffiSrc = path.join(rootDir, 'node_modules', 'koffi');
  const keep = ['package.json', 'index.js', 'index.cjs', 'index.d.ts', 'indirect.js', 'indirect.cjs', 'src', 'LICENSE.txt'];
  if (existsSync(koffiSrc)) {
    mkdirSync(path.join(nm, 'koffi'), { recursive: true });
    for (const entry of keep) {
      const from = path.join(koffiSrc, entry);
      if (existsSync(from)) cpSync(from, path.join(nm, 'koffi', entry), { recursive: true });
    }
    const bin = [process.env.WB_KOFFI_WIN_DIR, path.join(rootDir, 'node_modules', '@koromix', 'koffi-win32-x64')].find(
      (p) => p && existsSync(path.join(p, 'package.json')),
    );
    if (bin) cpSync(bin, path.join(nm, '@koromix', 'koffi-win32-x64'), { recursive: true });
    else console.warn('koffi-win32-x64 fehlt – native Fenster-Einbettung ist in diesem Build aus.');
  } else {
    console.warn('koffi fehlt – native Fenster-Einbettung ist in diesem Build aus.');
  }
}

// node-pty (terminal chat tools in the left chat panel) + its Windows prebuild.
// The prebuild is an optional dependency for another platform: when building on Linux, point
// WB_PTY_WIN_DIR at an unpacked @lydell/node-pty-win32-x64 package.
{
  const nm = path.join(appOutDir, 'node_modules', '@lydell');
  const ptySrc = path.join(rootDir, 'node_modules', '@lydell', 'node-pty');
  if (existsSync(ptySrc)) {
    cpSync(ptySrc, path.join(nm, 'node-pty'), { recursive: true });
    const bin = [process.env.WB_PTY_WIN_DIR, path.join(rootDir, 'node_modules', '@lydell', 'node-pty-win32-x64')].find(
      (p) => p && existsSync(path.join(p, 'package.json')),
    );
    if (bin) cpSync(bin, path.join(nm, 'node-pty-win32-x64'), { recursive: true, filter: (src) => !src.endsWith('.pdb') });
    else console.warn('node-pty-win32-x64 fehlt – Terminal-Chats sind in diesem Build aus.');
  } else {
    console.warn('@lydell/node-pty fehlt – Terminal-Chats sind in diesem Build aus.');
  }
}

if (appOnlyDir) {
  console.log('Done:', appOnlyDir);
  process.exit(0);
}

await rcedit(exeTarget, {
  icon: iconIco,
  'version-string': {
    ProductName: 'Visual Workbench',
    FileDescription: 'Visual Workbench',
    CompanyName: 'Visual Workbench',
    InternalName: 'Visual Workbench',
    OriginalFilename: 'Visual Workbench.exe',
  },
  'file-version': version,
  'product-version': version,
});

console.log('Done:', exeTarget);
