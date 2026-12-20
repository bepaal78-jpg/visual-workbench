import { execFile } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/*
 * Mirrors the remote environments of the T3 Code desktop app (Settings → Connections) into the
 * embedded T3 web UI, so the Workbench shows exactly the same chats as T3 Code.
 *
 * T3 desktop keeps its connection catalog in `~/.t3/userdata/connection-catalog.json`, encrypted
 * with Electron safeStorage (Windows: DPAPI-protected AES key in `%APPDATA%/t3code-v2/Local State`).
 * The web UI keeps the same catalog document in IndexedDB (`t3code:connection-runtime` → `catalog`
 * → `document`). A browser cannot open SSH connections itself, so SSH environments are handed to
 * the web UI as plain bearer connections through the SSH tunnel T3 desktop already holds open
 * (`ssh -L <port>:127.0.0.1:<remote> user@host`). Everything stays on this machine.
 */

type Json = Record<string, unknown>;

export interface DesktopCatalog {
  targets: Json[];
  profiles: Json[];
  credentials: Json[];
}

export interface SshTunnel {
  localPort: number;
  user: string | null;
  host: string;
}

export interface WebEnvironmentEntries {
  /** connectionIds the desktop catalog knows; web entries with these ids are managed by the Workbench. */
  managedIds: string[];
  targets: Json[];
  profiles: Json[];
  credentials: Json[];
  /** SSH environments without a running tunnel (T3 desktop not connected to them right now). */
  waiting: string[];
}

function t3Home(): string {
  return process.env['T3CODE_HOME']?.trim() || path.join(os.homedir(), '.t3');
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });
}

let cachedKey: Buffer | null = null;
let cachedCatalog: { mtimeMs: number; catalog: DesktopCatalog } | null = null;

async function desktopSafeStorageKey(): Promise<Buffer | null> {
  if (cachedKey) return cachedKey;
  if (process.platform !== 'win32') return null;
  const appData = process.env['APPDATA'];
  if (!appData) return null;
  const localState = path.join(appData, 't3code-v2', 'Local State');
  if (!existsSync(localState)) return null;
  const encoded = (JSON.parse(readFileSync(localState, 'utf8')) as { os_crypt?: { encrypted_key?: string } }).os_crypt
    ?.encrypted_key;
  if (!encoded) return null;
  const dpapiBlob = Buffer.from(encoded, 'base64').subarray(5); // strip "DPAPI"
  const script =
    "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:WB_BLOB); " +
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";
  const out = await new Promise<string>((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000, env: { ...process.env, WB_BLOB: dpapiBlob.toString('base64') } },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
  });
  const key = Buffer.from(out.trim(), 'base64');
  if (key.length !== 32) return null;
  cachedKey = key;
  return key;
}

/** Reads and decrypts T3 desktop's connection catalog (null when there is none or it can't be read). */
export async function readDesktopCatalog(): Promise<DesktopCatalog | null> {
  const file = path.join(t3Home(), 'userdata', 'connection-catalog.json');
  if (!existsSync(file)) return null;
  const mtimeMs = statSync(file).mtimeMs;
  if (cachedCatalog && cachedCatalog.mtimeMs === mtimeMs) return cachedCatalog.catalog;
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { encryptedCatalog?: string };
  if (typeof doc.encryptedCatalog !== 'string') return null;
  const blob = Buffer.from(doc.encryptedCatalog, 'base64');
  if (blob.subarray(0, 3).toString('latin1') !== 'v10' || blob.length < 3 + 12 + 16) return null;
  const key = await desktopSafeStorageKey();
  if (!key) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  const plain = Buffer.concat([decipher.update(blob.subarray(15, blob.length - 16)), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(plain) as Partial<DesktopCatalog>;
  const catalog: DesktopCatalog = {
    targets: Array.isArray(parsed.targets) ? parsed.targets : [],
    profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
    credentials: Array.isArray(parsed.credentials) ? parsed.credentials : [],
  };
  cachedCatalog = { mtimeMs, catalog };
  return catalog;
}

/** Parses `ssh ... -L [bind:]<port>:127.0.0.1:<remote> ... [user@]host` command lines. */
export function parseSshTunnels(commandLines: string[]): SshTunnel[] {
  const tunnels: SshTunnel[] = [];
  for (const line of commandLines) {
    const fwd = /(?:^|\s)-L\s*"?(?:(?:127\.0\.0\.1|localhost|\[::1\]):)?(\d+):(?:127\.0\.0\.1|localhost|\[::1\]):\d+/i.exec(line);
    if (!fwd) continue;
    const tokens = line.trim().split(/\s+/);
    let dest = '';
    for (let i = tokens.length - 1; i >= 1; i--) {
      const tok = tokens[i]!.replace(/^"|"$/g, '');
      if (!tok || tok.startsWith('-')) continue;
      const prev = tokens[i - 1]!.replace(/^"|"$/g, '');
      if (/^-[LipFoJWmRSwEcbe]$/.test(prev)) continue;
      dest = tok;
      break;
    }
    if (!dest) continue;
    const at = dest.lastIndexOf('@');
    tunnels.push({
      localPort: Number(fwd[1]),
      user: at > 0 ? dest.slice(0, at) : null,
      host: at > 0 ? dest.slice(at + 1) : dest,
    });
  }
  return tunnels;
}

let sshTunnelCache: { at: number; value: SshTunnel[] } | null = null;
let sshTunnelInFlight: Promise<SshTunnel[]> | null = null;
const SSH_TUNNEL_CACHE_MS = 20_000;

export async function findSshTunnels(opts?: { force?: boolean }): Promise<SshTunnel[]> {
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  if (!opts?.force && sshTunnelCache && now - sshTunnelCache.at < SSH_TUNNEL_CACHE_MS) {
    return sshTunnelCache.value;
  }
  if (sshTunnelInFlight) return sshTunnelInFlight;
  sshTunnelInFlight = run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='ssh.exe'\" | ForEach-Object { $_.CommandLine }",
  ])
    .catch(() => '')
    .then((out) => {
      const value = parseSshTunnels(out.split(/\r?\n/).filter(Boolean));
      sshTunnelCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      sshTunnelInFlight = null;
    });
  return sshTunnelInFlight;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Turns the desktop catalog into web catalog entries (SSH → bearer via the local tunnel). */
export function buildWebEntries(catalog: DesktopCatalog, tunnels: SshTunnel[]): WebEnvironmentEntries {
  const entries: WebEnvironmentEntries = { managedIds: [], targets: [], profiles: [], credentials: [], waiting: [] };
  for (const target of catalog.targets) {
    const connectionId = str(target['connectionId']);
    if (!connectionId) continue;
    const profile = catalog.profiles.find((p) => p['connectionId'] === connectionId);
    const credential = catalog.credentials.find((c) => c['connectionId'] === connectionId);
    if (!profile || !credential) continue;
    entries.managedIds.push(connectionId);
    if (target['_tag'] === 'SshConnectionTarget' && profile['_tag'] === 'SshConnectionProfile') {
      const ssh = (profile['target'] ?? {}) as Json;
      const hosts = [str(ssh['hostname']), str(ssh['alias'])].filter((h): h is string => Boolean(h)).map((h) => h.toLowerCase());
      const user = str(ssh['username']);
      const tunnel = tunnels.find((t) => hosts.includes(t.host.toLowerCase()) && (!user || !t.user || t.user === user));
      if (!tunnel) {
        entries.waiting.push(str(profile['label']) ?? connectionId);
        continue;
      }
      const base = `127.0.0.1:${tunnel.localPort}`;
      entries.targets.push({ ...target, _tag: 'BearerConnectionTarget' });
      entries.profiles.push({
        _tag: 'BearerConnectionProfile',
        connectionId,
        environmentId: profile['environmentId'],
        label: profile['label'],
        httpBaseUrl: `http://${base}`,
        wsBaseUrl: `ws://${base}`,
      });
      entries.credentials.push(credential);
    } else {
      entries.targets.push(target);
      entries.profiles.push(profile);
      entries.credentials.push(credential);
    }
  }
  return entries;
}

const byConnection = (list: unknown, ids: Set<string>): Json[] =>
  (Array.isArray(list) ? (list as Json[]) : []).filter((e) => ids.has(String(e?.['connectionId'] ?? '')));
const sortById = (list: Json[]): Json[] =>
  [...list].sort((a, b) => String(a['connectionId']).localeCompare(String(b['connectionId'])));

/**
 * Merges the entries into the web catalog document. Entries for SSH environments without a tunnel
 * are left as they are. Returns the new raw document, or null when nothing changes.
 */
export function mergeWebCatalog(storedRaw: string | null, entries: WebEnvironmentEntries, previouslyManaged: string[]): string | null {
  let doc: Json;
  try {
    doc = storedRaw ? (JSON.parse(storedRaw) as Json) : {};
  } catch {
    doc = {};
  }
  if (!doc || typeof doc !== 'object') doc = {};
  const replace = new Set(entries.targets.map((t) => String(t['connectionId'])));
  // Connections the desktop no longer has, but the Workbench had injected earlier → remove them.
  for (const id of previouslyManaged) if (!entries.managedIds.includes(id)) replace.add(id);

  const before = JSON.stringify(['targets', 'profiles', 'credentials'].map((k) => sortById(byConnection(doc[k], replace))));
  const after = JSON.stringify([entries.targets, entries.profiles, entries.credentials].map(sortById));
  if (before === after && doc['schemaVersion'] !== undefined) return null;

  const keep = (k: string): Json[] =>
    (Array.isArray(doc[k]) ? (doc[k] as Json[]) : []).filter((e) => !replace.has(String(e?.['connectionId'] ?? '')));
  const next: Json = {
    schemaVersion: 1,
    remoteDpopTokens: [],
    disabledEnvironmentIds: [],
    pinnedEnvironmentIds: [],
    ...doc,
    targets: [...keep('targets'), ...entries.targets],
    profiles: [...keep('profiles'), ...entries.profiles],
    credentials: [...keep('credentials'), ...entries.credentials],
  };
  return JSON.stringify(next);
}

/** JS (run inside the T3 web UI) that reads the catalog document from IndexedDB. */
export const READ_WEB_CATALOG_JS = `new Promise((resolve) => {
  const req = indexedDB.open('t3code:connection-runtime');
  req.onerror = () => resolve({ ok: false, error: String(req.error) });
  req.onsuccess = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains('catalog')) { db.close(); return resolve({ ok: false, error: 'no catalog store' }); }
    const get = db.transaction('catalog', 'readonly').objectStore('catalog').get('document');
    get.onsuccess = () => { db.close(); resolve({ ok: true, raw: typeof get.result === 'string' ? get.result : null }); };
    get.onerror = () => { db.close(); resolve({ ok: false, error: String(get.error) }); };
  };
})`;

export function writeWebCatalogJs(raw: string): string {
  return `new Promise((resolve) => {
  const req = indexedDB.open('t3code:connection-runtime');
  req.onerror = () => resolve(false);
  req.onsuccess = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains('catalog')) { db.close(); return resolve(false); }
    const tx = db.transaction('catalog', 'readwrite');
    tx.objectStore('catalog').put(${JSON.stringify(raw)}, 'document');
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => { db.close(); resolve(false); };
  };
})`;
}

/** SSH connection of a remote T3 environment (from T3 desktop's catalog). */
export interface SshEnvironment {
  environmentId: string;
  label: string;
  host: string;
  user: string;
  port: number;
  /** Set when `host` is a fallback address (Tailscale): known_hosts entry of the original host. */
  hostKeyAlias?: string;
  /** Private key file (servers added in the Workbench); otherwise ssh's defaults / agent are used. */
  identityFile?: string;
}

export function sshEnvironmentsFrom(catalog: DesktopCatalog): SshEnvironment[] {
  const out: SshEnvironment[] = [];
  for (const p of catalog.profiles) {
    if (p['_tag'] !== 'SshConnectionProfile') continue;
    const target = (p['target'] ?? {}) as Json;
    const host = String(target['hostname'] ?? target['alias'] ?? '').trim();
    const envId = String(p['environmentId'] ?? '').trim();
    if (!host || !envId) continue;
    const port = Number(target['port'] ?? 22);
    out.push({
      environmentId: envId,
      label: String(p['label'] ?? host),
      host,
      user: String(target['username'] ?? '').trim() || 'root',
      port: Number.isInteger(port) && port > 0 ? port : 22,
    });
  }
  return out;
}

/*
 * T3 desktop often reaches a server through T3 Connect / Tailscale instead of an SSH profile – then the
 * catalog has no SSH data. `remote-ssh.json` (Workbench user data) maps such environments to SSH:
 *   [{ "environmentId": "…", "label": "Dev VPS", "host": "1.2.3.4", "user": "root", "port": 22 }]
 */
let extraEnvironmentsFile: string | null = null;

export function setExtraSshEnvironmentsFile(file: string): void {
  extraEnvironmentsFile = file;
}

export function extraSshEnvironmentsFile(): string | null {
  return extraEnvironmentsFile;
}

/** SSH profiles of T3 desktop only (read-only for the Workbench). */
export async function listT3SshEnvironments(): Promise<SshEnvironment[]> {
  const catalog = await readDesktopCatalog().catch(() => null);
  return catalog ? sshEnvironmentsFrom(catalog) : [];
}

export function readExtraSshEnvironments(): SshEnvironment[] {
  if (!extraEnvironmentsFile || !existsSync(extraEnvironmentsFile)) return [];
  try {
    const raw = JSON.parse(readFileSync(extraEnvironmentsFile, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: SshEnvironment[] = [];
    for (const e of raw as Json[]) {
      const environmentId = str(e?.['environmentId'])?.trim();
      const host = str(e?.['host'])?.trim();
      if (!environmentId || !host) continue;
      const port = Number(e['port'] ?? 22);
      out.push({
        environmentId,
        label: str(e['label']) ?? host,
        host,
        user: str(e['user'])?.trim() || 'root',
        port: Number.isInteger(port) && port > 0 ? port : 22,
        ...(str(e['identityFile'])?.trim() ? { identityFile: str(e['identityFile'])!.trim() } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** SSH profiles of T3 desktop plus the environments mapped in `remote-ssh.json`. */
export async function listSshEnvironments(): Promise<SshEnvironment[]> {
  const catalog = await readDesktopCatalog().catch(() => null);
  const out = catalog ? sshEnvironmentsFrom(catalog) : [];
  for (const e of readExtraSshEnvironments()) {
    if (!out.some((o) => o.environmentId === e.environmentId)) out.push(e);
  }
  return Promise.all(out.map(withReachableHost));
}

// ------------------------------------------------------------------ reachability fallback
/*
 * Some networks block SSH to a server's public address. Once a server was reached, its Tailscale
 * address is remembered (`ssh-fallback-hosts.json`); when the public address times out, that one
 * is used instead (with HostKeyAlias, so the known host key still applies).
 */
const probeCache = new Map<string, { ok: boolean; at: number }>();
const learning = new Set<string>();

function tcpReachable(host: string, port: number, timeoutMs = 3000): Promise<boolean> {
  const key = `${host}:${port}`;
  const hit = probeCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return Promise.resolve(hit.ok);
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      probeCache.set(key, { ok, at: Date.now() });
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function fallbackFile(): string | null {
  return extraEnvironmentsFile ? path.join(path.dirname(extraEnvironmentsFile), 'ssh-fallback-hosts.json') : null;
}
function readFallbacks(): Record<string, string> {
  const f = fallbackFile();
  try {
    return f && existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function learnFallback(env: SshEnvironment): void {
  const f = fallbackFile();
  if (!f || learning.has(env.host)) return;
  learning.add(env.host);
  const ssh = process.platform === 'win32' ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : 'ssh';
  execFile(
    existsSync(ssh) ? ssh : 'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...(env.identityFile ? ['-o', 'IdentitiesOnly=yes', '-i', env.identityFile] : []), '-p', String(env.port), `${env.user}@${env.host}`, 'tailscale ip -4 2>/dev/null | head -1'],
    { windowsHide: true, timeout: 20_000 },
    (err, stdout) => {
      const ip = String(stdout ?? '').trim();
      if (err || !/^\d+\.\d+\.\d+\.\d+$/.test(ip) || ip === env.host) return;
      const all = readFallbacks();
      if (all[env.host] === ip) return;
      all[env.host] = ip;
      try {
        writeFileSync(f, JSON.stringify(all, null, 2));
      } catch {
        /* best effort */
      }
    },
  );
}

async function withReachableHost(env: SshEnvironment): Promise<SshEnvironment> {
  if (await tcpReachable(env.host, env.port)) {
    learnFallback(env);
    return env;
  }
  const alt = readFallbacks()[env.host];
  if (alt && (await tcpReachable(alt, env.port))) return { ...env, host: alt, hostKeyAlias: env.host };
  return env;
}

export async function findSshEnvironment(environmentId: string): Promise<SshEnvironment | null> {
  return (await listSshEnvironments()).find((e) => e.environmentId === environmentId) ?? null;
}
