/**
 * Live ADB screen stream (30–60 FPS) using the official scrcpy-server (Apache-2.0, v5.0.1,
 * shipped in build/). The phone encodes its screen to H.264 with its hardware encoder; we only
 * forward the packets to the renderer, which decodes them with WebCodecs (GPU). Everything runs
 * on this machine and the phone – never on a remote server.
 *
 * Protocol (forward tunnel, video only, send_device_meta=false):
 *   1 dummy byte · u32 codec id ("h264") · then repeated 12-byte headers:
 *     session meta: u32 flags (bit 31 set), u32 width, u32 height  – no payload
 *     media packet: u64 ptsAndFlags (bit 62 config, bit 61 key frame), u32 size, <size> bytes
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const SCRCPY_VERSION = '5.0.1';
const REMOTE_JAR = '/data/local/tmp/wb-scrcpy-server.jar';
const CODEC_H264 = 0x68323634;

export interface AdbStreamPacket {
  /** H.264 Annex-B data; config (SPS/PPS) is already merged into the following key frame. */
  data: Uint8Array;
  key: boolean;
  /** Presentation time in µs. */
  pts: number;
}

export interface AdbStreamEvents {
  onSize: (size: { width: number; height: number }) => void;
  onPacket: (packet: AdbStreamPacket) => void;
  onEnd: (error: string | null) => void;
  log?: (...args: unknown[]) => void;
}

export interface AdbStreamOptions {
  maxSize?: number;
  maxFps?: number;
  bitRate?: number;
}

export function findScrcpyServer(appRoot: string): string | null {
  const p = path.join(appRoot, 'build', `scrcpy-server-v${SCRCPY_VERSION}`);
  return existsSync(p) ? p : null;
}

/** Incremental parser of the scrcpy video socket (exported for tests). */
export class ScrcpyStreamParser {
  private buf: Buffer = Buffer.alloc(0);
  private stage: 'dummy' | 'codec' | 'packets' = 'dummy';
  private pendingConfig: Buffer | null = null;

  constructor(
    private readonly handlers: Pick<AdbStreamEvents, 'onSize' | 'onPacket'> & { onError: (msg: string) => void },
    expectDummyByte = true,
  ) {
    if (!expectDummyByte) this.stage = 'codec';
  }

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.stage === 'dummy') {
        if (this.buf.length < 1) return;
        this.buf = this.buf.subarray(1);
        this.stage = 'codec';
      }
      if (this.stage === 'codec') {
        if (this.buf.length < 4) return;
        const codec = this.buf.readUInt32BE(0);
        this.buf = this.buf.subarray(4);
        if (codec === 0 || codec === 1) {
          this.handlers.onError(codec === 1 ? 'Handy konnte den Video-Encoder nicht starten.' : 'Handy hat den Video-Stream deaktiviert.');
          return;
        }
        if (codec !== CODEC_H264) {
          this.handlers.onError(`Unerwarteter Codec 0x${codec.toString(16)}`);
          return;
        }
        this.stage = 'packets';
      }
      if (this.buf.length < 12) return;
      const hi = this.buf.readUInt32BE(0);
      if (hi & 0x80000000) {
        // session meta: new video size (start, rotation)
        this.handlers.onSize({ width: this.buf.readUInt32BE(4), height: this.buf.readUInt32BE(8) });
        this.buf = this.buf.subarray(12);
        continue;
      }
      const size = this.buf.readUInt32BE(8);
      if (this.buf.length < 12 + size) return;
      const ptsAndFlags = this.buf.readBigUInt64BE(0);
      const payload = Buffer.from(this.buf.subarray(12, 12 + size));
      this.buf = this.buf.subarray(12 + size);
      const config = (ptsAndFlags & (1n << 62n)) !== 0n;
      if (config) {
        this.pendingConfig = payload;
        continue;
      }
      const key = (ptsAndFlags & (1n << 61n)) !== 0n;
      const pts = Number(ptsAndFlags & ((1n << 61n) - 1n));
      let data: Buffer = payload;
      if (this.pendingConfig) {
        data = Buffer.concat([this.pendingConfig, payload]);
        this.pendingConfig = null;
      }
      this.handlers.onPacket({ data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), key, pts });
    }
  }
}

function execAdb(adb: string, args: string[], timeoutMs = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(adb, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim()));
      else resolve(String(stdout));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One running stream. `stop()` tears down socket, server process and the adb forward. */
export class AdbScreenStream {
  private server: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private port = 0;
  private stopped = false;
  private ended = false;

  constructor(
    private readonly adb: string,
    readonly serial: string,
    private readonly jarPath: string,
    private readonly events: AdbStreamEvents,
    private readonly options: AdbStreamOptions = {},
  ) {}

  async start(): Promise<void> {
    const { adb, serial } = this;
    const scid = (Math.floor(Math.random() * 0x7fffffff) >>> 0).toString(16).padStart(8, '0');
    await execAdb(adb, ['-s', serial, 'push', this.jarPath, REMOTE_JAR], 30000);
    if (this.stopped) return;
    const fwd = await execAdb(adb, ['-s', serial, 'forward', 'tcp:0', `localabstract:scrcpy_${scid}`]);
    this.port = Number(fwd.trim());
    if (!this.port) throw new Error(`adb forward lieferte keinen Port: ${fwd}`);
    const args = [
      '-s', serial, 'shell',
      `CLASSPATH=${REMOTE_JAR}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
      `scid=${scid}`, 'log_level=warn', 'tunnel_forward=true', 'audio=false', 'control=false', 'cleanup=true',
      'video_codec=h264', `max_size=${this.options.maxSize ?? 1280}`, `max_fps=${this.options.maxFps ?? 60}`,
      `video_bit_rate=${this.options.bitRate ?? 8_000_000}`, 'send_device_meta=false', 'stay_awake=false',
    ];
    const server = spawn(adb, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.server = server;
    let serverOut = '';
    const collect = (d: Buffer) => {
      serverOut = (serverOut + d.toString()).slice(-2000);
    };
    server.stdout?.on('data', collect);
    server.stderr?.on('data', collect);
    server.once('exit', (code) => {
      if (!this.stopped) this.finish(`scrcpy-server beendet (Code ${code ?? '–'})${serverOut.trim() ? `: ${serverOut.trim().split('\n').slice(-2).join(' ')}` : ''}`);
    });

    // The forward accepts TCP immediately, even before the server listens: a connection that
    // closes without the dummy byte means "not ready yet" → retry.
    const deadline = Date.now() + 10000;
    while (!this.stopped && !this.socket) {
      const sock = await this.tryConnect();
      if (sock) {
        this.socket = sock;
        break;
      }
      if (Date.now() > deadline) throw new Error(`Handy-Stream startet nicht${serverOut.trim() ? `: ${serverOut.trim()}` : ''}`);
      await sleep(150);
    }
  }

  private tryConnect(): Promise<net.Socket | null> {
    return new Promise((resolve) => {
      const sock = net.connect(this.port, '127.0.0.1');
      sock.setNoDelay(true);
      let settled = false;
      const parser = new ScrcpyStreamParser({
        onSize: (s) => this.events.onSize(s),
        onPacket: (p) => this.events.onPacket(p),
        onError: (msg) => this.finish(msg),
      });
      const fail = () => {
        if (settled) return;
        settled = true;
        sock.destroy();
        resolve(null);
      };
      sock.once('error', fail);
      sock.once('close', () => {
        if (!settled) fail();
        else if (!this.stopped) this.finish('Verbindung zum Handy getrennt');
      });
      sock.on('data', (chunk: Buffer) => {
        if (!settled) {
          settled = true;
          resolve(sock);
        }
        parser.push(chunk);
      });
    });
  }

  private finish(error: string | null): void {
    if (this.ended) return;
    this.ended = true;
    this.events.onEnd(error);
    void this.stop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.socket?.destroy();
    this.socket = null;
    if (this.server && this.server.exitCode === null) this.server.kill();
    this.server = null;
    if (this.port) {
      const port = this.port;
      this.port = 0;
      await execAdb(this.adb, ['-s', this.serial, 'forward', '--remove', `tcp:${port}`], 5000).catch(() => undefined);
    }
    if (!this.ended) {
      this.ended = true;
      this.events.onEnd(null);
    }
  }
}
