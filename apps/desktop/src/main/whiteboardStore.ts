import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  applyWhiteboardOps,
  emptyWhiteboard,
  mergeWhiteboards,
  normalizeWhiteboard,
  type WbAuthor,
  type WbBoardSlot,
  type Whiteboard,
  type WhiteboardApplyPayload,
  type WhiteboardApplyResult,
} from '@visual-workbench/core';

/** Board key of a local (not mirrored) project folder. Remote projects use projectSyncKey(remotePath). */
export function localWhiteboardKey(localPath: string): string {
  const norm = localPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return `local-${createHash('sha256').update(norm).digest('hex').slice(0, 16)}`;
}

/** Resolves a project's base key to its collaboration board (unchanged) or dedicated AI doc board. */
export function whiteboardSlotKey(baseKey: string, slot: WbBoardSlot = 'collab'): string {
  return slot === 'ai' ? `${baseKey}__ai` : baseKey;
}

export function boardSlotOfKey(key: string): WbBoardSlot {
  return key.endsWith('__ai') ? 'ai' : 'collab';
}

export type WhiteboardChange = {
  key: string;
  slot?: WbBoardSlot;
  board: Whiteboard;
  origin: 'user' | 'ai' | 'sync';
  reveal?: { nodeIds: string[] };
};

/** One JSON file per project board in userData/whiteboards; cached in memory, written atomically. */
export class WhiteboardStore {
  private readonly cache = new Map<string, Whiteboard>();
  private readonly listeners = new Set<(change: WhiteboardChange) => void>();

  constructor(private readonly dir: string, private readonly log: (...args: unknown[]) => void = () => {}) {}

  onChange(cb: (change: WhiteboardChange) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private file(key: string): string {
    return path.join(this.dir, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
  }

  get(key: string): Whiteboard {
    const hit = this.cache.get(key);
    if (hit) return hit;
    let board = emptyWhiteboard();
    try {
      board = normalizeWhiteboard(JSON.parse(readFileSync(this.file(key), 'utf8')));
    } catch {
      /* new board */
    }
    this.cache.set(key, board);
    return board;
  }

  /** Has the board ever been written (for sync: skip empty, never-touched boards). */
  isEmpty(key: string): boolean {
    const b = this.get(key);
    return !b.nodes.length && !b.edges.length && !Object.keys(b.deleted).length;
  }

  private write(key: string, board: Whiteboard, change: Omit<WhiteboardChange, 'key' | 'board'>): void {
    this.cache.set(key, board);
    try {
      mkdirSync(this.dir, { recursive: true });
      const target = this.file(key);
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(board), 'utf8');
      renameSync(tmp, target);
    } catch (err) {
      this.log('whiteboard write failed:', (err as Error).message);
    }
    for (const cb of this.listeners) {
      try {
        cb({ key, slot: boardSlotOfKey(key), board, ...change });
      } catch {
        /* listener errors never break saving */
      }
    }
  }

  /** Renderer save: merge (never clobbers concurrent AI/sync additions). Returns the merged board. */
  save(key: string, incoming: unknown): Whiteboard {
    const current = this.get(key);
    const { merged, changedA } = mergeWhiteboards(current, normalizeWhiteboard(incoming));
    if (changedA) this.write(key, { ...merged, updatedAt: Date.now() }, { origin: 'user' });
    return this.get(key);
  }

  /** Merge a board pulled from the other device. Returns true when local content changed. */
  mergeRemote(key: string, remote: unknown): boolean {
    const { merged, changedA } = mergeWhiteboards(this.get(key), normalizeWhiteboard(remote));
    if (changedA) this.write(key, merged, { origin: 'sync' });
    return changedA;
  }

  apply(key: string, payload: WhiteboardApplyPayload, by: WbAuthor = 'ai'): WhiteboardApplyResult {
    const now = Math.max(Date.now(), this.get(key).updatedAt + 1);
    const { board, result } = applyWhiteboardOps(this.get(key), payload, {
      now,
      by,
      newId: () => `wb_${now.toString(36)}_${randomBytes(4).toString('hex')}`,
    });
    if (result.ok) {
      const revealIds = [...result.addedNodes, ...result.updated];
      this.write(key, board, { origin: by, ...(payload.reveal !== false && revealIds.length ? { reveal: { nodeIds: revealIds } } : {}) });
    }
    return result;
  }
}
