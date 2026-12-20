/*
 * SSH servers the Workbench opens projects on – independent of T3 Code.
 * Stored in `remote-ssh.json` (Workbench user data), the same file `listSshEnvironments` reads, so
 * a server added here works everywhere (mirror, chat tools over ssh, dev server tunnel).
 *   [{ "environmentId": "wb-…", "label": "Dev server", "host": "203.0.113.5", "user": "dev", "port": 22,
 *      "identityFile": "C:\\Users\\me\\.ssh\\id_ed25519", "folders": ["/home/dev/app"] }]
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerDirListing, ServerTestResult, WorkbenchServer, WorkbenchServerInput } from '@visual-workbench/core';
import { shQuote, sshBaseArgs, sshExecutable } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';

type Json = Record<string, unknown>;

const MAX_FOLDERS = 12;
const HOST_RE = /^[A-Za-z0-9._:[\]%-]+$/;
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._@-]*$/;

function readRaw(file: string): Json[] {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(raw) ? (raw.filter((e) => e && typeof e === 'object') as Json[]) : [];
  } catch {
    return [];
  }
}

function writeRaw(file: string, rows: Json[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows, null, 2), 'utf8');
  renameSync(tmp, file);
}

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function toServer(e: Json): WorkbenchServer | null {
  const id = s(e['environmentId']);
  const host = s(e['host']);
  if (!id || !host) return null;
  const port = Number(e['port'] ?? 22);
  const folders = Array.isArray(e['folders']) ? (e['folders'] as unknown[]).map(s).filter((f) => f.startsWith('/')) : [];
  return {
    id,
    label: s(e['label']) || host,
    host,
    user: s(e['user']) || 'root',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22,
    ...(s(e['identityFile']) ? { identityFile: s(e['identityFile']) } : {}),
    folders: folders.slice(0, MAX_FOLDERS),
    source: 'workbench',
  };
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Checks and normalizes user input; throws a German message on bad input. */
export function normalizeServerInput(input: WorkbenchServerInput, opts: { checkKeyFile?: boolean } = {}): Omit<WorkbenchServer, 'id' | 'source' | 'folders'> {
  let host = s(input?.host);
  let user = s(input?.user);
  // "user@host" or "user@host:port" typed into the host field.
  const at = host.lastIndexOf('@');
  if (at > 0) {
    if (!user) user = host.slice(0, at);
    host = host.slice(at + 1);
  }
  const PORT_ERR = 'Der Port muss zwischen 1 und 65535 liegen.';
  const rawPort = input?.port as unknown;
  let port = 0;
  if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(PORT_ERR);
  }
  // "host:port", "[v6]:port" or "[v6]" typed into the address field.
  const hp = /^\[([^\]]+)\](?::(\d+))?$/.exec(host) ?? /^([^:[\]]+):(\d+)$/.exec(host);
  if (hp) {
    host = hp[1]!;
    if (hp[2] !== undefined) {
      const typed = Number(hp[2]);
      if (!Number.isInteger(typed) || typed < 1 || typed > 65535) throw new Error(PORT_ERR);
      // A port typed into the address wins over the default 22 of the port field.
      if (!port || port === 22) port = typed;
    }
  }
  if (!port) port = 22;
  if (!host) throw new Error('Bitte die Adresse des Servers eintragen (IP oder Hostname).');
  // A colon is only valid inside an IPv6 address (at least two colons, hex digits).
  const badColon = host.includes(':') && !/^[0-9A-Fa-f:.]+(%[A-Za-z0-9._-]+)?$/.test(host);
  if (host.startsWith('-') || !HOST_RE.test(host) || /[[\]]/.test(host) || badColon || (host.includes(':') && host.split(':').length < 3))
    throw new Error('Die Server-Adresse enthält ungültige Zeichen.');
  if (!user) user = 'root';
  if (user.startsWith('-') || !USER_RE.test(user)) throw new Error('Der Benutzername enthält ungültige Zeichen.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Der Port muss zwischen 1 und 65535 liegen.');
  const keyRaw = s(input?.identityFile);
  const identityFile = keyRaw ? path.resolve(expandHome(keyRaw)) : '';
  if (identityFile && opts.checkKeyFile !== false) {
    let ok = false;
    try {
      ok = statSync(identityFile).isFile();
    } catch {
      /* missing */
    }
    if (!ok) throw new Error(existsSync(identityFile) ? `Das ist ein Ordner, keine Schlüsseldatei: ${identityFile}` : `Schlüsseldatei nicht gefunden: ${identityFile}`);
  }
  const label = s(input?.label).slice(0, 60) || host;
  return { label, host, user, port, ...(identityFile ? { identityFile } : {}) };
}

export class ServerRegistry {
  constructor(
    private readonly file: string,
    private readonly listT3: () => Promise<SshEnvironment[]>,
  ) {}

  /** Servers added in the Workbench (from the file). */
  own(): WorkbenchServer[] {
    if (!existsSync(this.file)) return [];
    return readRaw(this.file)
      .map(toServer)
      .filter((x): x is WorkbenchServer => x !== null);
  }

  /** Own servers first, then T3 Code's SSH connections that are not mapped already. */
  async list(): Promise<WorkbenchServer[]> {
    const own = this.own();
    const t3 = await this.listT3().catch(() => [] as SshEnvironment[]);
    const out = [...own];
    for (const e of t3) {
      if (out.some((o) => o.id === e.environmentId)) continue;
      out.push({ id: e.environmentId, label: e.label, host: e.host, user: e.user, port: e.port, folders: [], source: 't3' });
    }
    return out;
  }

  save(input: WorkbenchServerInput): WorkbenchServer {
    const clean = normalizeServerInput(input);
    const rows = existsSync(this.file) ? readRaw(this.file) : [];
    const id = s(input?.id);
    const idx = id ? rows.findIndex((r) => s(r['environmentId']) === id) : -1;
    const dup = rows.find(
      (r, i) => i !== idx && s(r['host']).toLowerCase() === clean.host.toLowerCase() && (s(r['user']) || 'root') === clean.user && Number(r['port'] ?? 22) === clean.port,
    );
    if (dup) throw new Error(`Diesen Server gibt es schon („${s(dup['label']) || clean.host}“).`);
    const prev = idx >= 0 ? rows[idx]! : {};
    const row: Json = {
      ...prev,
      environmentId: idx >= 0 ? id : id || `wb-${randomBytes(5).toString('hex')}`,
      label: clean.label,
      host: clean.host,
      user: clean.user,
      port: clean.port,
    };
    if (clean.identityFile) row['identityFile'] = clean.identityFile;
    else delete row['identityFile'];
    if (idx >= 0) rows[idx] = row;
    else rows.push(row);
    writeRaw(this.file, rows);
    return toServer(row)!;
  }

  remove(id: string): void {
    if (!existsSync(this.file)) return;
    const rows = readRaw(this.file);
    const next = rows.filter((r) => s(r['environmentId']) !== id);
    if (next.length !== rows.length) writeRaw(this.file, next);
  }

  /** Remembers a folder opened on an own server (most recent first). No-op for T3 servers. */
  rememberFolder(id: string, remotePath: string): boolean {
    if (!existsSync(this.file)) return false;
    const rows = readRaw(this.file);
    const row = rows.find((r) => s(r['environmentId']) === id);
    if (!row) return false;
    const clean = remotePath.replace(/\/+$/, '') || '/';
    const before = Array.isArray(row['folders']) ? (row['folders'] as unknown[]).map(s).filter(Boolean) : [];
    const next = [clean, ...before.filter((f) => f !== clean)].slice(0, MAX_FOLDERS);
    if (JSON.stringify(next) === JSON.stringify(before)) return false;
    row['folders'] = next;
    writeRaw(this.file, rows);
    return true;
  }
}

/** Runs one shell command on the server; resolves with stdout/stderr/exit code (never rejects on ssh errors). */
export function runServerCommand(
  env: Pick<SshEnvironment, 'host' | 'user' | 'port' | 'hostKeyAlias' | 'identityFile'>,
  command: string,
  timeoutMs = 20_000,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(sshExecutable(), [...sshBaseArgs(env), command], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      err = (e as Error).message;
      resolve({ code: null, out, err });
      return;
    }
    const timer = setTimeout(() => {
      err += '\nZeitüberschreitung';
      child.kill();
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.once('error', (e: NodeJS.ErrnoException) => {
      err += e.code === 'ENOENT' ? '\nssh-not-found' : `\n${e.message}`;
      finish(null);
    });
    child.once('close', (code) => finish(code));
  });
}

/** Turns ssh's stderr into one German sentence the user can act on. */
export function explainSshError(err: string, env: Pick<SshEnvironment, 'host' | 'user' | 'port'>): string {
  const e = err.toLowerCase();
  if (e.includes('ssh-not-found')) return 'Auf diesem Computer ist kein SSH-Programm installiert (OpenSSH-Client).';
  if (e.includes('permission denied')) return `Anmeldung als „${env.user}“ abgelehnt. Der SSH-Schlüssel dieses Computers ist auf dem Server nicht hinterlegt (oder es ist der falsche Schlüssel).`;
  if (e.includes('host key verification failed') || e.includes('remote host identification has changed')) return `Der Server-Schlüssel von ${env.host} hat sich geändert. Aus Sicherheitsgründen wird nicht verbunden – bitte den alten Eintrag in known_hosts entfernen.`;
  if (e.includes('could not resolve') || e.includes('name or service not known') || e.includes('no such host')) return `Die Adresse „${env.host}“ ist unbekannt. Bitte Schreibweise prüfen.`;
  if (e.includes('connection refused')) return `${env.host} lehnt Verbindungen auf Port ${env.port} ab. Läuft dort ein SSH-Server?`;
  if (e.includes('timed out') || e.includes('zeitüberschreitung') || e.includes('no route to host') || e.includes('network is unreachable')) return `${env.host} antwortet nicht (Port ${env.port}). Server aus, Firewall oder falsche Adresse?`;
  if (e.includes('identity file') || e.includes('no such file')) return 'Die Schlüsseldatei konnte nicht gelesen werden.';
  if (e.includes('bad permissions') || e.includes('unprotected private key')) return 'Die Schlüsseldatei ist für andere Benutzer lesbar – SSH verweigert sie.';
  const last = err.trim().split(/\r?\n/).filter(Boolean).pop();
  return last ? `Verbindung fehlgeschlagen: ${last}` : 'Verbindung fehlgeschlagen.';
}

export async function testServer(env: Pick<SshEnvironment, 'host' | 'user' | 'port' | 'hostKeyAlias' | 'identityFile'>): Promise<ServerTestResult> {
  const res = await runServerCommand(env, 'echo WB-OK; echo "$HOME"; command -v python3 >/dev/null 2>&1 && echo WB-PY', 25_000);
  const lines = res.out.split(/\r?\n/).map((l) => l.trim());
  const at = lines.indexOf('WB-OK');
  if (at < 0) return { ok: false, detail: explainSshError(res.err, env) };
  const home = lines[at + 1] && lines[at + 1]!.startsWith('/') ? lines[at + 1] : undefined;
  const python = lines.includes('WB-PY');
  if (!python) {
    return {
      ok: false,
      home,
      python,
      detail: 'Verbindung klappt, aber auf dem Server fehlt python3 – das wird gebraucht, um Projekte auf diesen Computer zu spiegeln.',
    };
  }
  return { ok: true, home, python, detail: `Verbunden als ${env.user} – alles bereit.` };
}

/** Folders inside `dir` on the server ('' or '~' = home). Path comes back absolute. */
export async function listServerDirs(env: Pick<SshEnvironment, 'host' | 'user' | 'port' | 'hostKeyAlias' | 'identityFile'>, dir: string): Promise<ServerDirListing> {
  const raw = (dir ?? '').trim();
  let cd: string;
  if (!raw || raw === '~') cd = 'cd';
  else if (raw.startsWith('~/')) cd = `cd "$HOME"/${shQuote(raw.slice(2))}`;
  else if (raw.startsWith('/')) cd = `cd ${shQuote(raw)}`;
  else return { ok: false, path: raw, dirs: [], detail: 'Bitte einen absoluten Pfad angeben (beginnt mit / oder ~).' };
  const script = `${cd} 2>/dev/null || { echo WB-NODIR; exit 0; }; echo WB-DIR; pwd; for d in */; do [ -d "$d" ] && printf '%s\\n' "\${d%/}"; done 2>/dev/null | head -500`;
  const res = await runServerCommand(env, script, 25_000);
  const lines = res.out.split(/\r?\n/);
  if (lines.some((l) => l.trim() === 'WB-NODIR')) return { ok: false, path: raw, dirs: [], detail: `Ordner nicht gefunden: ${raw}` };
  const at = lines.findIndex((l) => l.trim() === 'WB-DIR');
  if (at < 0) return { ok: false, path: raw, dirs: [], detail: explainSshError(res.err, env) };
  const abs = (lines[at + 1] ?? '').trim();
  const dirs = lines
    .slice(at + 2)
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l && l !== '*')
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  return { ok: true, path: abs || raw, dirs };
}
