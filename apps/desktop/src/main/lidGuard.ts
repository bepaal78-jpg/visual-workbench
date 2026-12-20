/**
 * Closing the lid keeps the laptop running only while a T3 agent run is in progress (here or on a
 * server project's T3); otherwise the lid puts it to sleep as usual, so the battery is spared.
 */
import { execFile, spawnSync } from 'node:child_process';

const SUB_BUTTONS = '4f971e89-eebd-4455-a8de-9e59040e7347';
const LIDACTION = '5ca83367-6e45-459f-a27b-476b1d01c936';
const NOTHING = 0;
const SLEEP = 1;
const POLL_MS = 120_000;

export interface LidGuardDeps {
  localRuns(): number;
  remoteRuns(): Promise<number>;
  log(...args: unknown[]): void;
}

function powercfgArgs(value: number): string[][] {
  return [
    ['/setacvalueindex', 'SCHEME_CURRENT', SUB_BUTTONS, LIDACTION, String(value)],
    ['/setdcvalueindex', 'SCHEME_CURRENT', SUB_BUTTONS, LIDACTION, String(value)],
    ['/setactive', 'SCHEME_CURRENT'],
  ];
}

export class LidGuard {
  private awake: boolean | null = null;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(private readonly deps: LidGuardDeps) {}

  start(): void {
    if (process.platform !== 'win32' || this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      let running = this.deps.localRuns();
      if (!running) running = await this.deps.remoteRuns().catch(() => 0);
      this.apply(running > 0);
    } finally {
      this.busy = false;
    }
  }

  private apply(awake: boolean): void {
    if (this.awake === awake) return;
    this.awake = awake;
    this.deps.log(awake ? 'lid: T3 run active – closing the lid keeps the laptop running' : 'lid: no T3 run – closing the lid sleeps');
    const run = (i: number): void => {
      const args = powercfgArgs(awake ? NOTHING : SLEEP)[i];
      if (!args) return;
      execFile('powercfg.exe', args, { windowsHide: true, timeout: 10_000 }, () => run(i + 1));
    };
    run(0);
  }

  /** On quit: back to normal (lid = sleep). */
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (process.platform !== 'win32' || this.awake !== true) return;
    for (const args of powercfgArgs(SLEEP)) spawnSync('powercfg.exe', args, { windowsHide: true, timeout: 5000 });
  }
}
