import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import type { SshEnvironment } from './t3Environments.js';
import { sshBaseArgs, sshExecutable } from './remoteMirror.js';

/*
 * Direct connection to the always-running T3 server on an SSH environment (e.g. the VPS), without
 * the local T3 Code desktop app: the Workbench owns its own `ssh -N -L` tunnel and mints pairing
 * tokens with `t3 pair` on the server. Opening or closing T3 Code on this PC has no effect on it.
 */

/** Preferred local ports: a stable origin keeps T3's localStorage (drafts, settings) between starts. */
export const DIRECT_PORTS = [37731, 37732, 37733, 37734, 37735, 37736];

const REMOTE_RUNTIME_SH =
  'cat "${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json" 2>/dev/null || echo "{}"';
const REMOTE_PAIR_SH = (label: string): string =>
  `PATH="$PATH:/usr/local/bin:$HOME/.local/bin:$HOME/.t3/bin"; t3 pair --ttl 2m --label '${label.replace(/'/g, '')}'`;

export function parseRemotePort(json: string): number | null {
  try {
    const raw = JSON.parse(json.trim() || '{}') as { port?: unknown; origin?: unknown };
    if (typeof raw.port === 'number' && raw.port > 0) return raw.port;
    if (typeof raw.origin === 'string') {
      const p = Number(new URL(raw.origin).port);
      if (p > 0) return p;
    }
  } catch {
    /* no server */
  }
  return null;
}

export function parsePairToken(out: string): string | null {
  const m = out.match(/Token:\s*([A-Za-z0-9_-]{6,})/) ?? out.match(/#token=([A-Za-z0-9_-]{6,})/);
  return m ? m[1]! : null;
}

function sshRun(env: SshEnvironment, cmd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // stdin must be a pipe: Windows OpenSSH hangs when started with a NUL stdin.
    const child = spawn(sshExecutable(), [...sshBaseArgs(env), cmd], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => undefined);
    child.stdin.end();
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`SSH zu ${env.label}: keine Antwort`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2000)));
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `ssh beendet mit Code ${code}`));
    });
  });
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

function canConnect(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean): void => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export class T3DirectTunnel {
  private child: ChildProcess | null = null;
  private localPort = 0;
  private remotePort = 0;
  private opening: Promise<string> | null = null;
  private disposed = false;

  constructor(
    readonly env: SshEnvironment,
    private readonly log: (...args: unknown[]) => void,
    private readonly onDown: () => void,
  ) {}

  /** Origin of the tunnel when it is up right now (no I/O). */
  currentOrigin(): string | null {
    return this.child && this.child.exitCode === null && this.localPort ? `http://127.0.0.1:${this.localPort}` : null;
  }

  /** Opens (or reuses) the tunnel; resolves to the local origin of the server's web UI. */
  ensure(): Promise<string> {
    const cur = this.currentOrigin();
    if (cur) return Promise.resolve(cur);
    if (!this.opening) {
      this.opening = this.open().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  async mintPairingToken(label: string): Promise<string> {
    const out = await sshRun(this.env, REMOTE_PAIR_SH(label), 30_000);
    const token = parsePairToken(out);
    if (!token) throw new Error(`t3 pair auf ${this.env.label} lieferte keinen Token`);
    return token;
  }

  dispose(): void {
    this.disposed = true;
    this.kill();
  }

  private kill(): void {
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) {
      try {
        c.kill();
      } catch {
        /* gone */
      }
    }
  }

  private async open(): Promise<string> {
    if (this.disposed) throw new Error('beendet');
    const remote = parseRemotePort(await sshRun(this.env, REMOTE_RUNTIME_SH, 20_000));
    if (!remote) throw new Error(`Auf ${this.env.label} läuft kein T3-Server.`);
    // Keep the previous local port when possible (same origin = same cookies/localStorage).
    const candidates = [...new Set([this.localPort, ...DIRECT_PORTS].filter((p) => p > 0))];
    let port = 0;
    for (const p of candidates) {
      if (await portFree(p)) {
        port = p;
        break;
      }
    }
    if (!port) throw new Error('Kein freier lokaler Port für den T3-Tunnel.');
    this.kill();
    const args = ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:127.0.0.1:${remote}`, ...sshBaseArgs(this.env)];
    const child = spawn(sshExecutable(), args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    child.stdin?.on('error', () => undefined);
    let err = '';
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-1000)));
    child.on('error', () => undefined);
    this.child = child;
    this.localPort = port;
    this.remotePort = remote;
    child.once('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.log(`t3 direct tunnel to ${this.env.label} closed (${code ?? 'signal'}) ${err.trim().slice(-200)}`);
      if (!this.disposed) this.onDown();
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || this.child !== child) throw new Error(`SSH-Tunnel zu ${this.env.label} fehlgeschlagen: ${err.trim().slice(-160)}`);
      if (await canConnect(port)) {
        this.log(`t3 direct tunnel up: 127.0.0.1:${port} -> ${this.env.label}:${this.remotePort}`);
        return `http://127.0.0.1:${port}`;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    this.kill();
    throw new Error(`SSH-Tunnel zu ${this.env.label}: Zeitüberschreitung`);
  }
}
