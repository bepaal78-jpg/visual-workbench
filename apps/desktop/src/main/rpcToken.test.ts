import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkbenchRpcApi } from '@visual-workbench/core';
import { WorkbenchRpcServer } from './rpcServer.js';
import { RpcTokens, loadOrCreateToken } from './rpcToken.js';

describe('RPC access token', () => {
  it('creates a private token file once and reuses it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-tok-'));
    try {
      const a = loadOrCreateToken(path.join(dir, 'rpc-token'));
      assert.equal(a.length, 64);
      assert.equal(loadOrCreateToken(path.join(dir, 'rpc-token')), a);
      assert.equal(readFileSync(path.join(dir, 'rpc-token'), 'utf8'), a);
      if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, 'rpc-token')).mode & 0o077, 0);
      const t = new RpcTokens(dir);
      t.add('short');
      t.add('x'.repeat(40));
      assert.deepEqual(t.all(), [a, 'x'.repeat(40)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects requests without a valid token, /health stays open', async () => {
    const api = { getState: async () => ({ ok: true }) } as unknown as WorkbenchRpcApi;
    const server = new WorkbenchRpcServer(api, { port: 0, tokens: () => ['a'.repeat(64), 'b'.repeat(64)] });
    await server.start();
    try {
      const base = `http://127.0.0.1:${server.getPort()}`;
      assert.equal((await fetch(`${base}/health`)).status, 200);
      assert.equal((await fetch(`${base}/state`)).status, 401);
      assert.equal((await fetch(`${base}/state`, { headers: { 'x-workbench-token': 'c'.repeat(64) } })).status, 401);
      assert.equal((await fetch(`${base}/state`, { headers: { 'x-workbench-token': 'b'.repeat(64) } })).status, 200);
      assert.equal((await fetch(`${base}/state`, { headers: { authorization: `Bearer ${'a'.repeat(64)}` } })).status, 200);
    } finally {
      await server.stop();
    }
  });
});
