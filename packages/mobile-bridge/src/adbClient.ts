import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AdbDeviceInfo, DomInspectContext } from '@visual-workbench/core';
import {
  escapeInputText,
  normalizeKeyCode,
  parseAdbDevicesOutput,
  parseUiAutomatorXml,
  parseWmSizeOutput,
} from './adbParser.js';

export interface ExecResult {
  /** Process exit code, or null if the process could not be started / timed out. */
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  /** Spawn-level error code such as ENOENT, if any. */
  errorCode?: string;
}

export type ExecFn = (file: string, args: string[], timeoutMs: number) => Promise<ExecResult>;

export interface AdbCommandResult {
  ok: boolean;
  message: string;
}

export interface AdbScreenshotResult {
  ok: boolean;
  png: Buffer;
  error?: string;
}

export interface AdbClientOptions {
  /** Explicit adb path (skips discovery). */
  adbPath?: string;
  /** Injectable executor (for tests). */
  exec?: ExecFn;
  /** Default per-command timeout in ms. */
  timeoutMs?: number;
  /** Override %LOCALAPPDATA% (for tests). */
  localAppData?: string;
}

export const ADB_MISSING_MESSAGE =
  'adb was not found. Install Android platform-tools (e.g. `winget install Google.PlatformTools`) or add adb to PATH.';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const defaultExec: ExecFn = (file, args, timeoutMs) =>
  new Promise<ExecResult>((resolve) => {
    try {
      execFile(
        file,
        args,
        { encoding: 'buffer', timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''));
          const err = Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr ?? ''));
          if (!error) {
            resolve({ code: 0, stdout: out, stderr: err });
            return;
          }
          const e = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
          resolve({
            code: typeof e.code === 'number' ? e.code : null,
            stdout: out,
            stderr: err,
            errorCode: typeof e.code === 'string' ? e.code : e.killed ? 'ETIMEDOUT' : 'EUNKNOWN',
          });
        },
      );
    } catch (error) {
      resolve({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(error instanceof Error ? error.message : String(error)),
        errorCode: 'ESPAWN',
      });
    }
  });

/** Candidate WinGet `adb.exe` paths (Google.PlatformTools*), best effort. */
export function findWinGetAdbCandidates(localAppData: string | undefined = process.env['LOCALAPPDATA']): string[] {
  if (!localAppData) return [];
  const packagesDir = join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  try {
    return readdirSync(packagesDir)
      .filter((name) => name.startsWith('Google.PlatformTools'))
      .map((name) => join(packagesDir, name, 'platform-tools', 'adb.exe'))
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
}

function text(buf: Buffer): string {
  return buf.toString('utf8');
}

/** Lightweight pure-Node adb bridge. No method throws; failures are returned as values. */
export class AdbClient {
  private readonly exec: ExecFn;
  private readonly timeoutMs: number;
  private readonly explicitPath?: string;
  private readonly localAppData?: string;
  private resolved: Promise<string | null> | null = null;

  constructor(options: AdbClientOptions = {}) {
    this.exec = options.exec ?? defaultExec;
    this.timeoutMs = options.timeoutMs ?? 15000;
    if (options.adbPath !== undefined) this.explicitPath = options.adbPath;
    if (options.localAppData !== undefined) this.localAppData = options.localAppData;
  }

  /** Locate adb (explicit path, ADB_PATH, PATH, WinGet, ANDROID_HOME). Cached. */
  resolveAdbPath(): Promise<string | null> {
    if (!this.resolved) {
      this.resolved = this.discover();
    }
    return this.resolved;
  }

  /** Forget the cached adb path (e.g. after the user installed platform-tools). */
  resetCache(): void {
    this.resolved = null;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.resolveAdbPath()) !== null;
  }

  private async discover(): Promise<string | null> {
    const candidates: string[] = [];
    if (this.explicitPath) candidates.push(this.explicitPath);
    const envPath = process.env['ADB_PATH'];
    if (envPath) candidates.push(envPath);
    candidates.push('adb');
    candidates.push(...findWinGetAdbCandidates(this.localAppData ?? process.env['LOCALAPPDATA']));
    for (const root of [process.env['ANDROID_HOME'], process.env['ANDROID_SDK_ROOT']]) {
      if (root) candidates.push(join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'));
    }
    for (const candidate of candidates) {
      const res = await this.exec(candidate, ['version'], 5000);
      if (res.code === 0) return candidate;
    }
    return null;
  }

  private async run(args: string[], timeoutMs = this.timeoutMs): Promise<ExecResult & { missing: boolean }> {
    const adb = await this.resolveAdbPath();
    if (!adb) {
      return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.from(ADB_MISSING_MESSAGE), missing: true };
    }
    const res = await this.exec(adb, args, timeoutMs);
    return { ...res, missing: false };
  }

  private failure(res: ExecResult & { missing: boolean }, fallback: string): string {
    if (res.missing) return ADB_MISSING_MESSAGE;
    if (res.errorCode === 'ETIMEDOUT') return `${fallback}: adb command timed out`;
    const detail = (text(res.stderr).trim() || text(res.stdout).trim()).split(/\r?\n/)[0] ?? '';
    return detail ? `${fallback}: ${detail}` : fallback;
  }

  private async shell(serial: string, args: string[], label: string): Promise<AdbCommandResult> {
    const res = await this.run(['-s', serial, 'shell', ...args]);
    if (res.code === 0) return { ok: true, message: text(res.stdout).trim() || 'ok' };
    return { ok: false, message: this.failure(res, label) };
  }

  async listDevices(): Promise<AdbDeviceInfo[]> {
    const res = await this.run(['devices', '-l']);
    if (res.code !== 0) return [];
    const devices = parseAdbDevicesOutput(text(res.stdout));
    return Promise.all(
      devices.map(async (device) => {
        if (device.state !== 'device') return device;
        const [version, size] = await Promise.all([
          this.shell(device.serial, ['getprop', 'ro.build.version.release'], 'getprop'),
          this.getScreenSize(device.serial),
        ]);
        const enriched: AdbDeviceInfo = { ...device };
        if (version.ok && version.message !== 'ok') enriched.androidVersion = version.message;
        if (size) {
          enriched.screenWidth = size.width;
          enriched.screenHeight = size.height;
        }
        return enriched;
      }),
    );
  }

  async getScreenSize(serial: string): Promise<{ width: number; height: number } | null> {
    const res = await this.run(['-s', serial, 'shell', 'wm', 'size']);
    if (res.code !== 0) return null;
    return parseWmSizeOutput(text(res.stdout));
  }

  /** Never throws. `ok:false` results carry an empty buffer and an error message. */
  async captureScreenPngResult(serial: string): Promise<AdbScreenshotResult> {
    const res = await this.run(['-s', serial, 'exec-out', 'screencap', '-p'], 30000);
    if (res.code !== 0) {
      return { ok: false, png: Buffer.alloc(0), error: this.failure(res, 'Screenshot failed') };
    }
    // Some old adb versions mangle line endings (CRLF); repair if the signature is off.
    let png = res.stdout;
    if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) {
      const fixed = Buffer.from(png.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
      if (fixed.subarray(0, 8).equals(PNG_SIGNATURE)) png = fixed;
      else return { ok: false, png: Buffer.alloc(0), error: 'Screenshot failed: device returned invalid PNG data' };
    }
    return { ok: true, png };
  }

  /** Returns the PNG, or an empty Buffer on failure (use captureScreenPngResult for the error). */
  async captureScreenPng(serial: string): Promise<Buffer> {
    return (await this.captureScreenPngResult(serial)).png;
  }

  async dumpUiTree(serial: string): Promise<DomInspectContext[]> {
    const remote = '/sdcard/t3wb_window_dump.xml';
    const dump = await this.run(['-s', serial, 'shell', 'uiautomator', 'dump', remote], 20000);
    if (dump.code !== 0) return [];
    const cat = await this.run(['-s', serial, 'exec-out', 'cat', remote]);
    if (cat.code !== 0) return [];
    return parseUiAutomatorXml(text(cat.stdout), { onlyUseful: true });
  }

  sendTap(serial: string, x: number, y: number): Promise<AdbCommandResult> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return Promise.resolve({ ok: false, message: 'Tap coordinates must be finite numbers' });
    }
    return this.shell(serial, ['input', 'tap', String(Math.round(x)), String(Math.round(y))], 'Tap failed');
  }

  sendSwipe(serial: string, x1: number, y1: number, x2: number, y2: number, durationMs = 300): Promise<AdbCommandResult> {
    if (![x1, y1, x2, y2, durationMs].every(Number.isFinite)) {
      return Promise.resolve({ ok: false, message: 'Swipe coordinates must be finite numbers' });
    }
    const args = [x1, y1, x2, y2, Math.max(1, Math.round(durationMs))].map((n) => String(Math.round(n)));
    return this.shell(serial, ['input', 'swipe', ...args], 'Swipe failed');
  }

  sendText(serial: string, value: string): Promise<AdbCommandResult> {
    // `adb shell input text` only supports printable ASCII.
    if (!/^[\x20-\x7e]*$/.test(value)) {
      return Promise.resolve({ ok: false, message: 'Text input via adb only supports printable ASCII characters' });
    }
    if (value.length === 0) return Promise.resolve({ ok: true, message: 'ok' });
    return this.shell(serial, ['input', 'text', escapeInputText(value)], 'Text input failed');
  }

  sendKeyEvent(serial: string, keyCode: string | number): Promise<AdbCommandResult> {
    const normalized = normalizeKeyCode(keyCode);
    if (!normalized) {
      return Promise.resolve({ ok: false, message: `Invalid key code: ${String(keyCode)}` });
    }
    return this.shell(serial, ['input', 'keyevent', normalized], 'Key event failed');
  }

  setDarkMode(serial: string, dark: boolean): Promise<AdbCommandResult> {
    return this.shell(serial, ['cmd', 'uimode', 'night', dark ? 'yes' : 'no'], 'Setting dark mode failed');
  }

  async setOrientation(serial: string, landscape: boolean): Promise<AdbCommandResult> {
    const lock = await this.shell(serial, ['settings', 'put', 'system', 'accelerometer_rotation', '0'], 'Rotation lock failed');
    if (!lock.ok) return lock;
    return this.shell(serial, ['settings', 'put', 'system', 'user_rotation', landscape ? '1' : '0'], 'Rotation failed');
  }
}
