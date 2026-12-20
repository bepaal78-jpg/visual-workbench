import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chatToolAvailability, type ChatTermEvent, type RemoteProjectInfo } from '@visual-workbench/core';
import {
  ChatTerminals,
  bracketedPaste,
  localSpawnSpec,
  remoteCommandLine,
  remoteDetectScript,
  remoteSpawnSpec,
  type PtyLike,
  type PtySpawn,
} from './chatTerminal.js';

const env = { host: 'srv.example', user: 'dev', port: 2222 };

class FakePty implements PtyLike {
  written: string[] = [];
  size: [number, number] = [0, 0];
  killed = false;
  private dataCb: ((d: string) => void) | null = null;
  private exitCb: ((e: { exitCode: number }) => void) | null = null;
  constructor(public file: string, public args: string[] | string, public cwd: string) {}
  onData(cb: (d: string) => void) {
    this.dataCb = cb;
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCb = cb;
  }
  write(d: string) {
    this.written.push(d);
  }
  resize(c: number, r: number) {
    this.size = [c, r];
  }
  kill() {
    this.killed = true;
  }
  emit(d: string) {
    this.dataCb?.(d);
  }
  exit(code: number) {
    this.exitCb?.({ exitCode: code });
  }
}

function harness(opts: { found?: string[] } = {}) {
  const ptys: FakePty[] = [];
  const events: ChatTermEvent[] = [];
  const spawn: PtySpawn = (file, args, o) => {
    const p = new FakePty(file, args, o.cwd);
    p.size = [o.cols, o.rows];
    ptys.push(p);
    return p;
  };
  const remoteCalls: string[] = [];
  const terms = new ChatTerminals({
    emit: (ev) => events.push(ev),
    log: () => {},
    findSshEnvironment: async (id) => (id === 'env1' ? { environmentId: 'env1', label: 'VPS', ...env } : null),
    ptySpawn: spawn,
    runRemote: async (_env, cmd) => {
      remoteCalls.push(cmd);
      return (opts.found ?? ['claude', 'codex']).join('\n') + '\n';
    },
  });
  return { terms, ptys, events, remoteCalls };
}

const remoteInfo = (localPath: string): RemoteProjectInfo => ({
  environmentId: 'env1',
  label: 'VPS',
  host: env.host,
  user: env.user,
  port: env.port,
  remotePath: "/srv/it's app",
  localPath,
  status: 'live',
  detail: '',
  filesSynced: 0,
  lastChangeAt: null,
});

describe('chat terminal commands', () => {
  it('quotes the remote project folder and tool command', () => {
    assert.equal(remoteCommandLine("/srv/it's app", 'exec claude'), `cd '/srv/it'\\''s app' 2>/dev/null || cd ~; exec "\${SHELL:-/bin/sh}" -lc 'exec claude'`);
    assert.equal(remoteCommandLine('/srv/a', null), `cd '/srv/a' 2>/dev/null || cd ~; exec "\${SHELL:-/bin/sh}" -l`);
  });

  it('builds local POSIX specs through a login shell', () => {
    const find = (n: string) => (n === 'claude' ? '/usr/bin/claude' : null);
    const posixEnv = { SHELL: '/bin/zsh' };
    assert.deepEqual(localSpawnSpec('claude', '/p', '', find, 'linux', posixEnv), { file: '/bin/zsh', args: ['-lc', "exec '/usr/bin/claude'"], cwd: '/p' });
    assert.equal(localSpawnSpec('codex', '/p', '', find, 'linux', posixEnv), null);
    assert.deepEqual(localSpawnSpec('shell', '/p', '', find, 'linux', posixEnv), { file: '/bin/zsh', args: ['-l'], cwd: '/p' });
    assert.deepEqual(localSpawnSpec('custom', '/p', ' my-agent --fast ', find, 'linux', posixEnv), { file: '/bin/zsh', args: ['-lc', 'my-agent --fast'], cwd: '/p' });
    assert.equal(localSpawnSpec('custom', '/p', '  ', find, 'linux', posixEnv), null);
    assert.equal(localSpawnSpec('t3', '/p', '', find, 'linux', posixEnv), null);
    assert.equal(localSpawnSpec('nope', '/p', '', find, 'linux', posixEnv), null);
  });

  it('antigravity falls back to its second executable name', () => {
    const find = (n: string) => (n === 'antigravity' ? '/usr/local/bin/antigravity' : null);
    assert.deepEqual(localSpawnSpec('antigravity', '/p', '', find, 'linux', { SHELL: '/bin/bash' })?.args, ['-lc', "exec '/usr/local/bin/antigravity'"]);
  });

  it('builds Windows specs (exe direct, cmd shims via cmd.exe)', () => {
    const winEnv = { ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
    assert.deepEqual(localSpawnSpec('codex', 'C:\\p', '', () => 'C:\\bin\\codex.exe', 'win32', winEnv), { file: 'C:\\bin\\codex.exe', args: [], cwd: 'C:\\p' });
    assert.deepEqual(localSpawnSpec('claude', 'C:\\p', '', () => 'C:\\npm\\claude.cmd', 'win32', winEnv), {
      file: 'C:\\Windows\\system32\\cmd.exe',
      args: '/d /s /c ""C:\\npm\\claude.cmd""',
      cwd: 'C:\\p',
    });
    assert.deepEqual(localSpawnSpec('shell', 'C:\\p', '', () => null, 'win32', winEnv)?.file, 'powershell.exe');
    assert.deepEqual(localSpawnSpec('custom', 'C:\\p', 'aider --yes', () => null, 'win32', winEnv)?.args, '/d /s /c "aider --yes"');
  });

  it('puts -tt before the host and the command last for ssh', () => {
    const spec = remoteSpawnSpec('claude', env, '/srv/app', '', 'claude', '/local')!;
    assert.equal(spec.args[0], '-tt');
    const hostAt = spec.args.indexOf('dev@srv.example');
    assert.equal(hostAt, spec.args.length - 2);
    assert.ok(spec.args.includes('2222'));
    assert.equal(spec.args.at(-1), remoteCommandLine('/srv/app', 'exec claude'));
    assert.equal(spec.cwd, '/local');
    assert.equal(remoteSpawnSpec('codex', env, '/srv/app', '', null, '/local'), null);
  });

  it('detection script lists names in a login shell', () => {
    const s = remoteDetectScript(['claude', 'agy']);
    assert.match(s, /^exec "\$\{SHELL:-\/bin\/sh\}" -lc '/);
    assert.match(s, /command -v/);
    assert.match(s, /claude/);
  });

  it('maps found executables to tools', () => {
    const a = chatToolAvailability(['claude', 'antigravity']);
    assert.equal(a['claude'], 'claude');
    assert.equal(a['antigravity'], 'antigravity');
    assert.equal(a['codex'], null);
    assert.equal(a['shell'], 'shell');
    assert.equal(a['custom'], 'custom');
    assert.equal(a['t3'], 't3');
  });

  it('wraps pasted text and strips nested paste markers', () => {
    assert.equal(bracketedPaste('a\nb\x1b[201~c'), '\x1b[200~a\rbc\x1b[201~');
  });
});

describe('chat terminal sessions', () => {
  const local = { localPath: mkdtempSync(path.join(os.tmpdir(), 'wb-term-')), remote: null };

  it('keeps one session per tool and project and replays its output', async () => {
    const { terms, ptys, events } = harness();
    const a = await terms.open({ toolId: 'shell', project: local, customCommand: '', cols: 90, rows: 20 });
    assert.ok(a.ok, a.detail);
    assert.equal(ptys.length, 1);
    assert.equal(ptys[0]!.cwd, local.localPath);
    ptys[0]!.emit('hello ');
    ptys[0]!.emit('world');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(events, [{ type: 'data', id: a.id, data: 'hello world' }]);
    const again = await terms.open({ toolId: 'shell', project: local, customCommand: '', cols: 120, rows: 40 });
    assert.equal(again.id, a.id);
    assert.equal(again.buffer, 'hello world');
    assert.deepEqual(ptys[0]!.size, [120, 40]);
    assert.equal(ptys.length, 1);
    // Another project → its own session.
    const other = await terms.open({ toolId: 'shell', project: { localPath: os.tmpdir(), remote: null }, customCommand: '', cols: 80, rows: 24 });
    assert.notEqual(other.id, a.id);
    assert.equal(ptys.length, 2);
    terms.disposeAll();
    assert.ok(ptys.every((p) => p.killed));
  });

  it('reports exit, keeps the exited session until restart', async () => {
    const { terms, ptys, events } = harness();
    const a = await terms.open({ toolId: 'shell', project: local, customCommand: '', cols: 80, rows: 24 });
    ptys[0]!.exit(3);
    assert.deepEqual(events.at(-1), { type: 'exit', id: a.id, exitCode: 3 });
    const same = await terms.open({ toolId: 'shell', project: local, customCommand: '', cols: 80, rows: 24 });
    assert.equal(same.id, a.id);
    assert.equal(same.alive, false);
    assert.equal(same.exitCode, 3);
    const fresh = await terms.open({ toolId: 'shell', project: local, customCommand: '', cols: 80, rows: 24, restart: true });
    assert.notEqual(fresh.id, a.id);
    assert.equal(fresh.alive, true);
    assert.equal(ptys.length, 2);
    terms.disposeAll();
  });

  it('pastes into the active session and presses Enter', async () => {
    const { terms, ptys } = harness();
    const a = await terms.open({ toolId: 'custom', project: local, customCommand: 'my-agent', cols: 80, rows: 24 });
    const act = terms.active('custom', local);
    assert.deepEqual(act, { id: a.id, alive: true });
    assert.equal(terms.active('claude', local), null);
    // Program without bracketed paste: one line.
    assert.equal(await terms.paste(a.id, 'fix [D1]\n  please', true), true);
    assert.deepEqual(ptys[0]!.written, ['fix [D1] please', '\r']);
    // Mode switch split across two chunks.
    ptys[0]!.emit('prompt\x1b[?20');
    ptys[0]!.emit('04h> ');
    ptys[0]!.written = [];
    assert.equal(await terms.paste(a.id, 'fix [D1]\nplease', true), true);
    assert.deepEqual(ptys[0]!.written, ['\x1b[200~fix [D1]\rplease\x1b[201~', '\r']);
    ptys[0]!.emit('\x1b[?2004l');
    ptys[0]!.written = [];
    await terms.paste(a.id, 'a\nb', false);
    assert.deepEqual(ptys[0]!.written, ['a b']);
    // A plain shell never gets Enter: the prompt would run as a command.
    const sh = await terms.open({ toolId: 'shell', project: local, customCommand: '', cols: 80, rows: 24 });
    const shPty = ptys.at(-1)!;
    await terms.paste(sh.id, 'hello', true);
    assert.deepEqual(shPty.written, ['hello']);
    ptys[0]!.exit(0);
    assert.equal(await terms.paste(a.id, 'x', true), false);
    terms.disposeAll();
  });

  it('refuses missing tools and unknown ids', async () => {
    const { terms } = harness();
    const r = await terms.open({ toolId: 'definitely-not-a-tool', project: local, customCommand: '', cols: 80, rows: 24 });
    assert.equal(r.ok, false);
    const t3 = await terms.open({ toolId: 't3', project: local, customCommand: '', cols: 80, rows: 24 });
    assert.equal(t3.ok, false);
    const custom = await terms.open({ toolId: 'custom', project: local, customCommand: '', cols: 80, rows: 24 });
    assert.equal(custom.ok, false);
    const none = await terms.open({ toolId: 'shell', project: { localPath: '', remote: null }, customCommand: '', cols: 80, rows: 24 });
    assert.equal(none.ok, false);
  });

  it('runs server projects over ssh and detects tools there', async () => {
    const { terms, ptys, remoteCalls } = harness({ found: ['claude'] });
    const project = { localPath: local.localPath, remote: remoteInfo(local.localPath) };
    const det = await terms.detect(project);
    assert.equal(det.where, 'VPS');
    assert.equal(det.available['claude'], 'claude');
    assert.equal(det.available['codex'], null);
    const missing = await terms.open({ toolId: 'codex', project, customCommand: '', cols: 80, rows: 24 });
    assert.equal(missing.ok, false);
    assert.match(missing.detail, /VPS/);
    const r = await terms.open({ toolId: 'claude', project, customCommand: '', cols: 80, rows: 24 });
    assert.ok(r.ok, r.detail);
    assert.equal(ptys[0]!.args[0], '-tt');
    assert.equal(ptys[0]!.args.at(-1), remoteCommandLine("/srv/it's app", 'exec claude'));
    assert.match(r.where, /VPS/);
    // Detection is cached.
    await terms.detect(project);
    assert.equal(remoteCalls.length, 1);
    await terms.detect(project, true);
    assert.equal(remoteCalls.length, 2);
    terms.disposeAll();
  });

  it('evicts the least recently used session beyond the limit', async () => {
    const { terms, ptys } = harness();
    const dirs = Array.from({ length: 9 }, () => mkdtempSync(path.join(os.tmpdir(), 'wb-term-')));
    for (const d of dirs) await terms.open({ toolId: 'shell', project: { localPath: d, remote: null }, customCommand: '', cols: 80, rows: 24 });
    assert.equal(ptys.length, 9);
    assert.equal(ptys[0]!.killed, true);
    assert.equal(ptys.filter((p) => p.killed).length, 1);
    terms.disposeAll();
  });
});

describe('chat terminal with a real pty', { skip: process.platform === 'win32' }, () => {
  it('runs a custom command in the project folder and streams its output', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-pty-'));
    const events: ChatTermEvent[] = [];
    const terms = new ChatTerminals({ emit: (ev) => events.push(ev), log: () => {}, findSshEnvironment: async () => null });
    const r = await terms.open({ toolId: 'custom', project: { localPath: dir, remote: null }, customCommand: 'printf "cwd=%s" "$(pwd)"', cols: 80, rows: 24 });
    assert.ok(r.ok, r.detail);
    const deadline = Date.now() + 10_000;
    while (!events.some((e) => e.type === 'exit') && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
    const out = events.filter((e): e is Extract<ChatTermEvent, { type: 'data' }> => e.type === 'data').map((e) => e.data).join('');
    assert.match(out, new RegExp(`cwd=${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.deepEqual(events.at(-1), { type: 'exit', id: r.id, exitCode: 0 });
    terms.disposeAll();
  });
});

describe('chat terminal custom command', () => {
  it('keeps one session per custom command (A → B → A re-attaches to A)', async () => {
    const { terms, ptys } = harness();
    const project = { localPath: mkdtempSync(path.join(os.tmpdir(), 'wb-term-')), remote: null };
    const a = await terms.open({ toolId: 'custom', project, customCommand: 'one', cols: 80, rows: 24 });
    const same = await terms.open({ toolId: 'custom', project, customCommand: ' one ', cols: 80, rows: 24 });
    assert.equal(same.id, a.id);
    const b = await terms.open({ toolId: 'custom', project, customCommand: 'two', cols: 80, rows: 24 });
    assert.notEqual(b.id, a.id);
    assert.equal(ptys[0]!.killed, false);
    // Windows passes custom commands as one raw cmd.exe line, POSIX as an argv array.
    const args = ptys[1]!.args;
    if (typeof args === 'string') assert.match(args, /"two"$/);
    else assert.deepEqual(args.at(-1), 'two');
    const back = await terms.open({ toolId: 'custom', project, customCommand: 'one', cols: 80, rows: 24 });
    assert.equal(back.id, a.id);
    assert.equal(ptys.length, 2);
    terms.disposeAll();
  });

  it('does not replay output that is still on its way as an event', async () => {
    const { terms, ptys, events } = harness();
    const project = { localPath: mkdtempSync(path.join(os.tmpdir(), 'wb-term-')), remote: null };
    const a = await terms.open({ toolId: 'shell', project, customCommand: '', cols: 80, rows: 24 });
    ptys[0]!.emit('abc');
    const again = await terms.open({ toolId: 'shell', project, customCommand: '', cols: 80, rows: 24 });
    assert.equal(again.buffer, '');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(events, [{ type: 'data', id: a.id, data: 'abc' }]);
    terms.disposeAll();
  });
});
