/**
 * `wb-serve` – the Workbench's built-in live server for projects without their own dev server
 * (plain HTML, single-file builds, design prototypes). Runs as a child process on Electron's Node
 * (ELECTRON_RUN_AS_NODE=1), always on the user's machine:
 *
 *   wb-serve [--root <dir>] [--port 5190] [--watch <path>]... [--build "<cmd with {out}>"]
 *
 *  - serves `--root` (default: the build output when `--build` is given, else the cwd);
 *  - `--build` runs once at start and after every change; `{out}` is replaced with a temp folder
 *    outside the project (so the Workbench's own file watcher does not see build output);
 *  - watches `--watch` paths (default: cwd) and reloads every open page via SSE – instantly,
 *    keeping the scroll position.
 *
 * Log lines are chosen to match the Workbench's web-generic patterns: `Local: http://…` (ready),
 * `rebuilding …` (reload start), `Reloading page (N ms)` (reload done), `ERROR in build` (failed).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface Options {
  root: string | null;
  port: number;
  host: string;
  watch: string[];
  build: string | null;
}

export function parseArgs(argv: string[]): Options {
  const o: Options = { root: null, port: 5190, host: '127.0.0.1', watch: [], build: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} braucht einen Wert`);
      return v;
    };
    if (a === '--root') o.root = next();
    else if (a === '--port') o.port = Number(next());
    else if (a === '--host') o.host = next();
    else if (a === '--watch') o.watch.push(next());
    else if (a === '--build') o.build = next();
    else throw new Error(`Unbekannte Option: ${a}`);
  }
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error('Ungültiger Port');
  return o;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const RELOAD_SNIPPET = `<script>(function(){try{var k='wb-scroll:'+location.pathname;var y=sessionStorage.getItem(k);if(y){sessionStorage.removeItem(k);addEventListener('load',function(){scrollTo(0,+y)})}var es=new EventSource('/__wb/events');es.onmessage=function(e){if(e.data==='reload'){sessionStorage.setItem(k,String(scrollY));location.reload()}}}catch(_){}})();</script>`;

/** True when `file` is `root` itself or lies below it (no `..` escapes, no sibling-prefix tricks). */
export function isInside(root: string, file: string): boolean {
  const r = path.resolve(root);
  const f = path.resolve(file);
  return f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

export function injectReload(html: string): string {
  if (html.includes('/__wb/events')) return html;
  // The LAST </body>: inline scripts may contain '</body>' inside strings (e.g. iframe srcdoc templates).
  const i = html.toLowerCase().lastIndexOf('</body>');
  return i >= 0 ? html.slice(0, i) + RELOAD_SNIPPET + html.slice(i) : html + RELOAD_SNIPPET;
}

const IGNORED = /(^|[\\/])(\.git|node_modules|\.dart_tool|build|dist|target|\.next|__pycache__|\.workbench-cache)([\\/]|$)/;

function main(): void {
  let opts: Options;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR in wb-serve: ${(err as Error).message}`);
    process.exit(2);
  }
  const cwd = process.cwd();
  // One stable build folder per project (reused on every start, nothing piles up in %TEMP%).
  const out = opts.build ? path.join(os.tmpdir(), `wb-serve-${createHash('sha1').update(cwd.toLowerCase()).digest('hex').slice(0, 10)}`) : null;
  if (out) mkdirSync(out, { recursive: true });
  const root = path.resolve(cwd, opts.root ?? out ?? '.');
  const watchPaths = (opts.watch.length ? opts.watch : ['.']).map((p) => path.resolve(cwd, p));
  const clients = new Set<http.ServerResponse>();

  const runBuild = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (!opts.build) return resolve(true);
      const cmd = opts.build.split('{out}').join(out!);
      const child = spawn(cmd, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let errText = '';
      child.stdout.on('data', () => undefined);
      child.stderr.on('data', (d: Buffer) => (errText = (errText + d.toString()).slice(-4000)));
      child.once('error', (err) => {
        console.log(`ERROR in build: ${err.message}`);
        resolve(false);
      });
      child.once('exit', (code) => {
        if (code === 0) return resolve(true);
        const last = errText.trim().split(/\r?\n/).slice(-3).join(' | ');
        console.log(`ERROR in build (Code ${code}): ${last || 'ohne Ausgabe'}`);
        resolve(false);
      });
    });

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.pathname === '/__wb/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    let file: string;
    try {
      file = path.join(root, decodeURIComponent(url.pathname));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!isInside(root, file)) {
      res.writeHead(403).end();
      return;
    }
    try {
      if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, 'index.html');
    } catch {
      /* fall through to 404 */
    }
    if (!existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`Nicht gefunden: ${url.pathname}`);
      return;
    }
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      /* stream error below answers */
    }
    // Only small pages get the reload script; big HTML files stream unchanged instead of filling RAM.
    if (type.startsWith('text/html') && size <= 8 * 1024 * 1024) {
      const chunks: Buffer[] = [];
      createReadStream(file)
        .on('data', (c) => chunks.push(c as Buffer))
        .on('end', () => res.writeHead(200, headers).end(injectReload(Buffer.concat(chunks).toString('utf8'))))
        .on('error', () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      return;
    }
    res.writeHead(200, headers);
    createReadStream(file).on('error', () => res.end()).pipe(res);
  });

  let building = false;
  let again = false;
  let changedAt = 0;
  const rebuild = async (): Promise<void> => {
    if (building) {
      again = true;
      return;
    }
    building = true;
    do {
      again = false;
      console.log('rebuilding …');
      const ok = await runBuild();
      if (ok) {
        for (const c of clients) c.write('data: reload\n\n');
        console.log(`Reloading page (${Date.now() - changedAt} ms)`);
      }
    } while (again);
    building = false;
  };

  let timer: NodeJS.Timeout | null = null;
  const watchers: FSWatcher[] = [];
  for (const p of watchPaths) {
    if (!existsSync(p)) {
      console.log(`wb-serve: Watch-Pfad fehlt: ${p}`);
      continue;
    }
    try {
      watchers.push(
        watch(p, { recursive: true }, (_ev, name) => {
          // The Workbench's own state file changes on every marker/config edit: not a page change.
          if (name && (IGNORED.test(String(name)) || /(^|[\\/])\.t3workbench\.json$/.test(String(name)))) return;
          if (!timer) changedAt = Date.now();
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = null;
            void rebuild();
          }, 60);
        }),
      );
    } catch (err) {
      console.log(`wb-serve: Watcher für ${p} fehlgeschlagen: ${(err as Error).message}`);
    }
  }

  // Keep SSE connections alive through proxies/idle timeouts.
  setInterval(() => {
    for (const c of clients) c.write(': ping\n\n');
  }, 20_000).unref();

  void runBuild().then((ok) => {
    server.once('error', (err) => {
      console.log(`ERROR in wb-serve: ${(err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `Port ${opts.port} ist belegt` : err.message}`);
      process.exit(1);
    });
    server.listen(opts.port, opts.host, () => {
      console.log(`wb-serve bereit – Ordner ${root}`);
      console.log(`  Local:   http://localhost:${opts.port}/`);
    });
  });
}

const isEntry = (() => {
  try {
    return path.resolve(process.argv[1] ?? '').toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
})();
if (isEntry) main();
