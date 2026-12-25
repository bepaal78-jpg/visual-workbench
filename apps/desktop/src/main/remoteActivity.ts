import { spawn, type ChildProcess } from 'node:child_process';
import type { SshEnvironment } from './t3Environments.js';
import { sshBaseArgs, sshExecutable } from './remoteMirror.js';

/*
 * "What is the AI doing right now?" for server projects – read live from the server's own T3
 * database by a tiny Python loop over the existing SSH connection (read-only SQLite, ~1 ms per
 * poll, no tokens, no T3 CLI). It prints one JSON line whenever a run starts/ends or a tool step
 * (edit, command, read, …) appears or changes status.
 */

export interface RemoteRun {
  runId: string;
  threadId: string;
  /** The chat belongs to this project (or a subfolder); otherwise only its steps on our files count. */
  ours: boolean;
}

export interface RemoteActivityTick {
  runs: RemoteRun[];
  items: Record<string, unknown>[];
  /** Server time (ms) when the tick was written – lets the client correct a clock difference. */
  now?: number;
}

export const REMOTE_ACTIVITY_PY = String.raw`
import sqlite3, json, sys, time, os
root = sys.argv[1].rstrip('/') or '/'
home = os.environ.get('T3CODE_HOME') or os.path.expanduser('~/.t3')
dbf = os.path.join(home, 'userdata', 'statev2.sqlite')
def inside(p, r):
    return p == r or p.startswith(r.rstrip('/') + '/')
RUNS = """SELECT r.run_id, r.thread_id, coalesce(t.worktree_path, p.workspace_root, '')
  FROM orchestration_v2_projection_runs r
  LEFT JOIN orchestration_v2_projection_threads v ON v.thread_id = r.thread_id
  LEFT JOIN projection_threads t ON t.thread_id = r.thread_id
  LEFT JOIN projection_projects p ON p.project_id = coalesce(v.project_id, t.project_id)
 WHERE r.status = 'running'"""
ITEMS = """SELECT turn_item_id AS id, type, status, updated_at AS updatedAt,
    json_extract(payload_json, '$.toolName') AS tool,
    coalesce(json_extract(payload_json, '$.input.file_path'), json_extract(payload_json, '$.input.Path'),
             json_extract(payload_json, '$.input.path'), json_extract(payload_json, '$.input.TargetFile'),
             json_extract(payload_json, '$.fileName')) AS filePath,
    json_extract(payload_json, '$.fileName') AS fileName,
    substr(json_extract(payload_json, '$.title'), 1, 160) AS title,
    CASE WHEN type = 'command_execution' THEN substr(coalesce(json_extract(payload_json, '$.input.CommandLine'), json_extract(payload_json, '$.input')), 1, 200)
         WHEN type = 'dynamic_tool' THEN substr(coalesce(json_extract(payload_json, '$.input.CommandLine'), json_extract(payload_json, '$.input.command')), 1, 200) END AS command,
    CASE WHEN type = 'file_change' THEN substr(coalesce(json_extract(payload_json, '$.diffStr'), json_extract(payload_json, '$.diff')), 1, 8000) END AS diff,
    CASE WHEN type = 'dynamic_tool' THEN substr(coalesce(json_extract(payload_json, '$.input.new_string'), json_extract(payload_json, '$.input.Replacement'),
         json_extract(payload_json, '$.input.Content'), json_extract(payload_json, '$.input.content')), 1, 6000) END AS added
  FROM orchestration_v2_projection_turn_items
 WHERE run_id = ? AND updated_at >= ? AND type IN ('file_change', 'dynamic_tool', 'command_execution')
 ORDER BY ordinal"""
# seen: newest updated_at per run; sent: last reported version per item; meta: run -> (thread, foreign);
# touched: runs from an unrelated folder that edited this project; ending: ended runs still being read.
seen = {}
sent = {}
meta = {}
touched = set()
ending = {}
last = None
beat = time.time()
def read(db, run_id, items):
    tid, foreign = meta[run_id]
    since = seen.get(run_id)
    if since is None:
        since = time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(time.time() - 30)) if foreign else ''
    cur = db.execute(ITEMS, (run_id, since))
    cols = [c[0] for c in cur.description]
    for row in cur.fetchall():
        d = dict(zip(cols, row))
        if (d['updatedAt'] or '') > since:
            since = d['updatedAt']
        ver = (d['updatedAt'], d['status'], len(d['diff'] or d['added'] or ''))
        if sent.get(d['id']) == ver:
            continue
        sent[d['id']] = ver
        if foreign:
            if not inside(str(d['fileName'] or d['filePath'] or ''), root):
                continue
            touched.add(run_id)
        d['runId'] = run_id
        d['threadId'] = tid
        items.append(d)
    seen[run_id] = since
def emit(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()
while True:
    try:
        db = sqlite3.connect('file:' + dbf + '?mode=ro', uri=True, timeout=2)
        while True:
            runs = []
            items = []
            live = set()
            for run_id, tid, wroot in db.execute(RUNS).fetchall():
                wroot = (wroot or '').rstrip('/')
                ours = bool(wroot) and inside(wroot, root)
                foreign = not ours and not (wroot and inside(root, wroot))
                live.add(run_id)
                meta[run_id] = (tid, foreign)
                ending.pop(run_id, None)
                read(db, run_id, items)
                if not foreign or run_id in touched:
                    runs.append({'runId': run_id, 'threadId': tid, 'ours': ours})
            for k in list(meta):
                if k in live:
                    continue
                if time.time() < ending.setdefault(k, time.time() + 5):
                    read(db, k, items)
                else:
                    del meta[k], ending[k]
                    seen.pop(k, None)
                    touched.discard(k)
            while len(sent) > 5000:
                del sent[next(iter(sent))]
            key = json.dumps(runs, sort_keys=True)
            now = time.time()
            if items or key != last or now - beat > 15:
                emit({'runs': runs, 'items': items, 'now': int(now * 1000)})
                last = key
                beat = now
            time.sleep(0.4 if runs or meta else 1.0)
    except (BrokenPipeError, KeyboardInterrupt):
        sys.exit(0)
    except Exception as e:
        try:
            emit({'error': str(e)[:200]})
        except BrokenPipeError:
            sys.exit(0)
        time.sleep(3)
`;

export class RemoteActivityWatcher {
  private child: ChildProcess | null = null;
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private failures = 0;

  constructor(
    readonly env: SshEnvironment,
    readonly remoteRoot: string,
    private readonly onTick: (tick: RemoteActivityTick) => void,
    private readonly log: (...args: unknown[]) => void,
  ) {}

  start(): void {
    if (this.stopped || this.child) return;
    const child = spawn(sshExecutable(), [...sshBaseArgs(this.env), `python3 -u - ${shq(this.remoteRoot)}`], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdin.on('error', () => undefined);
    child.stdin.end(REMOTE_ACTIVITY_PY);
    let buf = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as Partial<RemoteActivityTick> & { error?: string };
          if (msg.error) {
            this.log('remote ai activity:', msg.error);
            continue;
          }
          this.failures = 0;
          this.onTick({
            runs: Array.isArray(msg.runs) ? msg.runs : [],
            items: Array.isArray(msg.items) ? msg.items : [],
            ...(typeof msg.now === 'number' ? { now: msg.now } : {}),
          });
        } catch {
          /* partial/garbled line */
        }
      }
    });
    let err = '';
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-500)));
    child.on('error', () => undefined);
    child.once('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopped) return;
      this.failures += 1;
      if (this.failures <= 2 || this.failures % 10 === 0) this.log(`remote ai activity stopped (${code}) ${err.trim().slice(-160)}`);
      // Network hiccup: quick reconnect; persistent failure: back off (max 60 s).
      const delay = Math.min(60_000, 1500 * 2 ** Math.min(this.failures - 1, 5));
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.start();
      }, delay);
      this.onTick({ runs: [], items: [] });
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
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
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
