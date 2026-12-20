import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRemotePython, sshBaseArgs, sshExecutable } from './remoteMirror.js';
import type { SshEnvironment } from './t3Environments.js';

/*
 * Keeps the Workbench MCP connected everywhere T3 Code runs agents, without the user doing anything:
 *
 *  - this device: `~/.t3/userdata/settings.json` gets a `workbench-mcp` entry (only when it is missing
 *    or points at a file that no longer exists). It runs the bundled MCP with the Workbench's own
 *    runtime (`ELECTRON_RUN_AS_NODE`), so a new laptop needs no Node.js.
 *  - every SSH environment of T3 desktop: the bundle is uploaded once to `~/.t3-workbench/`, the
 *    server's T3 settings get the same entry (backup first, other keys untouched), and an SSH reverse
 *    tunnel makes `127.0.0.1:45910` on the server reach this Workbench. The tunnel is idle traffic
 *    only; all screenshots/rendering happen on this device. When another device already holds the
 *    port on that server, this one waits and takes over once it is free.
 */

export const MCP_SERVER_NAME = 'workbench-mcp';
const BUNDLE_NAME = 'workbench-mcp.mjs';

type Json = Record<string, unknown>;

export interface StdioEntry {
  enabled: boolean;
  transport: { type: 'stdio'; command: string; args: string[]; env: Array<{ name: string; value: string; sensitive?: boolean }> };
}

/** Is an existing entry still usable (its script file exists)? Entries of other shapes are the user's: keep them. */
export function entryIsUsable(entry: unknown, fileExists: (p: string) => boolean): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const transport = (entry as Json)['transport'] as Json | undefined;
  if (!transport || transport['type'] !== 'stdio') return true;
  const args = Array.isArray(transport['args']) ? (transport['args'] as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const script = [...args].reverse().find((a) => /\.(m?js|cjs)$/i.test(a));
  if (!script) return true;
  return fileExists(script);
}

/**
 * Merges the workbench-mcp entry into a T3 settings document. Returns the new JSON text, or null when
 * nothing has to change (entry present and usable). A user's `enabled: false` is kept.
 */
export function mergeMcpEntry(raw: string | null, entry: StdioEntry, fileExists: (p: string) => boolean): string | null {
  let doc: Json = {};
  if (raw && raw.trim()) {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json ist kein Objekt');
    doc = parsed as Json;
  }
  const servers = doc['mcpServers'] && typeof doc['mcpServers'] === 'object' ? { ...(doc['mcpServers'] as Json) } : {};
  const current = servers[MCP_SERVER_NAME];
  if (current && entryIsUsable(current, fileExists)) return null;
  const enabled = current && typeof current === 'object' && (current as Json)['enabled'] === false ? false : entry.enabled;
  servers[MCP_SERVER_NAME] = { ...entry, enabled };
  return `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`;
}

function t3Home(): string {
  return process.env['T3CODE_HOME']?.trim() || path.join(os.homedir(), '.t3');
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const REMOTE_INSTALL_PY = String.raw`
import base64, hashlib, json, os, secrets, shutil, sys
DATA = '__WB_DATA__'
want = sys.argv[1]
name = sys.argv[2]
home = os.environ.get('T3CODE_HOME') or os.path.expanduser('~/.t3')
settings = os.path.join(home, 'userdata', 'settings.json')
dest_dir = os.path.expanduser('~/.t3-workbench')
dest = os.path.join(dest_dir, 'workbench-mcp.mjs')
out = {}
def sha(p):
    try:
        with open(p, 'rb') as f:
            return hashlib.sha256(f.read()).hexdigest()
    except OSError:
        return None
if sha(dest) != want:
    if DATA == '__WB_' + 'DATA__':
        print(json.dumps({'need': 'upload'}))
        sys.exit(0)
    os.makedirs(dest_dir, exist_ok=True)
    with open(dest + '.tmp', 'wb') as f:
        f.write(base64.b64decode(DATA))
    os.replace(dest + '.tmp', dest)
    out['uploaded'] = True
# Access token for the Workbench RPC behind the tunnel: only this server user can read it.
tok_path = os.path.join(dest_dir, 'rpc-token')
try:
    with open(tok_path) as f: tok = f.read().strip()
except OSError:
    tok = ''
if len(tok) < 32:
    os.makedirs(dest_dir, exist_ok=True)
    tok = secrets.token_hex(32)
    fd = os.open(tok_path + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, tok.encode()); os.close(fd)
    os.replace(tok_path + '.tmp', tok_path)
try: os.chmod(tok_path, 0o600)
except OSError: pass
out['token'] = tok
node = shutil.which('node') or next((p for p in ('/usr/bin/node', '/usr/local/bin/node') if os.path.exists(p)), None)
out['node'] = node
def done(state):
    out['settings'] = state
    print(json.dumps(out))
    sys.exit(0)
if not node:
    done('no-node')
if not os.path.isdir(os.path.dirname(settings)):
    done('no-t3')
doc = {}
if os.path.exists(settings):
    try:
        with open(settings) as f:
            doc = json.load(f)
    except Exception:
        done('unreadable')
if not isinstance(doc, dict):
    done('unreadable')
servers = doc.get('mcpServers') if isinstance(doc.get('mcpServers'), dict) else {}
cur = servers.get(name)
if isinstance(cur, dict):
    t = cur.get('transport') or {}
    if t.get('type') != 'stdio':
        done('kept')
    scripts = [a for a in (t.get('args') or []) if isinstance(a, str) and a.endswith(('.js', '.mjs', '.cjs'))]
    if not scripts or (os.path.exists(scripts[-1]) and shutil.which(str(t.get('command') or ''))):
        done('kept')
enabled = not (isinstance(cur, dict) and cur.get('enabled') is False)
servers[name] = {'enabled': enabled, 'transport': {'type': 'stdio', 'command': node, 'args': [dest], 'env': []}}
doc['mcpServers'] = servers
if os.path.exists(settings) and not os.path.exists(settings + '.wb-backup'):
    shutil.copy2(settings, settings + '.wb-backup')
with open(settings + '.wb-tmp', 'w') as f:
    json.dump(doc, f, indent=2)
    f.write('\n')
os.replace(settings + '.wb-tmp', settings)
done('written')
`;

/**
 * Runs on the server when our reverse forward is refused because the port is taken.
 * A live Workbench answers /health; a tunnel whose client vanished (laptop slept,
 * network changed) does not, yet its sshd-session keeps the port for many minutes.
 * Such a dead listener belonging to the same user is ended so the new tunnel can bind.
 */
const STALE_TUNNEL_PY = `
import os, re, signal, subprocess, sys, time, urllib.request
port = int(sys.argv[1])
try:
    urllib.request.urlopen('http://127.0.0.1:%d/health' % port, timeout=4).read()
    print('alive'); sys.exit(0)
except Exception:
    pass
try:
    out = subprocess.run(['ss', '-Htlnp', 'sport = :%d' % port], capture_output=True, text=True, timeout=5).stdout
except Exception:
    print('no-ss'); sys.exit(0)
freed = 0
for pid in set(int(m) for m in re.findall(r'pid=(\\d+)', out)):
    try:
        st = os.stat('/proc/%d' % pid)
        name = open('/proc/%d/comm' % pid).read().strip()
    except Exception:
        continue
    if st.st_uid != os.getuid() or not name.startswith('sshd'):
        continue
    try:
        os.kill(pid, signal.SIGTERM); freed += 1
    except Exception:
        pass
time.sleep(1)
print('freed' if freed else 'foreign')
`;

export interface TunnelStatus {
  environmentId: string;
  label: string;
  installed: string;
  tunnel: 'connecting' | 'up' | 'busy' | 'down';
  detail?: string;
}

class ReverseTunnel {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private backoff = 5_000;
  private stopped = false;
  private lastStaleCheck = 0;
  status: TunnelStatus['tunnel'] = 'connecting';
  detail = '';

  constructor(
    readonly env: SshEnvironment,
    private readonly port: number,
    private readonly remotePort: number,
    private readonly log: (...a: unknown[]) => void,
    private readonly onChange: () => void,
  ) {}

  start(): void {
    if (this.stopped || this.child) return;
    const forward = `127.0.0.1:${this.remotePort}:127.0.0.1:${this.port}`;
    const child = spawn(sshExecutable(), ['-N', '-o', 'ExitOnForwardFailure=yes', '-R', forward, ...sshBaseArgs(this.env)], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.child = child;
    this.set('connecting', '');
    let err = '';
    // ssh prints nothing on success; a forward that survives a few seconds is up.
    const upTimer = setTimeout(() => {
      if (this.child === child) {
        this.backoff = 5_000;
        this.set('up', '');
      }
    }, 4_000);
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => (err += d));
    const finish = (): void => {
      clearTimeout(upTimer);
      if (this.child !== child) return;
      this.child = null;
      if (this.stopped) return;
      const busy = /remote port forwarding failed|address already in use/i.test(err);
      if (busy && Date.now() - this.lastStaleCheck > 30_000) {
        this.lastStaleCheck = Date.now();
        void runRemotePython(this.env, STALE_TUNNEL_PY, [String(this.remotePort)], 20_000)
          .then((r) => {
            if (r.trim() !== 'freed' || this.stopped || this.child) return;
            this.log(`mcp tunnel ${this.env.label}: toten alten Tunnel auf Port ${this.remotePort} beendet`);
            if (this.timer) clearTimeout(this.timer);
            this.timer = null;
            this.start();
          })
          .catch(() => {});
      }
      const delay = busy ? 60_000 : this.backoff;
      if (!busy) this.backoff = Math.min(this.backoff * 2, 120_000);
      this.set(busy ? 'busy' : 'down', busy ? 'Port auf dem Server ist von einem anderen Gerät belegt' : err.trim().split(/\r?\n/).pop() ?? '');
      this.timer = setTimeout(() => {
        this.timer = null;
        this.start();
      }, delay);
    };
    child.once('exit', finish);
    child.once('error', finish);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) c.kill();
  }

  private set(status: TunnelStatus['tunnel'], detail: string): void {
    if (this.status === status && this.detail === detail) return;
    this.status = status;
    this.detail = detail;
    if (status !== 'connecting') this.log(`mcp tunnel ${this.env.label}: ${status}${detail ? ` (${detail})` : ''}`);
    this.onChange();
  }
}

export interface McpConnectOptions {
  /** Local RPC port of this Workbench. */
  rpcPort: number;
  /** Port the MCP on the server dials (its default, 45910). */
  remotePort: number;
  userDataDir: string;
  /** Candidate locations of the bundled MCP (packaged app, then repo build). */
  bundleCandidates: string[];
  /** Runtime that executes the bundle (the Workbench exe in node mode). */
  execPath: string;
  listEnvironments: () => Promise<SshEnvironment[]>;
  log: (...a: unknown[]) => void;
  /** The server's RPC token (read/created during install): the Workbench must accept it. */
  onRemoteToken?: (environmentId: string, token: string) => void;
}

export class McpConnector {
  private tunnels = new Map<string, ReverseTunnel>();
  private installed = new Map<string, string>();
  private rescanTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private bundle: { path: string; data: Buffer; hash: string } | null = null;

  constructor(private readonly opts: McpConnectOptions) {}

  start(): void {
    const src = this.opts.bundleCandidates.find((p) => existsSync(p));
    if (!src) {
      this.opts.log('mcp bundle not found – MCP auto-setup skipped');
      return;
    }
    const data = readFileSync(src);
    // A stable copy in userData: survives repackaging/moving the app while T3 sessions use it.
    const dir = path.join(this.opts.userDataDir, 'mcp');
    const stable = path.join(dir, BUNDLE_NAME);
    try {
      mkdirSync(dir, { recursive: true });
      if (!existsSync(stable) || sha256(readFileSync(stable)) !== sha256(data)) copyFileSync(src, stable);
      this.bundle = { path: stable, data, hash: sha256(data) };
    } catch (err) {
      this.opts.log('mcp bundle copy failed:', (err as Error).message);
      this.bundle = { path: src, data, hash: sha256(data) };
    }
    this.registerLocal();
    void this.syncEnvironments();
    this.rescanTimer = setInterval(() => void this.syncEnvironments(), 5 * 60_000);
  }

  status(): TunnelStatus[] {
    return [...this.tunnels.values()].map((t) => ({
      environmentId: t.env.environmentId,
      label: t.env.label,
      installed: this.installed.get(t.env.environmentId) ?? 'pending',
      tunnel: t.status,
      detail: t.detail || undefined,
    }));
  }

  /** The local RPC server moved: re-open every reverse tunnel to the new port. */
  setRpcPort(port: number): void {
    if (port === this.opts.rpcPort) return;
    this.opts.rpcPort = port;
    for (const t of this.tunnels.values()) t.stop();
    this.tunnels.clear();
    if (this.bundle && !this.disposed) void this.syncEnvironments();
  }

  dispose(): void {
    this.disposed = true;
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    for (const t of this.tunnels.values()) t.stop();
    this.tunnels.clear();
  }

  /** Adds workbench-mcp to this device's T3 settings when it is missing or broken. */
  private registerLocal(): void {
    if (!this.bundle) return;
    const file = path.join(t3Home(), 'userdata', 'settings.json');
    if (!existsSync(path.dirname(file))) return; // T3 Code not installed here
    try {
      const raw = existsSync(file) ? readFileSync(file, 'utf8') : null;
      const entry: StdioEntry = {
        enabled: true,
        transport: {
          type: 'stdio',
          command: this.opts.execPath,
          args: [this.bundle.path],
          env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1', sensitive: false }],
        },
      };
      const next = mergeMcpEntry(raw, entry, existsSync);
      if (next === null) return;
      if (raw !== null && !existsSync(`${file}.wb-backup`)) writeFileSync(`${file}.wb-backup`, raw);
      writeFileSync(`${file}.wb-tmp`, next);
      renameSync(`${file}.wb-tmp`, file);
      this.opts.log('workbench-mcp registered in local T3 settings');
    } catch (err) {
      this.opts.log('local mcp registration failed:', (err as Error).message);
    }
  }

  private async syncEnvironments(): Promise<void> {
    if (this.disposed || !this.bundle) return;
    let envs: SshEnvironment[];
    try {
      envs = await this.opts.listEnvironments();
    } catch (err) {
      this.opts.log('mcp: environments unavailable:', (err as Error).message);
      return;
    }
    for (const env of envs) {
      if (this.disposed) return;
      if (!this.installed.has(env.environmentId) || this.installed.get(env.environmentId)?.startsWith('error')) {
        await this.installRemote(env);
      }
      if (!this.tunnels.has(env.environmentId)) {
        const t = new ReverseTunnel(env, this.opts.rpcPort, this.opts.remotePort, this.opts.log, () => undefined);
        this.tunnels.set(env.environmentId, t);
        t.start();
      }
    }
  }

  private async installRemote(env: SshEnvironment): Promise<void> {
    const bundle = this.bundle!;
    try {
      const args = [bundle.hash, MCP_SERVER_NAME];
      let out = JSON.parse((await runRemotePython(env, REMOTE_INSTALL_PY, args, 30_000)).trim().split(/\r?\n/).pop() ?? '{}') as Json;
      if (out['need'] === 'upload') {
        const script = REMOTE_INSTALL_PY.replace("'__WB_DATA__'", `'${bundle.data.toString('base64')}'`);
        out = JSON.parse((await runRemotePython(env, script, args, 120_000)).trim().split(/\r?\n/).pop() ?? '{}') as Json;
      }
      if (typeof out['token'] === 'string') this.opts.onRemoteToken?.(env.environmentId, out['token']);
      const state = String(out['settings'] ?? 'unknown');
      this.installed.set(env.environmentId, state);
      this.opts.log(`mcp on ${env.label}: ${out['uploaded'] ? 'bundle uploaded, ' : ''}settings ${state}`);
    } catch (err) {
      this.installed.set(env.environmentId, `error: ${(err as Error).message}`);
      this.opts.log(`mcp install on ${env.label} failed:`, (err as Error).message);
    }
  }
}
