import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import type { AiActivityInfo, AiActivityStep } from '@visual-workbench/core';
import { addedLinesOfDiff, stepFragments } from './aiOverlay.js';
import type { RemoteActivityTick } from './remoteActivity.js';

/*
 * "Where is the AI working right now?" – read straight from T3 Code's own database, so it costs
 * no tokens and no CLI process: T3 records every tool step of a run (file edits, reads, commands)
 * as a turn item. The sync's database watcher calls `poll()` (throttled); while no run is active
 * a poll is a single tiny query.
 *
 * Remote (SSH) projects run their AI on the server's T3; their steps are fed in from the file
 * mirror instead (`noteRemoteFileChange`).
 */

const requireCjs = createRequire(import.meta.url);
const MAX_STEPS = 40;

interface SqliteDb {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

export interface T3ActivityDeps {
  /** Folders of the open project (local path + mirror), used to keep only steps of THIS project. */
  projectRoots(): string[];
  /** Thread ids of the open project's T3 project (local threads). */
  projectThreadIds(): string[];
  onChange(info: AiActivityInfo, newSteps: AiActivityStep[]): void;
  log(...args: unknown[]): void;
}

function t3Home(): string {
  return process.env['T3CODE_HOME']?.trim() || path.join(os.homedir(), '.t3');
}

function norm(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

function inside(file: string, roots: string[]): boolean {
  const f = norm(file);
  return roots.some((r) => {
    const k = norm(r);
    return f === k || f.startsWith(k + path.sep);
  });
}

const EDIT_TOOLS = new Set([
  'edit',
  'multiedit',
  'multi_edit',
  'write',
  'notebookedit',
  'apply_patch',
  'str_replace_based_edit_tool',
  'edit_file',
  'write_file',
  'replace_in_file',
  'patch_file',
  'create_file',
  'modify_file',
]);
const READ_TOOLS = new Set(['read', 'read_file', 'grep', 'glob', 'ls', 'notebookread', 'find_files', 'search_files']);
const COMMAND_TOOLS = new Set(['run_command', 'bash', 'shell', 'execute_command', 'terminal']);
const TEST_CMD_RE = /\b(npm\s+(run\s+)?test|pnpm\s+test|yarn\s+test|bun\s+test|vitest|jest|playwright|cypress|pytest|go\s+test|cargo\s+test|node\s+--test|tsc\b|typecheck|eslint|npm\s+run\s+build)\b/i;

export function isTestCommand(cmd: string): boolean {
  return TEST_CMD_RE.test(cmd);
}

export class T3Activity {
  private readonly dbFile = path.join(t3Home(), 'userdata', 'statev2.sqlite');
  private sqlite: { DatabaseSync: new (file: string, opts: { readOnly: boolean }) => SqliteDb } | null = null;
  private steps: AiActivityStep[] = [];
  private running = false;
  private threadId: string | null = null;
  /** Per run: newest updated_at already seen. */
  private seen = new Map<string, string>();
  private stepStatus = new Map<string, string>();
  private remoteBurstAt = 0;
  private remoteBurstCount = 0;
  /** Local runs that already touched this project (stay "ours" while they run). */
  private ownedRuns = new Set<string>();
  /** Thread of a running local / server-side (SSH) run of this project. */
  private localThread: string | null = null;
  private remoteThread: string | null = null;
  private remoteOwned = new Set<string>();

  constructor(private readonly deps: T3ActivityDeps) {
    try {
      this.sqlite = requireCjs('node:sqlite');
    } catch {
      this.sqlite = null;
    }
  }

  getInfo(): AiActivityInfo {
    return { running: this.running, threadId: this.threadId, steps: this.steps.slice(0, 20) };
  }

  /** Project switched: forget the old project's steps. */
  reset(): void {
    this.steps = [];
    this.seen.clear();
    this.stepStatus.clear();
    this.running = false;
    this.threadId = null;
    this.ownedRuns.clear();
    this.localThread = null;
    // Server-side run state belongs to the remote watcher (project-scoped); it stays until clearRemote().
    this.running = this.remoteThread !== null;
    this.threadId = this.remoteThread;
    this.deps.onChange(this.getInfo(), []);
  }

  /** The server-side activity reader stopped (project closed / switched). */
  clearRemote(): void {
    this.remoteOwned.clear();
    this.remoteThread = null;
    if (this.updateRunning()) this.deps.onChange(this.getInfo(), []);
  }

  /** Records a step; true if it is new or its status changed. */
  private ingest(step: AiActivityStep): boolean {
    if (this.stepStatus.get(step.id) === step.status) return false;
    this.stepStatus.set(step.id, step.status);
    if (this.stepStatus.size > 2000) this.stepStatus.delete(this.stepStatus.keys().next().value!);
    const idx = this.steps.findIndex((s) => s.id === step.id);
    if (idx >= 0) this.steps[idx] = step;
    else this.steps.unshift(step);
    if (this.steps.length > MAX_STEPS) this.steps.length = MAX_STEPS;
    return true;
  }

  /** Merges local + server-side run state; true if running/thread changed. */
  private updateRunning(): boolean {
    const thread = this.localThread ?? this.remoteThread;
    const running = thread !== null;
    if (running === this.running && (!running || thread === this.threadId)) return false;
    // Run ended: open steps are done.
    if (!running) for (const s of this.steps) if (s.status === 'running') s.status = 'completed';
    this.running = running;
    if (running) this.threadId = thread;
    return true;
  }

  /**
   * Live state of the T3 server that hosts the open remote project (read there by a tiny sqlite
   * loop over SSH – no tokens). Server paths are mapped to the local mirror by `mapFile`.
   */
  applyRemote(tick: RemoteActivityTick, remoteRoot: string, mapFile: (serverPath: string) => string | null): void {
    const root = remoteRoot.replace(/\/+$/, '');
    const insideRemote = (p: string): boolean => p === root || p.startsWith(root + '/');
    const fresh: AiActivityStep[] = [];
    let changed = false;
    const live = new Set(tick.runs.map((r) => r.runId));
    for (const k of this.remoteOwned) if (!live.has(k)) this.remoteOwned.delete(k);
    for (const r of tick.runs) if (r.ours) this.remoteOwned.add(r.runId);
    for (const item of tick.items) {
      const runId = String(item['runId'] ?? '');
      const threadId = String(item['threadId'] ?? 'remote');
      const step = this.toStep(threadId, item);
      if (!step) continue;
      const serverFile = step.file;
      const cmd = String(item['command'] ?? '');
      const mine = this.remoteOwned.has(runId) || (serverFile ? insideRemote(serverFile) : false) || (cmd !== '' && cmd.includes(root + '/'));
      if (!mine) continue;
      if (!live.has(runId)) continue;
      this.remoteOwned.add(runId);
      if (serverFile) step.file = mapFile(serverFile) ?? serverFile;
      if (this.ingest(step)) {
        fresh.push(step);
        changed = true;
      }
    }
    const active = tick.runs.find((r) => this.remoteOwned.has(r.runId));
    this.remoteThread = active ? active.threadId : null;
    if (this.updateRunning()) changed = true;
    if (changed) this.deps.onChange(this.getInfo(), fresh);
  }

  poll(): void {
    if (!this.sqlite || !existsSync(this.dbFile)) return;
    let db: SqliteDb | null = null;
    try {
      db = new this.sqlite.DatabaseSync(this.dbFile, { readOnly: true });
      const threads = new Set(this.deps.projectThreadIds());
      const roots = this.deps.projectRoots().filter(Boolean);
      const runs = db
        .prepare(`SELECT run_id AS runId, thread_id AS threadId, requested_at AS at FROM orchestration_v2_projection_runs WHERE status = 'running'`)
        .all()
        .map((r) => ({ runId: String(r['runId']), threadId: String(r['threadId']), at: String(r['at'] ?? '') }));
      const fresh: AiActivityStep[] = [];
      let changed = false;
      let activeThread: string | null = null;
      for (const run of runs) {
        const since = this.seen.get(run.runId) ?? '';
        const rows = db
          .prepare(
            `SELECT turn_item_id AS id, type, status, updated_at AS updatedAt,
                    json_extract(payload_json, '$.toolName') AS tool,
                    coalesce(
                      json_extract(payload_json, '$.input.file_path'),
                      json_extract(payload_json, '$.input.Path'),
                      json_extract(payload_json, '$.input.path'),
                      json_extract(payload_json, '$.input.TargetFile'),
                      json_extract(payload_json, '$.fileName')
                    ) AS filePath,
                    json_extract(payload_json, '$.fileName') AS fileName,
                    substr(json_extract(payload_json, '$.title'), 1, 160) AS title,
                    CASE
                      WHEN type = 'command_execution' THEN substr(coalesce(json_extract(payload_json, '$.input.CommandLine'), json_extract(payload_json, '$.input')), 1, 200)
                      WHEN type = 'dynamic_tool' THEN substr(coalesce(json_extract(payload_json, '$.input.CommandLine'), json_extract(payload_json, '$.input.command')), 1, 200)
                    END AS command,
                    CASE WHEN type = 'file_change' THEN substr(coalesce(json_extract(payload_json, '$.diffStr'), json_extract(payload_json, '$.diff')), 1, 8000) END AS diff,
                    CASE WHEN type = 'dynamic_tool' THEN substr(coalesce(
                      json_extract(payload_json, '$.input.new_string'),
                      json_extract(payload_json, '$.input.Replacement'),
                      json_extract(payload_json, '$.input.Content'),
                      json_extract(payload_json, '$.input.content')
                    ), 1, 6000) END AS added
               FROM orchestration_v2_projection_turn_items
              WHERE run_id = ? AND updated_at > ? AND type IN ('file_change', 'dynamic_tool', 'command_execution')
              ORDER BY ordinal`,
          )
          .all(run.runId, since);
        let newest = since;
        for (const r of rows) {
          const updatedAt = String(r['updatedAt'] ?? '');
          if (updatedAt > newest) newest = updatedAt;
          const step = this.toStep(run.threadId, r);
          if (!step) continue;
          const ours = this.ownedRuns.has(run.runId) || threads.has(run.threadId) || (step.file ? inside(step.file, roots) : false);
          if (!ours) continue;
          this.ownedRuns.add(run.runId);
          if (this.ingest(step)) {
            fresh.push(step);
            changed = true;
          }
        }
        this.seen.set(run.runId, newest);
        if (!activeThread && (threads.has(run.threadId) || this.ownedRuns.has(run.runId))) activeThread = run.threadId;
      }
      this.localThread = activeThread;
      if (this.updateRunning()) changed = true;
      // Forget cursors of finished runs and bound stepStatus cache.
      const live = new Set(runs.map((r) => r.runId));
      for (const k of this.seen.keys()) if (!live.has(k)) this.seen.delete(k);
      for (const k of this.ownedRuns) if (!live.has(k)) this.ownedRuns.delete(k);
      if (this.stepStatus.size > 200) {
        const excess = this.stepStatus.size - 200;
        let dropped = 0;
        for (const k of this.stepStatus.keys()) {
          this.stepStatus.delete(k);
          if (++dropped >= excess) break;
        }
      }
      if (changed) this.deps.onChange(this.getInfo(), fresh);
    } catch (err) {
      this.deps.log('ai activity read failed:', (err as Error).message);
    } finally {
      db?.close();
    }
  }

  /** A file of the (remote) project changed through the mirror – the AI on the server edited it. */
  noteRemoteFileChange(file: string, added = ''): void {
    // A burst (checkout, install, generator) is no AI edit worth a step each: at most 12 per 2 s.
    const nowMs = Date.now();
    if (nowMs - this.remoteBurstAt > 2000) {
      this.remoteBurstAt = nowMs;
      this.remoteBurstCount = 0;
    }
    if (++this.remoteBurstCount > 12) return;
    const at = new Date().toISOString();
    const id = `mirror:${norm(file)}:${Math.floor(Date.now() / 1500)}`;
    if (this.steps.some((s) => s.id === id)) return;
    // Already shown live by the server-side activity reader: no duplicate "Geändert" step.
    const key = norm(file);
    if (this.steps.some((s) => s.file && norm(s.file) === key && Date.now() - (Date.parse(s.at) || 0) < 20_000)) return;
    const frags = added ? stepFragments(file, added) : [];
    const step: AiActivityStep = {
      id,
      threadId: this.threadId ?? 'remote',
      kind: 'edit',
      status: 'completed',
      file,
      label: `Geändert: ${path.basename(file)}`,
      fragments: frags,
      at,
    };
    this.steps.unshift(step);
    if (this.steps.length > MAX_STEPS) this.steps.length = MAX_STEPS;
    this.deps.onChange(this.getInfo(), [step]);
  }

  private toStep(threadId: string, r: Record<string, unknown>): AiActivityStep | null {
    const type = String(r['type'] ?? '');
    const rawStatus = String(r['status'] ?? '');
    const status: AiActivityStep['status'] = rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'running';
    const id = String(r['id']);
    const at = String(r['updatedAt'] ?? '');
    const tool = r['tool'] ? String(r['tool']) : '';
    const toolKey = tool.toLowerCase();
    if (type === 'file_change') {
      const file = r['fileName'] ? String(r['fileName']) : r['filePath'] ? String(r['filePath']) : null;
      if (!file) return null;
      const diff = String(r['diff'] ?? '');
      const frags = stepFragments(file, addedLinesOfDiff(diff), diff);
      return { id, threadId, kind: 'edit', status, file, label: `Bearbeitet ${path.basename(file)}`, fragments: frags, at };
    }
    if (type === 'command_execution' || COMMAND_TOOLS.has(toolKey)) {
      const cmd = String(r['command'] ?? '').split(/\r?\n/)[0]!.trim();
      const testing = isTestCommand(cmd);
      const label = testing
        ? `${status === 'completed' ? 'Test OK' : status === 'failed' ? 'Test fehlgeschlagen' : 'Testet'}: ${cmd.slice(0, 64)}`
        : cmd
          ? `Befehl: ${cmd.slice(0, 80)}`
          : 'Befehl';
      return { id, threadId, kind: 'command', status, file: null, label, at };
    }
    // dynamic_tool
    const file = r['filePath'] ? String(r['filePath']) : null;
    if (EDIT_TOOLS.has(toolKey) && file) {
      const frags = stepFragments(file, String(r['added'] ?? ''));
      const isWrite = toolKey === 'write' || toolKey === 'write_file' || toolKey === 'create_file';
      return {
        id,
        threadId,
        kind: isWrite ? 'write' : 'edit',
        status,
        file,
        label: `${isWrite ? 'Schreibt' : 'Bearbeitet'} ${path.basename(file)}`,
        fragments: frags,
        at,
      };
    }
    if (READ_TOOLS.has(toolKey)) {
      const title = String(r['title'] ?? tool);
      return { id, threadId, kind: 'read', status, file, label: file ? `Liest ${path.basename(file)}` : title.slice(0, 80), at };
    }
    if (!tool) return null;
    const title = String(r['title'] ?? tool);
    return { id, threadId, kind: 'tool', status, file, label: title.replace(/^mcp__[\w-]+__/, '').slice(0, 80), at };
  }
}
