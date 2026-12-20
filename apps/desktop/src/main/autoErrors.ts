/**
 * Collects the errors of the open project (dev server log + console errors of the live previews) so the
 * AI can check them itself (MCP `workbench_get_errors`) while it works and before it finishes –
 * nothing is sent anywhere on its own. Same error = one entry with a count; noise of normal operation
 * (connection drops, reconnects, HMR chatter) is left out.
 */
export type ErrorSource = 'server' | 'seite';

export interface CollectedError {
  source: ErrorSource;
  text: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

const MAX_ENTRIES = 200;

/** Same error, other timestamp/hash → same key. */
export function errorKey(msg: string): string {
  return msg
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, '')
    .replace(/\?v=[\w-]+|[?&]t=\d+/g, '')
    .replace(/\b[0-9a-f]{8,}\b/gi, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
    .toLowerCase();
}

/** Lines that are part of normal operation, not a bug in the project. */
export function isNoise(msg: string): boolean {
  return (
    /Verbindung zum Server weg|verbinde neu|unerwartet beendet \(Code 255\)|Dev-Server wird beendet|channel \d+: open failed/i.test(msg) ||
    /Load failed -10[0-9]|ERR_CONNECTION_REFUSED|ERR_ABORTED|net::ERR_NETWORK_CHANGED/i.test(msg) ||
    /\[HMR\]|\[vite\] (connecting|connected)|Download the React DevTools|Electron Security Warning/i.test(msg)
  );
}

export class ErrorCollector {
  private entries = new Map<string, CollectedError>();
  private project: string | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  add(source: ErrorSource, raw: string): void {
    const text = raw.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z?\s*/, '').trim();
    if (!text || isNoise(text)) return;
    const key = `${source}:${errorKey(text)}`;
    const at = new Date(this.now()).toISOString();
    const e = this.entries.get(key);
    if (e) {
      e.count++;
      e.lastSeen = at;
      // keep most recent last
      this.entries.delete(key);
      this.entries.set(key, e);
      return;
    }
    this.entries.set(key, { source, text: text.slice(0, 400), count: 1, firstSeen: at, lastSeen: at });
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Another project opened: its errors start from zero. */
  reset(project: string | null): void {
    this.entries.clear();
    this.project = project;
  }

  getProject(): string | null {
    return this.project;
  }

  /**
   * Errors since the last `take` (or all with keep=true). `take` marks them as handled: a later call only
   * reports what came after – e.g. after a fix, an empty list means the fix worked.
   */
  take(opts: { keep?: boolean; limit?: number } = {}): { errors: CollectedError[]; total: number } {
    const all = [...this.entries.values()];
    if (!opts.keep) this.entries.clear();
    const limit = opts.limit ?? 20;
    return { errors: all.slice(-limit), total: all.length };
  }
}
