import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Access tokens for the local RPC server. The local one lives in ~/.t3-workbench/rpc-token (only this
 * user can read it); every SSH server keeps its own (shared by all devices that tunnel to it), which
 * mcpConnect reads during the MCP install and adds here – other users on that server have neither.
 */
export class RpcTokens {
  private readonly extra = new Set<string>();
  readonly local: string;

  constructor(dir = path.join(homedir(), '.t3-workbench')) {
    this.local = loadOrCreateToken(path.join(dir, 'rpc-token'));
  }

  add(token: string | undefined): void {
    if (token && token.length >= 32) this.extra.add(token);
  }

  all(): string[] {
    return [this.local, ...this.extra].filter(Boolean);
  }
}

export function loadOrCreateToken(file: string): string {
  try {
    const t = readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {
    /* create below */
  }
  const token = randomBytes(32).toString('hex');
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, token, { mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  } catch {
    /* read-only home: token stays in memory – local MCP clients then need WORKBENCH_RPC_TOKEN */
  }
  return token;
}
