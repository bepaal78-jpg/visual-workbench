import { app } from 'electron';

/*
 * Leistungs-Wächter: remembers how long the things the user waits for take (start, version switch,
 * project open) and – only when asked – how much CPU/RAM the Workbench's processes use.
 * Nothing here runs on a timer.
 */

interface Stat {
  last: number;
  avg: number;
  max: number;
  n: number;
}

export class PerfMonitor {
  private readonly stats = new Map<string, Stat>();
  private readonly startedAt = Date.now();

  constructor(private readonly log: (...args: unknown[]) => void = () => undefined) {}

  /** Records one duration in ms. */
  mark(name: string, ms: number): void {
    const s = this.stats.get(name) ?? { last: 0, avg: 0, max: 0, n: 0 };
    s.n += 1;
    s.last = Math.round(ms);
    s.max = Math.max(s.max, s.last);
    s.avg = Math.round(s.avg + (s.last - s.avg) / s.n);
    this.stats.set(name, s);
    if (ms > 2000) this.log(`perf: ${name} took ${s.last} ms`);
  }

  /** Measures an async step. */
  async time<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      this.mark(name, Date.now() - t0);
    }
  }

  /** Durations + a one-off sample of process CPU/RAM (computed on demand only). */
  snapshot(): { uptimeS: number; timings: Record<string, Stat>; processes: { type: string; cpuPercent: number; memMB: number }[]; totalCpuPercent: number; totalMemMB: number } {
    let processes: { type: string; cpuPercent: number; memMB: number }[] = [];
    try {
      processes = app.getAppMetrics().map((m) => ({
        type: m.type === 'Tab' ? `Tab${m.name ? ` (${m.name})` : ''}` : m.type,
        cpuPercent: Math.round(m.cpu.percentCPUUsage * 10) / 10,
        memMB: Math.round((m.memory.workingSetSize / 1024) * 10) / 10,
      }));
    } catch {
      /* not ready */
    }
    return {
      uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
      timings: Object.fromEntries(this.stats),
      processes,
      totalCpuPercent: Math.round(processes.reduce((a, p) => a + p.cpuPercent, 0) * 10) / 10,
      totalMemMB: Math.round(processes.reduce((a, p) => a + p.memMB, 0)),
    };
  }
}
