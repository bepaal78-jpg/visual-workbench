import assert from 'node:assert/strict';
import test from 'node:test';
import { entryIsUsable, mergeMcpEntry, type StdioEntry } from './mcpConnect.js';

const entry: StdioEntry = {
  enabled: true,
  transport: { type: 'stdio', command: 'C:/wb.exe', args: ['C:/data/mcp/workbench-mcp.mjs'], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] },
};

test('adds the entry and keeps all other settings', () => {
  const raw = JSON.stringify({ favorites: [1], mcpServers: { other: { enabled: true, transport: { type: 'http', url: 'x' } } } });
  const next = JSON.parse(mergeMcpEntry(raw, entry, () => true)!);
  assert.deepEqual(next.favorites, [1]);
  assert.ok(next.mcpServers.other);
  assert.equal(next.mcpServers['workbench-mcp'].transport.command, 'C:/wb.exe');
});

test('keeps a working entry untouched', () => {
  const raw = JSON.stringify({ mcpServers: { 'workbench-mcp': { enabled: true, transport: { type: 'stdio', command: 'node', args: ['C:/repo/cli.js'] } } } });
  assert.equal(mergeMcpEntry(raw, entry, () => true), null);
});

test('repairs an entry whose script is gone but keeps it disabled when the user disabled it', () => {
  const raw = JSON.stringify({ mcpServers: { 'workbench-mcp': { enabled: false, transport: { type: 'stdio', command: 'node', args: ['C:/gone/cli.js'] } } } });
  const next = JSON.parse(mergeMcpEntry(raw, entry, () => false)!);
  assert.equal(next.mcpServers['workbench-mcp'].enabled, false);
  assert.deepEqual(next.mcpServers['workbench-mcp'].transport.args, ['C:/data/mcp/workbench-mcp.mjs']);
});

test('works without a settings file and leaves non-stdio entries alone', () => {
  assert.ok(mergeMcpEntry(null, entry, () => true));
  assert.equal(entryIsUsable({ transport: { type: 'http', url: 'x' } }, () => false), true);
});
