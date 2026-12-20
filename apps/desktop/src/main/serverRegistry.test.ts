import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ServerRegistry, explainSshError, normalizeServerInput } from './serverRegistry.js';
import { sshBaseArgs } from './remoteMirror.js';
import { readExtraSshEnvironments, setExtraSshEnvironmentsFile } from './t3Environments.js';

const tmpFile = (): string => path.join(mkdtempSync(path.join(os.tmpdir(), 'wb-srv-')), 'remote-ssh.json');

describe('normalizeServerInput', () => {
  it('splits user@host:port typed into the address field', () => {
    assert.deepEqual(normalizeServerInput({ host: ' dev@example.com:2222 ' }), { label: 'example.com', host: 'example.com', user: 'dev', port: 2222 });
  });
  it('defaults user root and port 22', () => {
    const r = normalizeServerInput({ host: '203.0.113.5', label: 'Box' });
    assert.equal(r.user, 'root');
    assert.equal(r.port, 22);
    assert.equal(r.label, 'Box');
  });
  it('rejects option injection and bad values', () => {
    assert.throws(() => normalizeServerInput({ host: '-oProxyCommand=x' }));
    assert.throws(() => normalizeServerInput({ host: 'a b' }));
    assert.throws(() => normalizeServerInput({ host: 'h', user: '-x' }));
    assert.throws(() => normalizeServerInput({ host: 'h', port: 70000 }));
    assert.throws(() => normalizeServerInput({ host: '' }));
  });
  it('checks the key file exists', () => {
    assert.throws(() => normalizeServerInput({ host: 'h', identityFile: '/nope/id_x' }), /Schlüsseldatei/);
    const f = tmpFile();
    writeFileSync(f, 'k');
    assert.equal(normalizeServerInput({ host: 'h', identityFile: f }).identityFile, f);
  });
});

describe('ServerRegistry', () => {
  it('saves, edits, dedupes, remembers folders and removes', async () => {
    const file = tmpFile();
    const reg = new ServerRegistry(file, async () => [{ environmentId: 't3env', label: 'T3 box', host: '198.51.100.1', user: 'root', port: 22 }]);
    const a = reg.save({ host: 'dev@203.0.113.5', label: 'Dev' });
    assert.match(a.id, /^wb-[0-9a-f]{10}$/);
    assert.throws(() => reg.save({ host: '203.0.113.5', user: 'dev' }), /gibt es schon/);
    const edited = reg.save({ id: a.id, host: '203.0.113.5', user: 'dev', label: 'Dev 2', port: 2200 });
    assert.equal(edited.id, a.id);
    assert.equal(edited.port, 2200);
    assert.equal(reg.rememberFolder(a.id, '/srv/app/'), true);
    assert.equal(reg.rememberFolder(a.id, '/srv/app'), false);
    reg.rememberFolder(a.id, '/srv/other');
    assert.deepEqual(reg.own()[0]!.folders, ['/srv/other', '/srv/app']);
    const all = await reg.list();
    assert.deepEqual(all.map((s) => [s.id === a.id ? 'own' : s.id, s.source]), [['own', 'workbench'], ['t3env', 't3']]);
    // Same file is read by listSshEnvironments: the server works everywhere.
    setExtraSshEnvironmentsFile(file);
    assert.equal(readExtraSshEnvironments()[0]!.port, 2200);
    reg.remove(a.id);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
  });
});

describe('ssh helpers', () => {
  it('passes the key file and accepts new host keys', () => {
    const args = sshBaseArgs({ host: 'h', user: 'u', port: 22, identityFile: '/k' });
    assert.ok(args.join(' ').includes('-i /k'));
    assert.ok(args.includes('StrictHostKeyChecking=accept-new'));
    assert.equal(args[args.length - 1], 'u@h');
  });
  it('explains common ssh errors in plain words', () => {
    const env = { host: 'h', user: 'u', port: 22 };
    assert.match(explainSshError('u@h: Permission denied (publickey).', env), /abgelehnt/);
    assert.match(explainSshError('ssh: connect to host h port 22: Connection timed out', env), /antwortet nicht/);
    assert.match(explainSshError('ssh: Could not resolve hostname h', env), /unbekannt/);
    assert.match(explainSshError('\nssh-not-found', env), /kein SSH-Programm/);
  });
});
