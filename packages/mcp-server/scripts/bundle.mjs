// Bundles the MCP CLI into one dependency-free file (dist/workbench-mcp.mjs).
// The Workbench ships it and installs it on remote T3 servers and other devices,
// where neither npm nor the repo exists.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await build({
  entryPoints: [path.join(pkgDir, 'dist', 'cli.js')],
  outfile: path.join(pkgDir, 'dist', 'workbench-mcp.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  minify: true,
  legalComments: 'none',
  banner: { js: "import { createRequire as __wbCreateRequire } from 'node:module'; const require = __wbCreateRequire(import.meta.url);" },
  logLevel: 'warning',
});
console.log('bundled dist/workbench-mcp.mjs');
