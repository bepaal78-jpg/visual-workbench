/**
 * HTTPS alias origin for live and version previews whose projects need a registered sign-in origin
 * (Google "Authorized JavaScript origins", Firebase/Supabase/Auth0/Clerk allowed domains, OAuth redirects).
 *
 * The alias host is mapped to a local TLS proxy via Chromium's host resolver – no request interception,
 * so Google sign-in, 2FA and every other site go over the network untouched. The proxy's certificate is
 * generated on first use, stored in the user data folder and trusted only for the alias host, by content.
 *
 * Configure in Settings (Vorschau → HTTPS-Adresse für Logins) or `<userData>/preview-origin.json`
 * `{ "origin": "https://preview.example.com" }`. Env overrides: WB_PREVIEW_ORIGIN, WB_PREVIEW_CERT_PATH,
 * WB_PREVIEW_KEY_PATH, WB_PREVIEW_PROXY_PORT. Not configured → plain `http://localhost:<port>/`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import type { App, Session } from 'electron';
import { createSelfSignedCert } from './selfSignedCert.js';

const PROXY_PORT = Number(process.env['WB_PREVIEW_PROXY_PORT'] || 8689);
const CONFIG_FILE = 'preview-origin.json';

let ALIAS_HOST = '';
let CERT = '';
let KEY = '';
let ENABLED = false;

export function hostOfOrigin(origin: string): string {
  return origin.trim().replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').toLowerCase();
}

function readOptional(filePath: string | undefined): string {
  if (!filePath) return '';
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

/** Configured alias origin ("" = off). */
export function readPreviewOriginSetting(userDataDir: string): string {
  try {
    const v = JSON.parse(readFileSync(path.join(userDataDir, CONFIG_FILE), 'utf8')) as { origin?: unknown };
    return typeof v.origin === 'string' ? v.origin.trim() : '';
  } catch {
    return '';
  }
}

/** Saves the alias origin; takes effect after a restart (host mapping is fixed at startup). */
export function writePreviewOriginSetting(userDataDir: string, origin: string): string {
  const host = hostOfOrigin(origin);
  if (host && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) throw new Error('Ungültige Adresse – Beispiel: https://preview.example.com');
  const value = host ? `https://${host}` : '';
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(path.join(userDataDir, CONFIG_FILE), JSON.stringify({ origin: value }, null, 2));
  return value;
}

export function previewOriginStatus(): { origin: string; active: boolean; problem: string | null } {
  return { origin: ALIAS_HOST ? `https://${ALIAS_HOST}` : '', active: ENABLED && PROXY_UP, problem: PROXY_PROBLEM };
}

/** The local HTTPS proxy behind the alias answers. Until then (or if it cannot listen) previews use plain localhost. */
let PROXY_UP = false;
let PROXY_PROBLEM: string | null = null;
const problemListeners = new Set<(msg: string) => void>();

/** Called once if the alias proxy could not start; previews then fall back to http://localhost. */
export function onPreviewOriginProblem(cb: (msg: string) => void): void {
  if (PROXY_PROBLEM) cb(PROXY_PROBLEM);
  else problemListeners.add(cb);
}

function loadConfig(userDataDir: string): void {
  ALIAS_HOST = hostOfOrigin(process.env['WB_PREVIEW_ORIGIN'] || readPreviewOriginSetting(userDataDir));
  if (!ALIAS_HOST) return;
  CERT = readOptional(process.env['WB_PREVIEW_CERT_PATH']);
  KEY = readOptional(process.env['WB_PREVIEW_KEY_PATH']);
  if (!CERT || !KEY) {
    const dir = path.join(userDataDir, 'preview-origin');
    const certFile = path.join(dir, `${ALIAS_HOST}.cert.pem`);
    const keyFile = path.join(dir, `${ALIAS_HOST}.key.pem`);
    if (existsSync(certFile) && existsSync(keyFile)) {
      CERT = readOptional(certFile);
      KEY = readOptional(keyFile);
    }
    if (!CERT || !KEY) {
      const pair = createSelfSignedCert(ALIAS_HOST);
      mkdirSync(dir, { recursive: true });
      writeFileSync(certFile, pair.cert);
      writeFileSync(keyFile, pair.key, { mode: 0o600 });
      CERT = pair.cert;
      KEY = pair.key;
    }
  }
  ENABLED = Boolean(ALIAS_HOST && CERT && KEY);
}

const pemBody = (pem: string) => pem.replace(/-----[^-]+-----|\s/g, '');

let target: number | null = null;
const installed = new WeakSet<Session>();

/** Must run before app ready. */
export function mapAliasHost(app: App): void {
  try {
    loadConfig(app.getPath('userData'));
  } catch {
    ENABLED = false;
  }
  if (!ENABLED) return;
  app.commandLine.appendSwitch('host-resolver-rules', `MAP ${ALIAS_HOST} 127.0.0.1:${PROXY_PORT}`);
  const server = https.createServer({ cert: CERT, key: KEY }, (req, res) => {
    if (!target) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('No active preview version.');
      return;
    }
    const port = target;
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: upstreamHeaders(req.headers, port) }, (r) => {
      const headers = { ...r.headers };
      if (typeof headers.location === 'string') headers.location = headers.location.replace(/^https?:\/\/(localhost|127\.0\.0\.1):\d+/i, `https://${ALIAS_HOST}`);
      res.writeHead(r.statusCode ?? 502, headers);
      r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    if (!target) return socket.destroy();
    const port = target;
    const up = net.connect(port, '127.0.0.1', () => {
      const h = upstreamHeaders(req.headers, port);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(h)) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) lines.push(`${k}: ${x}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const end = () => { up.destroy(); socket.destroy(); };
    up.on('error', end);
    socket.on('error', end);
  });
  server.on('listening', () => {
    PROXY_UP = true;
    PROXY_PROBLEM = null;
  });
  // Port taken or blocked (e.g. a Windows excluded port range): without the proxy every redirect to the
  // alias would fail with an empty grey preview, so switch the alias off and load plain localhost.
  server.on('error', (err: NodeJS.ErrnoException) => {
    PROXY_UP = false;
    if (PROXY_PROBLEM) return;
    PROXY_PROBLEM = `Vorschau-Adresse ${ALIAS_HOST} aus: lokaler Port ${PROXY_PORT} nicht nutzbar (${err.code ?? err.message})`;
    for (const cb of problemListeners) cb(PROXY_PROBLEM);
    problemListeners.clear();
  });
  server.listen(PROXY_PORT, '127.0.0.1');
}

function upstreamHeaders(h: http.IncomingHttpHeaders, port: number): http.OutgoingHttpHeaders {
  const self = `http://localhost:${port}`;
  const out: http.OutgoingHttpHeaders = { ...h, host: `localhost:${port}` };
  if (ALIAS_HOST && typeof h.origin === 'string' && h.origin.includes(ALIAS_HOST)) out.origin = self;
  if (ALIAS_HOST && typeof h.referer === 'string') out.referer = h.referer.replace(`https://${ALIAS_HOST}`, self);
  return out;
}

let livePort: number | null = null;
export function setLiveAliasPort(port: number | null): void {
  livePort = ENABLED ? port : null;
}

/** True when the project signs users in with an OAuth / hosted-auth provider that checks the page origin. */
export async function usesGoogleSignIn(projectPath: string): Promise<boolean> {
  if (!ENABLED) return false;
  const SKIP = new Set(['node_modules', '.git', '.next', 'out', 'dist', 'build', 'target', 'src-tauri', '.dart_tool', 'android', 'ios']);
  const re = /apps\.googleusercontent\.com|accounts\.google\.com|@react-oauth\/google|firebase\/auth|signInWithPopup|@supabase\/(supabase-js|auth)|signInWithOAuth|@auth0\/|@clerk\/|next-auth|@auth\/core|oidc-client|msal-browser|appleid\.auth|GoogleAuthProvider/;
  let budget = 4000;
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (budget-- <= 0) return false;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 6 && !SKIP.has(e.name) && !e.name.startsWith('.')) if (await walk(p, depth + 1)) return true;
      } else if (/\.(tsx?|jsx?|mjs|vue|svelte|html)$|^\.env/.test(e.name) || e.name === 'package.json') {
        const st = await fs.stat(p).catch(() => null);
        if (!st || st.size > 400_000) continue;
        if (re.test(await fs.readFile(p, 'utf8').catch(() => ''))) return true;
      }
    }
    return false;
  };
  return walk(projectPath, 0);
}

export function redirectLiveToAlias(ses: Session): void {
  if (!ENABLED) return;
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*'] }, (details, cb) => {
    if (!livePort || !PROXY_UP || details.resourceType !== 'mainFrame') return cb({});
    try {
      const u = new URL(details.url);
      if ((u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') || Number(u.port || 80) !== livePort) return cb({});
      target = livePort;
      cb({ redirectURL: `https://${ALIAS_HOST}${u.pathname}${u.search}${u.hash}` });
    } catch {
      cb({});
    }
  });
}

export function aliasTargetPort(): number | null {
  return target;
}

export function isAliasHost(hostname: string): boolean {
  return ENABLED && PROXY_UP && hostname.toLowerCase() === ALIAS_HOST.toLowerCase();
}

export function aliasUrl(port: number, basePath: string): string {
  target = port;
  const cleanBase = basePath.replace(/\/+$/, '');
  if (!ENABLED || !PROXY_UP) return `http://localhost:${port}${cleanBase}/`;
  return `https://${ALIAS_HOST}${cleanBase}/`;
}

export function trustAliasCert(ses: Session): void {
  if (!ENABLED || installed.has(ses)) return;
  installed.add(ses);
  ses.setCertificateVerifyProc((req, cb) => {
    if (req.hostname === ALIAS_HOST && pemBody(req.certificate.data) === pemBody(CERT)) cb(0);
    else cb(-3);
  });
}
