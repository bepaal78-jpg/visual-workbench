/**
 * Service-Supervisor: every long-running part of the Workbench (dev server, RPC, T3 sync, tunnels,
 * native dock, …) registers here once. Shutdown then is one call with a hard time limit, the
 * synchronous last-resort stop runs on process exit, and getState()/the perf box can list what runs.
 */
import type { ServiceStatusInfo } from '@visual-workbench/core';

export interface SupervisedService {
  name: string;
  /** Optional start; its duration is recorded. */
  start?(): void | Promise<void>;
  /** Graceful stop (awaited during quit, bounded by the global timeout). */
  stop?(): unknown;
  /** Last-resort synchronous stop on process exit (kill child processes). */
  stopSync?(): void;
}

interface Entry {
  svc: SupervisedService;
  status: ServiceStatusInfo['status'];
  error?: string;
  startMs?: number;
}

export class Supervisor {
  private readonly entries: Entry[] = [];
  private stopping: Promise<void> | null = null;

  constructor(private readonly log: (...args: unknown[]) => void = () => undefined) {}

  /** Registers a service; services without start() count as running right away. */
  register(svc: SupervisedService): SupervisedService {
    if (this.entries.some((e) => e.svc.name === svc.name)) throw new Error(`Service "${svc.name}" ist schon registriert`);
    this.entries.push({ svc, status: svc.start ? 'idle' : 'running' });
    return svc;
  }

  /** Starts one registered service by name (errors are recorded, never thrown). */
  async start(name: string): Promise<boolean> {
    const e = this.entries.find((x) => x.svc.name === name);
    if (!e?.svc.start) return false;
    const t0 = Date.now();
    try {
      await e.svc.start();
      e.status = 'running';
      delete e.error;
      return true;
    } catch (err) {
      e.status = 'failed';
      e.error = (err as Error).message;
      this.log(`service ${name} failed to start:`, e.error);
      return false;
    } finally {
      e.startMs = Date.now() - t0;
    }
  }

  /** Marks a service as failed/running from the outside (e.g. a tunnel that dropped). */
  report(name: string, status: ServiceStatusInfo['status'], error?: string): void {
    const e = this.entries.find((x) => x.svc.name === name);
    if (!e) return;
    e.status = status;
    if (error) e.error = error;
    else delete e.error;
  }

  list(): ServiceStatusInfo[] {
    return this.entries.map((e) => ({
      name: e.svc.name,
      status: e.status,
      ...(e.error ? { error: e.error } : {}),
      ...(e.startMs !== undefined ? { startMs: e.startMs } : {}),
    }));
  }

  /** Stops everything in reverse registration order, all in parallel, at most `timeoutMs`. Idempotent. */
  stopAll(timeoutMs = 8000): Promise<void> {
    if (this.stopping) return this.stopping;
    const work = Promise.allSettled(
      [...this.entries].reverse().map(async (e) => {
        if (!e.svc.stop) return;
        try {
          await e.svc.stop();
          e.status = 'stopped';
        } catch (err) {
          e.status = 'failed';
          e.error = (err as Error).message;
          this.log(`service ${e.svc.name} failed to stop:`, e.error);
        }
      }),
    ).then(() => undefined);
    let timer: NodeJS.Timeout | null = null;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        const open = this.entries.filter((e) => e.svc.stop && e.status !== 'stopped' && e.status !== 'failed').map((e) => e.svc.name);
        if (open.length) this.log('shutdown timeout, still stopping:', open.join(', '));
        resolve();
      }, timeoutMs);
    });
    this.stopping = Promise.race([work, limit]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    return this.stopping;
  }

  /** Synchronous kill of whatever is left (process 'exit' handler). Never throws. */
  stopAllSync(): void {
    for (const e of [...this.entries].reverse()) {
      try {
        e.svc.stopSync?.();
      } catch {
        /* last resort */
      }
    }
  }
}
