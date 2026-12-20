import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ReloadGuardOptions {
  /** Sliding window in which crashes are counted. Default: 60 s. */
  windowMs?: number;
  /** Maximum automatic reloads allowed inside windowMs. Default: 3. */
  maxReloads?: number;
  /** Base delay before the first automatic reload. Default: 600 ms. */
  baseDelayMs?: number;
  /** Upper bound for exponential backoff delay. Default: 8 s. */
  maxDelayMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface ReloadDecision {
  allow: boolean;
  delayMs: number;
  attempt: number;
}

/**
 * Prevents crash/reload loops that flash white repeatedly: applies exponential backoff
 * and stops automatic reloads after `maxReloads` within `windowMs`.
 */
export class ReloadGuard {
  private readonly windowMs: number;
  private readonly maxReloads: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly history = new Map<string, number[]>();

  constructor(opts: ReloadGuardOptions = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.maxReloads = opts.maxReloads ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 600;
    this.maxDelayMs = opts.maxDelayMs ?? 8_000;
    this.now = opts.now ?? (() => Date.now());
  }

  record(key: string): ReloadDecision {
    const t = this.now();
    const recent = (this.history.get(key) ?? []).filter((ts) => t - ts < this.windowMs);
    recent.push(t);
    this.history.set(key, recent);
    const attempt = recent.length;
    if (attempt > this.maxReloads) {
      return { allow: false, delayMs: 0, attempt };
    }
    const delayMs = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    return { allow: true, delayMs, attempt };
  }

  reset(key: string): void {
    this.history.delete(key);
  }
}

export interface GpuHealthState {
  crashes: number[];
  softwareFallback: boolean;
  updatedAt: string;
}

const GPU_STATE_FILE = 'gpu-health.json';
const GPU_WINDOW_MS = 10 * 60_000;
const GPU_CRASH_THRESHOLD = 2;

export function readGpuHealth(userDataDir: string): GpuHealthState {
  try {
    const p = path.join(userDataDir, GPU_STATE_FILE);
    if (!existsSync(p)) return { crashes: [], softwareFallback: false, updatedAt: '' };
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<GpuHealthState>;
    const crashes = Array.isArray(raw.crashes) ? raw.crashes.filter((n) => typeof n === 'number' && Number.isFinite(n)) : [];
    return {
      crashes,
      softwareFallback: raw.softwareFallback === true,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    };
  } catch {
    return { crashes: [], softwareFallback: false, updatedAt: '' };
  }
}

/** True when recent repeated GPU crashes triggered software-rendering fallback for this device. */
export function shouldDisableGpuForNextLaunch(userDataDir: string, now = Date.now()): boolean {
  const st = readGpuHealth(userDataDir);
  if (st.softwareFallback) return true;
  const recent = st.crashes.filter((ts) => now - ts < GPU_WINDOW_MS);
  return recent.length >= GPU_CRASH_THRESHOLD;
}

/** Records a GPU process crash. Returns true if the software fallback threshold was reached. */
export function recordGpuCrash(userDataDir: string, now = Date.now()): boolean {
  const prev = readGpuHealth(userDataDir);
  const crashes = prev.crashes.filter((ts) => now - ts < GPU_WINDOW_MS);
  crashes.push(now);
  const softwareFallback = prev.softwareFallback || crashes.length >= GPU_CRASH_THRESHOLD;
  try {
    mkdirSync(userDataDir, { recursive: true });
    writeFileSync(
      path.join(userDataDir, GPU_STATE_FILE),
      JSON.stringify({ crashes, softwareFallback, updatedAt: new Date(now).toISOString() }, null, 2),
    );
  } catch {
    /* best effort */
  }
  return softwareFallback;
}
