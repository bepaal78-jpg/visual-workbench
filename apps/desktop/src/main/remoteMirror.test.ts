import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { watcherScript } from './remoteMirror.js';

// The script runs on the (Linux) server.
const python = process.platform === 'linux' && spawnSync('python3', ['--version']).status === 0;

test('mirror: public certificates are copied, private keys never', { skip: !python, timeout: 20_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-mirror-'));
  const cert = '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n';
  const key = '-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----\n';
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src', 'roots.pem'), cert);
  writeFileSync(path.join(dir, 'key.pem'), key);
  writeFileSync(path.join(dir, 'both.pem'), cert + key);
  writeFileSync(path.join(dir, 'strange.pem'), 'x');
  writeFileSync(path.join(dir, 'release.jks'), 'x');
  writeFileSync(path.join(dir, 'a.txt'), 'a');
  const child = spawn('python3', ['-'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const seen: string[] = [];
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop()!;
    for (const l of lines) {
      const m = JSON.parse(l) as { t: string; p?: string };
      seen.push(m.p ? `${m.t} ${m.p}` : m.t);
    }
  });
  const until = async (what: string): Promise<void> => {
    while (!seen.includes(what)) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    child.stdin.end(watcherScript(dir, {}));
    await until('ready');
    assert.deepEqual([...seen].sort(), ['ready', 'w a.txt', 'w src/roots.pem']);
    seen.length = 0;
    appendFileSync(path.join(dir, 'key.pem'), key); // changes while watching follow the same rule
    writeFileSync(path.join(dir, 'new.pem'), cert);
    rmSync(path.join(dir, 'src', 'roots.pem'));
    await until('d src/roots.pem');
    assert.ok(seen.includes('w new.pem'));
    assert.ok(!seen.some((s) => s.includes('key.pem')));
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
