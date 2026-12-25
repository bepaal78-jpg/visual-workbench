import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AdbDeviceInfo } from '@visual-workbench/core';
import { findWinGetAdbCandidates, normalizeKeyCode, parseAdbDevicesOutput, parseUiAutomatorXml } from '@visual-workbench/mobile-bridge';
import { parseMdnsServices, type MdnsService } from './adbDeploy.js';
import { readApkPackage } from './apkInfo.js';

/**
 * Contract the main process needs from an ADB bridge. Uses `@visual-workbench/mobile-bridge`
 * helpers (WinGet discovery + XML parsing) – no Android Studio required.
 */
export interface AdbClientContract {
  isAvailable(): Promise<boolean>;
  listDevices(): Promise<AdbDeviceInfo[]>;
  captureScreenPng(serial: string): Promise<Buffer>;
  dumpUiTree(serial: string): Promise<string>;
  sendTap(serial: string, x: number, y: number): Promise<void>;
  sendSwipe(serial: string, x1: number, y1: number, x2: number, y2: number, durationMs?: number): Promise<void>;
  sendText(serial: string, text: string): Promise<void>;
  sendKeyEvent(serial: string, keyCode: string): Promise<void>;
  setDarkMode(serial: string, enabled: boolean): Promise<void>;
  setOrientation(serial: string, orientation: 'portrait' | 'landscape'): Promise<void>;
}

function resolveAdbBinary(): string {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const roots = [process.env['ANDROID_HOME'], process.env['ANDROID_SDK_ROOT']].filter(Boolean) as string[];
  if (process.platform === 'win32' && process.env['LOCALAPPDATA']) roots.push(path.join(process.env['LOCALAPPDATA'], 'Android', 'Sdk'));
  // Apps started from the desktop do not get the shell's PATH/ANDROID_HOME.
  if (process.platform === 'darwin') roots.push(path.join(homedir(), 'Library', 'Android', 'sdk'));
  if (process.platform === 'linux') roots.push(path.join(homedir(), 'Android', 'Sdk'));
  for (const root of roots) {
    const candidate = path.join(root, 'platform-tools', exe);
    if (existsSync(candidate)) return candidate;
  }
  const winget = findWinGetAdbCandidates();
  if (winget[0]) return winget[0];
  return exe; // rely on PATH
}

export { parseUiAutomatorXml };

/** Also mDNS names such as `adb-R5C-abc (2)._adb-tls-connect._tcp`; never starts like an option. */
const SERIAL_PATTERN = /^[\w.:[\]][\w.:\-[\]() ]*$/;

function assertSerial(serial: string): void {
  if (!SERIAL_PATTERN.test(serial)) throw new Error(`Ungültige ADB-Seriennummer: ${serial}`);
}

/** Escapes text for `adb shell input text` (spaces → %s, shell metacharacters escaped). */
export function escapeAdbInputText(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\"'`$&|;<>()*?#~!{}[\]^])/g, '\\$1')
    .replace(/%/g, '\\%')
    .replace(/ /g, '%s');
}

const TYPOGRAPHIC: Record<string, string> = {
  '„': '"', '“': '"', '”': '"', '‚': "'", '‘': "'", '’': "'", '–': '-', '—': '-', '…': '...', '\u00a0': ' ',
};

/**
 * Text → arguments for consecutive `input text` calls.
 * `input` drops the WHOLE text on one character its keyboard lacks: accents go as dead key + letter,
 * anything else it cannot type is reported before a single key is sent.
 * A literal "%s" is split over two calls, because `input` reads it as a space.
 */
export function adbInputChunks(text: string): string[] {
  let out = '';
  const unknown = new Set<string>();
  for (const raw of text.normalize('NFC')) {
    const char = TYPOGRAPHIC[raw] ?? raw;
    if (/^[\x20-\x7e\r\n\t]+$/.test(char) || char === 'ß') {
      out += char === '\t' ? ' ' : char;
      continue;
    }
    const accent = /^([A-Za-z])([\u0300-\u0303\u0308])$/.exec(char.normalize('NFD'));
    if (accent) out += accent[2]! + accent[1]!;
    else unknown.add(char);
  }
  if (unknown.size > 0) {
    throw new Error(`Diese Zeichen kann Android per ADB nicht tippen: ${[...unknown].slice(0, 10).join(' ')}`);
  }
  return out.split(/(?<=%)(?=s)/).filter(Boolean).map(escapeAdbInputText);
}

export class AdbCli implements AdbClientContract {
  private bin: string;
  private readonly prefixArgs: string[];
  /** Per serial: details that never change while connected (asked once, not on every refresh). */
  private readonly details = new Map<string, Pick<AdbDeviceInfo, 'androidVersion' | 'screenWidth' | 'screenHeight'>>();

  /** `prefixArgs` lets tests run a scripted fake adb (`new AdbCli(process.execPath, [fakeAdb.js])`). */
  constructor(binary?: string, prefixArgs: string[] = []) {
    this.bin = binary ?? resolveAdbBinary();
    this.prefixArgs = prefixArgs;
  }

  /** adb was installed while the app runs. */
  refreshBinary(): void {
    if (this.prefixArgs.length === 0 && !path.isAbsolute(this.bin)) this.bin = resolveAdbBinary();
  }

  /** The adb executable (for long-running sessions such as the screen stream). */
  get binaryPath(): string {
    return this.bin;
  }

  private run(args: string[], options: { binary?: boolean; timeoutMs?: number } = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile(
        this.bin,
        [...this.prefixArgs, ...args],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: options.timeoutMs ?? 15000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            const timedOut = err.killed && err.signal === 'SIGTERM' && !stderr?.length;
            const detail = timedOut ? 'Das Handy hat nicht rechtzeitig geantwortet – Bildschirm an und verbunden?' : stderr?.toString().trim() || stdout?.toString().trim() || err.message;
            reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'adb wurde nicht gefunden (Android platform-tools installieren oder ANDROID_HOME setzen).' : detail));
            return;
          }
          resolve(stdout);
        },
      );
    });
  }

  private async shell(serial: string, args: string[], timeoutMs?: number): Promise<string> {
    assertSerial(serial);
    return (await this.run(['-s', serial, 'shell', ...args], { timeoutMs })).toString('utf8');
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.run(['version'], { timeoutMs: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async listDevices(): Promise<AdbDeviceInfo[]> {
    const out = (await this.run(['devices', '-l'], { timeoutMs: 8000 })).toString('utf8');
    const devices = parseAdbDevicesOutput(out);
    await Promise.all(
      devices
        .filter((info) => info.state === 'device')
        .map(async (info) => {
          let d = this.details.get(info.serial);
          if (!d) {
            try {
              // One shell round trip for both values.
              const raw = await this.shell(info.serial, ['getprop ro.build.version.release; wm size'], 5000);
              const [ver = ''] = raw.split(/\r?\n/);
              const size = raw.match(/(\d+)x(\d+)\s*$/m);
              d = { androidVersion: ver.trim() || undefined, ...(size ? { screenWidth: Number(size[1]), screenHeight: Number(size[2]) } : {}) };
              this.details.set(info.serial, d);
            } catch {
              /* details are best effort */
            }
          }
          if (d) Object.assign(info, d);
        }),
    );
    const live = new Set(devices.map((d) => d.serial));
    for (const k of this.details.keys()) if (!live.has(k)) this.details.delete(k);
    return dedupeWirelessDevices(devices);
  }

  async captureScreenPng(serial: string): Promise<Buffer> {
    assertSerial(serial);
    const png = await this.run(['-s', serial, 'exec-out', 'screencap', '-p'], { timeoutMs: 20000 });
    if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('ADB screencap lieferte kein PNG');
    return png;
  }

  async dumpUiTree(serial: string): Promise<string> {
    assertSerial(serial);
    const out = (await this.run(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], { timeoutMs: 20000 })).toString('utf8');
    const end = out.lastIndexOf('</hierarchy>');
    const start = out.indexOf('<?xml') >= 0 ? out.indexOf('<?xml') : out.indexOf('<hierarchy');
    if (start < 0 || end < 0) throw new Error('uiautomator dump fehlgeschlagen');
    return out.slice(start, end + '</hierarchy>'.length);
  }

  async sendTap(serial: string, x: number, y: number): Promise<void> {
    await this.shell(serial, ['input', 'tap', String(Math.round(x)), String(Math.round(y))]);
  }

  async sendSwipe(serial: string, x1: number, y1: number, x2: number, y2: number, durationMs = 300): Promise<void> {
    await this.shell(serial, ['input', 'swipe', ...[x1, y1, x2, y2, durationMs].map((n) => String(Math.round(n)))]);
  }

  async sendText(serial: string, text: string): Promise<void> {
    for (const chunk of adbInputChunks(text)) await this.shell(serial, ['input', 'text', chunk]);
  }

  async sendKeyEvent(serial: string, keyCode: string): Promise<void> {
    const normalized = normalizeKeyCode(keyCode);
    if (!normalized) throw new Error(`Ungültiger Keycode: ${keyCode}`);
    await this.shell(serial, ['input', 'keyevent', normalized]);
  }

  async setDarkMode(serial: string, enabled: boolean): Promise<void> {
    await this.shell(serial, ['cmd', 'uimode', 'night', enabled ? 'yes' : 'no']);
  }

  async setOrientation(serial: string, orientation: 'portrait' | 'landscape'): Promise<void> {
    await this.shell(serial, ['settings', 'put', 'system', 'accelerometer_rotation', '0']);
    await this.shell(serial, ['settings', 'put', 'system', 'user_rotation', orientation === 'portrait' ? '0' : '1']);
  }

  async isDarkMode(serial: string): Promise<boolean> {
    return /yes/i.test(await this.shell(serial, ['cmd', 'uimode', 'night']));
  }

  /** Makes a PC port reachable as localhost:<port> on the phone (works over USB and WLAN debugging). */
  async reverse(serial: string, port: number): Promise<void> {
    assertSerial(serial);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Ungültiger Port: ${port}`);
    await this.run(['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], { timeoutMs: 10000 });
  }

  /** Opens a URL in the phone's default browser. */
  async openUrl(serial: string, url: string): Promise<void> {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`Nur http(s)-URLs: ${url}`);
    // `adb shell` joins args into one device-side command line → quote the URL for the phone's sh.
    const quoted = `'${u.toString().replace(/'/g, "'\\''")}'`;
    const out = await this.shell(serial, ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', quoted], 15000);
    if (/Error:|Exception/i.test(out)) throw new Error(out.trim());
  }

  /** Installs (or updates) an APK. -r keeps app data, -t allows debug/test-only builds. */
  async install(serial: string, apkPath: string): Promise<string> {
    assertSerial(serial);
    const out = (await this.run(['-s', serial, 'install', '-r', '-t', apkPath], { timeoutMs: 240000 })).toString('utf8');
    if (!/Success/.test(out)) throw new Error(out.trim() || 'adb install ohne „Success“');
    return out.trim();
  }

  async listPackages(serial: string): Promise<string> {
    return this.shell(serial, ['pm', 'list', 'packages', '-3'], 15000);
  }

  /** Starts an installed app via its launcher activity. */
  async launchPackage(serial: string, pkg: string): Promise<void> {
    if (!/^[\w.]+$/.test(pkg)) throw new Error(`Ungültiger Paketname: ${pkg}`);
    // Not via monkey: it turns auto-rotate on. Only when Android names no single start activity.
    const resolved = await this.shell(
      serial,
      ['cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', pkg],
      15000,
    ).catch(() => '');
    const activity = resolved.split(/\r?\n/).find((l) => l.startsWith(`${pkg}/`))?.trim();
    if (activity && /^[\w.]+\/[\w.$]+$/.test(activity)) {
      const started = await this.shell(
        serial,
        ['am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-n', `'${activity}'`],
        15000,
      );
      if (/Error:|Exception/i.test(started)) throw new Error(started.trim());
      return;
    }
    const missing = `App ${pkg} ist auf dem Handy nicht installiert oder hat keinen Startbildschirm`;
    const out = await this.shell(serial, ['monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], 15000).catch((err: unknown) => {
      const text = err instanceof Error ? err.message : String(err);
      throw new Error(/No activities found|monkey aborted|args: \[/i.test(text) ? missing : text);
    });
    if (/No activities found|monkey aborted/i.test(out)) throw new Error(missing);
  }

  /** WLAN debugging: `adb pair` (Android 11+, 6-digit code or QR password). */
  async pair(address: string, code: string, allowQrPassword = false): Promise<string> {
    if (allowQrPassword) {
      if (!code || code.length < 4 || /[\r\n]/.test(code)) throw new Error('Ungültiges QR-Kopplungspasswort');
    } else if (!/^\d{6}$/.test(code)) {
      throw new Error('Kopplungscode muss 6 Ziffern haben');
    }
    const out = (await this.run(['pair', address, code], { timeoutMs: 20000 })).toString('utf8').trim();
    if (!/Successfully paired/i.test(out)) throw new Error(out || 'Kopplung fehlgeschlagen');
    return out;
  }

  /**
   * Calls `onChange` whenever a phone appears, disappears or changes state (USB plugged, WLAN lost,
   * "authorize" tapped) – one sleeping `adb track-devices` process instead of polling. Restarts itself.
   */
  trackDevices(onChange: () => void, log: (...a: unknown[]) => void = () => undefined): () => void {
    let child: ChildProcess | null = null;
    let stopped = false;
    let retry: NodeJS.Timeout | null = null;
    let debounce: NodeJS.Timeout | null = null;
    let failures = 0;
    const fire = (): void => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        if (!stopped) onChange();
      }, 250);
    };
    const start = (): void => {
      if (stopped) return;
      let c: ChildProcess;
      try {
        c = spawn(this.bin, [...this.prefixArgs, 'track-devices'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (err) {
        log('adb track-devices failed:', (err as Error).message);
        return;
      }
      child = c;
      const startedAt = Date.now();
      c.stdout?.on('data', () => {
        failures = 0;
        fire();
      });
      c.on('error', () => undefined);
      c.on('exit', () => {
        if (child === c) child = null;
        if (stopped) return;
        // adb server restarted / killed: reconnect, slower if it keeps failing (adb missing).
        if (Date.now() - startedAt < 5000) failures++;
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
        retry = setTimeout(start, delay);
        fire();
      });
    };
    start();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      if (debounce) clearTimeout(debounce);
      if (child && child.exitCode === null) child.kill();
      child = null;
    };
  }

  /** Discovers Android 11+ wireless debugging pairing/connect services over mDNS. */
  async mdnsServices(): Promise<MdnsService[]> {
    try {
      const out = (await this.run(['mdns', 'services'], { timeoutMs: 6000 })).toString('utf8');
      return parseMdnsServices(out);
    } catch {
      return [];
    }
  }

  async connect(address: string): Promise<string> {
    const out = (await this.run(['connect', address], { timeoutMs: 8000 })).toString('utf8').trim();
    if (!/connected to/i.test(out) || /cannot|failed|unable/i.test(out)) throw new Error(out || 'Verbindung fehlgeschlagen');
    return out;
  }

  async disconnect(address: string): Promise<void> {
    await this.run(['disconnect', address], { timeoutMs: 8000 });
  }

  /** Package name of an APK: read from the file, else via aapt/aapt2 from the Android SDK. */
  apkPackageName(apkPath: string): Promise<string | null> {
    const direct = readApkPackage(apkPath);
    if (direct) return Promise.resolve(direct);
    const sdk = [process.env['ANDROID_HOME'], process.env['ANDROID_SDK_ROOT'], process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'], 'Android', 'Sdk')]
      .filter(Boolean) as string[];
    const exe = process.platform === 'win32' ? '.exe' : '';
    for (const root of sdk) {
      const bt = path.join(root, 'build-tools');
      let versions: string[] = [];
      try {
        versions = readdirSync(bt).sort().reverse();
      } catch {
        continue;
      }
      for (const v of versions) {
        for (const tool of ['aapt2', 'aapt']) {
          const bin = path.join(bt, v, tool + exe);
          if (!existsSync(bin)) continue;
          return new Promise((resolve) => {
            execFile(bin, ['dump', 'badging', apkPath], { timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
              resolve(err ? null : (String(stdout).match(/^package: name='([^']+)'/m)?.[1] ?? null));
            });
          });
        }
      }
    }
    return Promise.resolve(null);
  }

  async getOrientation(serial: string): Promise<'portrait' | 'landscape'> {
    const out = await this.shell(serial, ['settings', 'get', 'system', 'user_rotation']);
    return ['1', '3'].includes(out.trim()) ? 'landscape' : 'portrait';
  }
}

/**
 * WLAN debugging often lists one phone twice: the mDNS name (`adb-<serialno>-xyz._adb-tls-connect._tcp`)
 * and `IP:port` after a manual `adb connect`. Keep the IP:port entry when both point to that phone.
 */
export function dedupeWirelessDevices(devices: AdbDeviceInfo[]): AdbDeviceInfo[] {
  const ipEntries = devices.filter((d) => /^[\d.]+:\d+$|^\[[0-9a-f:]+\]:\d+$/i.test(d.serial));
  return devices.filter((d) => {
    const m = d.serial.match(/^adb-([A-Za-z0-9]+)-[^.]*\._adb-tls-connect\._tcp\.?$/);
    if (!m) return true;
    // Same model, Android version and screen → the IP:port entry is that phone.
    return !ipEntries.some(
      (ip) => ip.state === d.state && ip.model === d.model && ip.androidVersion === d.androidVersion && ip.screenWidth === d.screenWidth,
    );
  });
}

/** Reads width/height from a PNG header. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length >= 24 && png.readUInt32BE(0) === 0x89504e47) {
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}
