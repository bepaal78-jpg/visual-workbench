import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildToolId, BuildToolInfo, BuildToolsStatus } from '@visual-workbench/core';

/**
 * Everything needed to build Android apps on this PC (Java, Android SDK/NDK, Rust, Flutter …), found
 * where it already is or installed with one click into a folder of the Workbench. No admin rights, no
 * change to PATH or other system settings (exception: Windows' developer mode, which Windows itself asks for).
 */

export interface AppNeeds {
  kind: 'tauri' | 'flutter' | 'gradle' | null;
  /** Android API level the app is compiled with. */
  compileSdk: number;
  /** The Rust side compiles OpenSSL itself (needs perl + make). */
  openssl: boolean;
}

interface Download {
  url: string;
  hash: string;
  algo: 'sha256';
  mb: number;
}

const DEFAULT_COMPILE_SDK = 36;
const BUILD_TOOLS = '35.0.0';
const NDK = '28.2.13676358';

// Fixed versions with their checksums: what was tested is what gets installed.
const DOWNLOADS = {
  jdk: { url: 'https://aka.ms/download-jdk/microsoft-jdk-21.0.13.1-1-windows-x64.zip', hash: '206e1fff36e6651cf3317901f185b66e755b4a4cbac916260b3595444deb5452', algo: 'sha256', mb: 193 },
  cmdline: { url: 'https://dl.google.com/android/repository/commandlinetools-win-17093898_latest.zip', hash: '38b020bc7228564ced7ca5657410569f2528e1a64d4987d9a3eb5ca19c2fdf4a', algo: 'sha256', mb: 142 },
  node: { url: 'https://nodejs.org/dist/v26.15.1/node-v26.15.1-win-x64.zip', hash: 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e', algo: 'sha256', mb: 36 },
  rustup: { url: 'https://static.rust-lang.org/rustup/archive/1.29.4/x86_64-pc-windows-gnu/rustup-init.exe', hash: '3363f8d4543cb7fc4fccd01acfd3cab48d17d6c2243e4fd8e8cc82db71ad5def', algo: 'sha256', mb: 12 },
  msys: { url: 'https://github.com/msys2/msys2-installer/releases/download/2026-12-16/msys2-base-x86_64-20261216.sfx.exe', hash: 'a05733f07e50a41649316ed7d850f50ecaf1750b2a1bfba3fd31f9d9dfe41024', algo: 'sha256', mb: 42 },
  git: { url: 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip', hash: 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28', algo: 'sha256', mb: 50 },
  flutter: { url: 'https://storage.googleapis.com/flutter_infra_release/releases/stable/windows/flutter_windows_3.50.4-stable.zip', hash: 'e0a7cffff696d6ecb906d4d67b1366a2b35889927f833c47aa994266693bece2', algo: 'sha256', mb: 1100 },
} satisfies Record<string, Download>;

const LABELS: Record<BuildToolId, { label: string; mb: number }> = {
  devmode: { label: 'Windows-Entwicklermodus', mb: 0 },
  jdk: { label: 'Java (OpenJDK 21)', mb: DOWNLOADS.jdk.mb },
  sdk: { label: 'Android SDK', mb: 340 },
  ndk: { label: 'Android NDK', mb: 714 },
  node: { label: 'Node.js', mb: DOWNLOADS.node.mb },
  rust: { label: 'Rust', mb: 390 },
  openssl: { label: 'Perl & make (für OpenSSL)', mb: 20 },
  git: { label: 'Git', mb: DOWNLOADS.git.mb },
  flutter: { label: 'Flutter', mb: DOWNLOADS.flutter.mb },
};

/** The NDK breaks in folders with spaces or umlauts (user names!): then a short folder on the system drive. */
export function defaultToolsDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path.join(os.homedir(), '.visual-workbench');
  const local = env['LOCALAPPDATA'] ?? '';
  if (local && /^[\x21-\x7e]+$/.test(local)) return path.win32.join(local, 'VWB');
  return path.win32.join(`${env['SystemDrive'] ?? 'C:'}\\`, 'VisualWorkbench');
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
const byVersionDesc = (a: string, b: string): number => b.localeCompare(a, 'en', { numeric: true });

export function neededTools(needs: AppNeeds, platform: NodeJS.Platform = process.platform): BuildToolId[] {
  const out: BuildToolId[] = ['jdk', 'sdk'];
  if (needs.kind === 'tauri') {
    if (platform === 'win32') out.unshift('devmode');
    out.push('ndk', 'node', 'rust');
    if (needs.openssl && platform === 'win32') out.push('openssl');
  }
  if (needs.kind === 'flutter') out.push('git', 'flutter');
  return out;
}

/** Reads from the project what its Android build needs. `dir` = Gradle/Flutter folder or the Tauri project root. */
export function readNeeds(kind: AppNeeds['kind'], dir: string | null): AppNeeds {
  const needs: AppNeeds = { kind, compileSdk: DEFAULT_COMPILE_SDK, openssl: false };
  if (!dir) return needs;
  const read = (f: string): string => {
    try {
      return readFileSync(path.join(dir, f), 'utf8');
    } catch {
      return '';
    }
  };
  const base = kind === 'tauri' ? 'src-tauri/gen/android/' : kind === 'flutter' ? 'android/' : '';
  const gradle = read(`${base}app/build.gradle.kts`) || read(`${base}app/build.gradle`);
  const m = /compileSdk(?:Version)?\s*(?:=\s*|\(\s*|\s)(\d{2,3})/.exec(gradle);
  if (m) needs.compileSdk = Number(m[1]);
  if (kind === 'tauri') needs.openssl = /name = "openssl-src"/.test(read('src-tauri/Cargo.lock') || read('Cargo.lock'));
  return needs;
}

export interface FoundTools {
  jdk: string | null;
  sdk: string | null;
  ndk: string | null;
  /** Folder with node(.exe) and npm. */
  node: string | null;
  /** Rust: folder with cargo; `own` = our toolchain with its own homes. */
  rust: { bin: string; own: boolean } | null;
  msys: string | null;
  /** Folder with git(.exe). */
  git: string | null;
  /** Folder with flutter(.bat). */
  flutter: string | null;
  devmode: boolean;
}

export class BuildTools {
  private status: BuildToolsStatus = { supported: process.platform === 'win32' && process.arch === 'x64', running: false, tools: [], missing: [], missingMb: 0 };
  private job: Promise<BuildToolsStatus> | null = null;
  private abort: AbortController | null = null;
  private needs: AppNeeds = { kind: null, compileSdk: DEFAULT_COMPILE_SDK, openssl: false };
  private linkOk: boolean | null = null;

  constructor(
    private readonly deps: {
      dir?: string;
      env?: NodeJS.ProcessEnv;
      platform?: NodeJS.Platform;
      onStatus: (s: BuildToolsStatus) => void;
      log: (msg: string) => void;
      /** Ignore tools of the PC, use only our own (tests). */
      onlyOwn?: boolean;
    },
  ) {}

  get dir(): string {
    return this.deps.dir ?? defaultToolsDir(this.env, this.platform);
  }
  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }
  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }
  private get win(): boolean {
    return this.platform === 'win32';
  }
  private exe(name: string, ext = '.exe'): string {
    return this.win ? `${name}${ext}` : name;
  }

  private binutils(file = ''): string {
    return path.join(this.dir, 'msys64', 'mingw64', 'bin', file);
  }

  private onPath(file: string): string | null {
    const raw = this.env['PATH'] ?? this.env['Path'] ?? '';
    for (const d of raw.split(this.win ? ';' : ':')) {
      const dir = d.replace(/^"|"$/g, '');
      if (dir && existsSync(path.join(dir, file))) return dir;
    }
    return null;
  }

  // ------------------------------------------------------------------ detect

  private jdkMajor(home: string): number {
    try {
      const v = /JAVA_VERSION="(\d+)/.exec(readFileSync(path.join(home, 'release'), 'utf8'));
      return v ? Number(v[1]) : 0;
    } catch {
      return 0;
    }
  }

  private findJdk(): string | null {
    const pf = this.env['ProgramFiles'] ?? 'C:\\Program Files';
    const local = this.env['LOCALAPPDATA'] ?? '';
    const cands: string[] = [path.join(this.dir, 'jdk')];
    if (!this.deps.onlyOwn) {
      if (this.env['JAVA_HOME']) cands.push(this.env['JAVA_HOME']);
      if (this.win) {
        cands.push(path.join(pf, 'Android', 'Android Studio', 'jbr'));
        if (local) cands.push(path.join(local, 'Programs', 'Android Studio', 'jbr'));
        for (const v of ['Microsoft', 'Java', 'Eclipse Adoptium', 'Zulu', 'Amazon Corretto', 'BellSoft']) for (const d of list(path.join(pf, v)).sort(byVersionDesc)) cands.push(path.join(pf, v, d));
      } else if (this.platform === 'darwin') {
        cands.push('/Applications/Android Studio.app/Contents/jbr/Contents/Home');
        for (const d of list('/Library/Java/JavaVirtualMachines')) cands.push(`/Library/Java/JavaVirtualMachines/${d}/Contents/Home`);
      } else for (const d of list('/usr/lib/jvm').sort(byVersionDesc)) cands.push(`/usr/lib/jvm/${d}`);
    }
    // Android's Gradle plugin needs 17+; Gradle 8 does not run on anything newer than 24.
    return (
      cands.find((h) => {
        const major = this.jdkMajor(h);
        return major >= 17 && major <= 24 && existsSync(path.join(h, 'bin', this.exe('javac')));
      }) ?? null
    );
  }

  private sdkRoots(): string[] {
    const own = path.join(this.dir, 'sdk');
    if (this.deps.onlyOwn) return [own];
    const roots = [this.env['ANDROID_HOME'], this.env['ANDROID_SDK_ROOT']];
    if (this.win && this.env['LOCALAPPDATA']) roots.push(path.join(this.env['LOCALAPPDATA'], 'Android', 'Sdk'));
    if (this.platform === 'darwin') roots.push(path.join(os.homedir(), 'Library', 'Android', 'sdk'));
    if (this.platform === 'linux') roots.push(path.join(os.homedir(), 'Android', 'Sdk'));
    return [...roots.filter((r): r is string => !!r), own];
  }

  private sdkReady(root: string, needs: AppNeeds): boolean {
    return (
      existsSync(path.join(root, 'platform-tools', this.exe('adb'))) &&
      existsSync(path.join(root, 'platforms', `android-${needs.compileSdk}`, 'android.jar')) &&
      list(path.join(root, 'build-tools')).length > 0 &&
      list(path.join(root, 'licenses')).length > 0
    );
  }

  private findNdk(sdk: string | null): string | null {
    for (const root of [this.deps.onlyOwn ? undefined : (this.env['NDK_HOME'] ?? this.env['ANDROID_NDK_HOME'])]) if (root && existsSync(path.join(root, 'source.properties'))) return root;
    if (!sdk) return null;
    const v = list(path.join(sdk, 'ndk'))
      .filter((d) => existsSync(path.join(sdk, 'ndk', d, 'source.properties')))
      .sort(byVersionDesc);
    return v.length ? path.join(sdk, 'ndk', v.includes(NDK) ? NDK : v[0]!) : null;
  }

  private findRust(): FoundTools['rust'] {
    const own = path.join(this.dir, 'rust', 'cargo', 'bin');
    if (existsSync(path.join(own, this.exe('cargo'))) && list(path.join(this.dir, 'rust', 'rustup', 'toolchains')).length > 0 && (!this.win || existsSync(this.binutils('dlltool.exe')))) return { bin: own, own: true };
    if (this.deps.onlyOwn) return null;
    const home = path.join(this.env['CARGO_HOME'] ?? path.join(this.env['USERPROFILE'] ?? os.homedir(), '.cargo'), 'bin');
    const bin = existsSync(path.join(home, this.exe('cargo'))) ? home : this.onPath(this.exe('cargo'));
    if (!bin || !existsSync(path.join(bin, this.exe('rustup')))) return null;
    // Windows' usual toolchain needs the Visual Studio linker: without it only ours works.
    if (this.win) {
      const vs = [this.env['ProgramFiles(x86)'], this.env['ProgramFiles']].filter((p): p is string => !!p);
      const linker = vs.some((p) =>
        ['2026', '2022', '2019', '18'].some((y) => list(path.join(p, 'Microsoft Visual Studio', y)).some((ed) => list(path.join(p, 'Microsoft Visual Studio', y, ed, 'VC', 'Tools', 'MSVC')).length > 0)),
      );
      if (!linker) return null;
    }
    return { bin, own: false };
  }

  /** Tauri links the built library into the Android project; Windows allows that only in developer mode. */
  private canSymlink(): boolean {
    if (!this.win || this.linkOk) return true;
    const t = mkdtempSync(path.join(os.tmpdir(), 'wb-link-'));
    try {
      writeFileSync(path.join(t, 'a'), '');
      symlinkSync(path.join(t, 'a'), path.join(t, 'b'), 'file');
      this.linkOk = true;
    } catch {
      this.linkOk = false;
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
    return this.linkOk;
  }

  find(needs: AppNeeds = this.needs): FoundTools {
    const roots = this.sdkRoots();
    const sdk = roots.find((r) => this.sdkReady(r, needs)) ?? null;
    const ownNode = path.join(this.dir, 'node');
    const ownGit = path.join(this.dir, 'git', 'cmd');
    const ownFlutter = path.join(this.dir, 'flutter', 'bin');
    const ext = this.deps.onlyOwn ? () => null : (f: string) => this.onPath(f);
    return {
      jdk: this.findJdk(),
      sdk,
      ndk: this.findNdk(sdk),
      node: existsSync(path.join(ownNode, this.exe('node'))) ? ownNode : ext(this.exe('npm', '.cmd')),
      rust: this.findRust(),
      msys: existsSync(path.join(this.dir, 'msys64', 'usr', 'bin', 'perl.exe')) && existsSync(path.join(this.dir, 'msys64', 'usr', 'bin', 'make.exe')) ? path.join(this.dir, 'msys64', 'usr', 'bin') : null,
      git: existsSync(path.join(ownGit, this.exe('git'))) ? ownGit : ext(this.exe('git')),
      flutter: existsSync(path.join(ownFlutter, this.exe('flutter', '.bat'))) ? ownFlutter : ext(this.exe('flutter', '.bat')),
      devmode: this.canSymlink(),
    };
  }

  private has(id: BuildToolId, f: FoundTools): boolean {
    return id === 'openssl' ? f.msys !== null : id === 'devmode' ? f.devmode : f[id] !== null;
  }

  /** Looks what is there for this app; without an app: the basics every Android app needs. */
  check(needs?: AppNeeds): BuildToolsStatus {
    if (needs && !this.job) this.needs = needs;
    const found = this.find();
    const tools: BuildToolInfo[] = neededTools(this.needs, this.platform).map((id) => ({ id, label: LABELS[id].label, mb: LABELS[id].mb, ok: this.has(id, found) }));
    const missing = tools.filter((t) => !t.ok);
    return this.set({ tools, missing: missing.map((t) => t.id), missingMb: missing.reduce((n, t) => n + t.mb, 0) });
  }

  /** Names of the missing tools for an app (without touching what is shown elsewhere). */
  missingFor(needs: AppNeeds): string[] {
    const found = this.find(needs);
    return neededTools(needs, this.platform)
      .filter((id) => !this.has(id, found))
      .map((id) => LABELS[id].label);
  }

  /** Our own SDK, when it is the one in use: other parts (adb, dev server) look at ANDROID_HOME. */
  get ownSdk(): string | null {
    const own = path.join(this.dir, 'sdk');
    return existsSync(path.join(own, 'platform-tools', this.exe('adb'))) ? own : null;
  }

  getStatus(): BuildToolsStatus {
    return { ...this.status };
  }

  private set(patch: Partial<BuildToolsStatus>): BuildToolsStatus {
    this.status = { ...this.status, ...patch };
    this.deps.onStatus(this.getStatus());
    return this.getStatus();
  }

  /** Environment for a build with the tools found (the PC's own variables stay untouched). */
  buildEnv(needs: AppNeeds = this.needs): NodeJS.ProcessEnv {
    const f = this.find(needs);
    const env: NodeJS.ProcessEnv = { ...this.env };
    const front: string[] = [];
    const back: string[] = [];
    if (f.jdk) {
      env['JAVA_HOME'] = f.jdk;
      front.push(path.join(f.jdk, 'bin'));
    }
    if (f.sdk) {
      env['ANDROID_HOME'] = f.sdk;
      env['ANDROID_SDK_ROOT'] = f.sdk;
      front.push(path.join(f.sdk, 'platform-tools'));
    }
    if (f.node) front.push(f.node);
    if (f.git) front.push(f.git);
    if (f.flutter) front.push(f.flutter);
    // A Gradle process of our own: one that another program left running keeps its rights and may not create links.
    // It ends after 10 idle minutes instead of 3 hours (it holds about 1 GB).
    env['GRADLE_OPTS'] = [env['GRADLE_OPTS'], `-Dorg.gradle.daemon.registry.base=${path.join(this.dir, 'gradle-daemon')}`, '-Dorg.gradle.daemon.idletimeout=600000'].filter(Boolean).join(' ');
    if (needs.kind === 'tauri') {
      if (f.rust) {
        front.push(f.rust.bin);
        if (f.rust.own) {
          env['CARGO_HOME'] = path.join(this.dir, 'rust', 'cargo');
          env['RUSTUP_HOME'] = path.join(this.dir, 'rust', 'rustup');
          delete env['RUSTUP_TOOLCHAIN'];
          if (this.win) front.push(this.binutils());
        }
      }
      if (f.ndk) {
        env['NDK_HOME'] = f.ndk;
        env['ANDROID_NDK_HOME'] = f.ndk;
        const host = this.win ? 'windows-x86_64' : this.platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64';
        const bin = path.join(f.ndk, 'toolchains', 'llvm', 'prebuilt', host, 'bin').replace(/\\/g, '/');
        env['CC_aarch64_linux_android'] = `${bin}/${this.exe('clang')}`;
        env['CFLAGS_aarch64_linux_android'] = '--target=aarch64-linux-android24';
        env['CXX_aarch64_linux_android'] = `${bin}/${this.exe('clang++')}`;
        env['CXXFLAGS_aarch64_linux_android'] = '--target=aarch64-linux-android24';
        env['AR_aarch64_linux_android'] = `${bin}/${this.exe('llvm-ar')}`;
        env['RANLIB_aarch64_linux_android'] = `${bin}/${this.exe('llvm-ranlib')}`;
      }
      if (f.msys && needs.openssl) {
        env['OPENSSL_SRC_PERL'] = path.join(f.msys, 'perl.exe');
        delete env['PERL5LIB'];
        // Last: msys brings its own "link" and "find", which must not hide the Windows ones.
        back.push(f.msys);
        // Cargo hands its job slots to make everywhere but on Windows: one file after the other would take many minutes.
        env['MAKEFLAGS'] ??= `-j${Math.max(2, os.availableParallelism())}`;
      }
      // Without debug symbols: a tenth of the size, much faster to load onto the phone.
      env['CARGO_PROFILE_DEV_DEBUG'] = '0';
      env['CARGO_PROFILE_DEV_STRIP'] = 'symbols';
      env['NO_COLOR'] = '1';
      env['CARGO_TERM_COLOR'] = 'never';
    }
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const sep = this.win ? ';' : ':';
    let rest = (env[key] ?? '').split(sep);
    // Rust's GNU toolchain takes any MinGW it finds on PATH (Strawberry Perl, WinLibs …) instead of its own
    // linker files, and the mix crashes at run time.
    if (this.win && needs.kind === 'tauri' && f.rust?.own) rest = rest.filter((d) => !['gcc.exe', 'x86_64-w64-mingw32-gcc.exe', 'ld.exe'].some((x) => existsSync(path.join(d.replace(/^"|"$/g, ''), x))));
    env[key] = [...front, ...rest, ...back].filter(Boolean).join(sep);
    return env;
  }

  // ----------------------------------------------------------------- install

  /** Installs what is missing (joins the run that is already going, then adds what this app needs on top). */
  async install(needs?: AppNeeds): Promise<BuildToolsStatus> {
    if (this.job) {
      const s = await this.job;
      if (!needs || s.error || this.check(needs).missing.length === 0) return this.getStatus();
      return this.install(needs);
    }
    return this.start(needs);
  }

  private start(needs?: AppNeeds): Promise<BuildToolsStatus> {
    if (!this.status.supported) return Promise.resolve(this.set({ error: 'Die automatische Einrichtung gibt es bisher nur für Windows (x64).' }));
    this.check(needs);
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.set({ running: true, error: undefined, detail: 'Wird vorbereitet…', progress: undefined });
    this.job = this.run(signal)
      .then(() => {
        rmSync(path.join(this.dir, 'downloads'), { recursive: true, force: true });
        const s = this.check();
        return this.set({ running: false, detail: undefined, progress: undefined, ...(s.missing.length ? { error: `Noch nicht fertig: ${s.tools.filter((t) => !t.ok).map((t) => t.label).join(', ')}` } : {}) });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!signal.aborted) this.deps.log(`Bau-Werkzeuge: ${msg}`);
        this.check();
        return this.set({ running: false, detail: undefined, progress: undefined, error: signal.aborted ? undefined : plainError(msg) });
      })
      .finally(() => {
        this.job = null;
        this.abort = null;
      });
    return this.job;
  }

  cancel(): void {
    this.abort?.abort();
  }

  private async run(signal: AbortSignal): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    const total = this.status.missing.length;
    let n = 0;
    for (const id of [...this.status.missing]) {
      if (signal.aborted) throw new Error('abgebrochen');
      n++;
      const label = LABELS[id].label;
      const say = (what: string, progress?: number): void => void this.set({ detail: `${label} (${n}/${total}): ${what}`, progress });
      this.deps.log(`Bau-Werkzeuge: ${id}`);
      if (id === 'devmode') await this.enableDevMode(say, signal);
      else if (id === 'jdk') await this.unzipTool(DOWNLOADS.jdk, 'jdk', say, signal);
      else if (id === 'node') await this.unzipTool(DOWNLOADS.node, 'node', say, signal);
      else if (id === 'git') await this.unzipTool(DOWNLOADS.git, 'git', say, signal, false);
      else if (id === 'flutter') await this.unzipTool(DOWNLOADS.flutter, 'flutter', say, signal);
      else if (id === 'sdk') await this.installSdk(['platform-tools', `platforms;android-${this.needs.compileSdk}`, `build-tools;${BUILD_TOOLS}`], say, signal);
      else if (id === 'ndk') await this.installSdk([`ndk;${NDK}`], say, signal);
      else if (id === 'rust') await this.installRust(say, signal);
      else if (id === 'openssl') await this.installMsys(['perl', 'make'], say, signal);
      this.check();
    }
  }

  private async download(d: Download, say: (what: string, p?: number) => void, signal: AbortSignal): Promise<string> {
    // Own folder per file: rustup-init only works under its original name.
    const dir = path.join(this.dir, 'downloads', d.hash.slice(0, 12));
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, path.posix.basename(new URL(d.url).pathname));
    for (let attempt = 1; ; attempt++) {
      try {
        await fetchVerified(d, file, (p) => say(`wird geladen (${Math.round(p * 100)} %)`, p), signal);
        return file;
      } catch (err) {
        if (signal.aborted || attempt >= 3) throw err;
        say('Verbindung gestört – neuer Versuch…');
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }

  /** Unpacks next to the target and moves it in place, so a broken-off run never looks finished. */
  private async unzipTool(d: Download, name: string, say: (what: string, p?: number) => void, signal: AbortSignal, strip = true): Promise<void> {
    const zip = await this.download(d, say, signal);
    say('wird entpackt…');
    const tmp = path.join(this.dir, `.${name}-neu`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    await this.exec(systemTar(this.env), ['-xf', zip, '-C', tmp], {}, signal);
    const inner = strip ? list(tmp) : [];
    await moveInto(inner.length === 1 ? path.join(tmp, inner[0]!) : tmp, path.join(this.dir, name));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(zip, { force: true });
  }

  private async installSdk(packages: string[], say: (what: string, p?: number) => void, signal: AbortSignal): Promise<void> {
    const jdk = this.findJdk();
    if (!jdk) throw new Error('Java fehlt noch.');
    // Complete an SDK the user already has instead of starting a second one.
    const roots = this.sdkRoots();
    const root = roots.find((r) => this.sdkReady(r, this.needs)) ?? roots.find((r) => list(path.join(r, 'platforms')).length > 0) ?? path.join(this.dir, 'sdk');
    const lib = path.join(this.dir, 'cmdline-tools', 'lib');
    if (!existsSync(lib)) await this.unzipTool(DOWNLOADS.cmdline, 'cmdline-tools', say, signal);
    mkdirSync(root, { recursive: true });
    // Started through java directly: sdkmanager.bat trips over ";" and spaces in arguments.
    const java = path.join(jdk, 'bin', this.exe('java'));
    const args = [`-Dcom.android.sdklib.toolsdir=${path.dirname(lib)}`, '-cp', path.join(lib, '*'), 'com.android.sdklib.tool.sdkmanager.SdkManagerCli', `--sdk_root=${root}`];
    const yes = 'y\n'.repeat(60);
    say('Lizenzen…');
    await this.exec(java, [...args, '--licenses'], { input: yes }, signal);
    say('wird geladen…');
    await this.exec(java, [...args, ...packages], {
      input: yes,
      onLine: (l) => {
        const m = /(\d{1,3})%\s*(.*)$/.exec(l);
        if (m) say(/unzip/i.test(m[2]!) ? 'wird entpackt…' : `wird geladen (${m[1]} %)`, Number(m[1]) / 100);
      },
    }, signal);
  }

  private async installRust(say: (what: string, p?: number) => void, signal: AbortSignal): Promise<void> {
    // Rust brings its own linker, but the assembler its dlltool calls is missing.
    if (!existsSync(this.binutils('as.exe'))) await this.installMsys(['mingw-w64-x86_64-binutils'], say, signal);
    const init = await this.download(DOWNLOADS.rustup, say, signal);
    say('wird installiert (2–4 Minuten)…');
    const home = path.join(this.dir, 'rust');
    // GNU toolchain: brings its own linker, so nobody has to install Visual Studio.
    await this.exec(init, ['-y', '--no-modify-path', '--profile', 'minimal', '--default-host', 'x86_64-pc-windows-gnu', '--default-toolchain', 'stable', '-t', 'aarch64-linux-android'], {
      env: { CARGO_HOME: path.join(home, 'cargo'), RUSTUP_HOME: path.join(home, 'rustup'), RUSTUP_INIT_SKIP_PATH_CHECK: 'yes' },
      onLine: (l) => {
        const m = /component '?([\w-]+)'?/.exec(l);
        if (m) say(`${m[1]}…`);
      },
    }, signal);
    rmSync(init, { force: true });
  }

  private async installMsys(packages: string[], say: (what: string, p?: number) => void, signal: AbortSignal): Promise<void> {
    const root = path.join(this.dir, 'msys64');
    if (!existsSync(path.join(root, 'usr', 'bin', 'pacman.exe'))) {
      const sfx = await this.download(DOWNLOADS.msys, say, signal);
      say('wird entpackt…');
      const tmp = path.join(this.dir, '.msys-neu');
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      await this.exec(sfx, ['-y', `-o${tmp}`], {}, signal);
      await moveInto(path.join(tmp, 'msys64'), root);
      rmSync(tmp, { recursive: true, force: true });
      rmSync(sfx, { force: true });
    }
    say('wird eingerichtet…');
    const bash = path.join(root, 'usr', 'bin', 'bash.exe');
    const run = (script: string): Promise<void> => this.exec(bash, ['-lc', script], { env: MSYS_ENV }, signal);
    const install = `pacman -Sy --noconfirm --needed ${packages.join(' ')}`;
    await run('true'); // first start creates the keyring
    try {
      await run(install);
    } catch (err) {
      if (signal.aborted) throw err;
      // An interrupted first start leaves half a keyring that nothing repairs: build it anew, once.
      this.deps.log(`MSYS2: ${String(err)} – Schlüsselbund wird neu angelegt`);
      await run('gpgconf --homedir /etc/pacman.d/gnupg --kill all; rm -rf /etc/pacman.d/gnupg; pacman-key --init && pacman-key --populate msys2; r=$?; gpgconf --homedir /etc/pacman.d/gnupg --kill all; exit $r');
      await run(install);
    }
  }

  private async enableDevMode(say: (what: string, p?: number) => void, signal: AbortSignal): Promise<void> {
    say('bitte die Windows-Abfrage mit „Ja“ bestätigen…');
    const reg = "'add HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock /t REG_DWORD /f /v AllowDevelopmentWithoutDevLicense /d 1'";
    await this.exec('powershell.exe', ['-NoProfile', '-Command', `Start-Process reg.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList ${reg}`], {}, signal).catch(() => undefined);
    this.linkOk = null;
    if (!this.canSymlink()) throw new Error('Der Windows-Entwicklermodus ist noch aus. Nochmal drücken und die Windows-Abfrage mit „Ja“ bestätigen.');
  }

  private exec(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; onLine?: (l: string) => void }, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: this.dir, windowsHide: true, env: { ...this.env, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'], signal, timeout: 40 * 60_000 });
      const tail: string[] = [];
      let buf = '';
      const feed = (d: string): void => {
        buf += d;
        const lines = buf.split(/[\r\n]+/);
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.trim()) continue;
          tail.push(l.trim());
          if (tail.length > 12) tail.shift();
          opts.onLine?.(l);
        }
      };
      child.stdout.setEncoding('utf8').on('data', feed);
      child.stderr.setEncoding('utf8').on('data', feed);
      child.stdin.on('error', () => undefined); // it may exit without reading everything
      child.stdin.end(opts.input ?? '');
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} (Code ${code ?? '?'}): ${[...tail, buf.trim()].filter(Boolean).slice(-3).join(' | ')}`))));
    });
  }
}

/** HOME/SHELL from Windows (Git, OpenSSH set them) make MSYS2 skip its first start, and then every signature is "unknown". */
export const MSYS_ENV: NodeJS.ProcessEnv = {
  MSYSTEM: 'MSYS', CHERE_INVOKING: '1', MSYS2_PATH_TYPE: 'strict', LC_ALL: 'C.UTF-8',
  HOME: undefined, SHELL: undefined, USER: undefined, LOGNAME: undefined, GNUPGHOME: undefined, BASH_ENV: undefined, ENV: undefined,
};

const systemTar = (env: NodeJS.ProcessEnv): string => (process.platform === 'win32' ? path.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar');

/** Virus scanners hold fresh files for a moment: retry the rename. */
async function moveInto(from: string, to: string): Promise<void> {
  rmSync(to, { recursive: true, force: true });
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (i >= 20) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/** Download to a file; only a file with the right checksum ever gets the final name. */
export async function fetchVerified(d: { url: string; hash: string }, file: string, onProgress: (p: number) => void, signal: AbortSignal): Promise<void> {
  const hashOf = async (): Promise<string> => {
    const h = createHash('sha256');
    const { createReadStream } = await import('node:fs');
    for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
    return h.digest('hex');
  };
  if (existsSync(file) && statSync(file).size > 0 && (await hashOf()) === d.hash) return;
  const part = `${file}.part`;
  const res = await fetch(d.url, { signal, redirect: 'follow', headers: { 'user-agent': 'visual-workbench' } });
  if (!res.ok || !res.body) throw new Error(`Download fehlgeschlagen (${res.status}): ${new URL(d.url).host}`);
  const size = Number(res.headers.get('content-length')) || 0;
  const hash = createHash('sha256');
  const out = createWriteStream(part);
  let failed: Error | null = null;
  out.on('error', (e) => (failed = e));
  let got = 0;
  let last = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (failed) throw failed;
      hash.update(chunk);
      got += chunk.length;
      if (!out.write(chunk)) {
        await new Promise<void>((r) => {
          const go = (): void => {
            out.off('drain', go);
            out.off('error', go);
            r();
          };
          out.once('drain', go);
          out.once('error', go);
        });
      }
      if (size && Date.now() - last > 300) {
        last = Date.now();
        onProgress(got / size);
      }
    }
  } finally {
    await new Promise<void>((r) => (failed ? r() : out.end(() => r())));
  }
  if (failed) throw failed;
  if (hash.digest('hex') !== d.hash) {
    rmSync(part, { force: true });
    throw new Error(`Prüfsumme stimmt nicht: ${path.basename(file)} – aus Sicherheitsgründen verworfen.`);
  }
  await moveInto(part, file);
}

function plainError(msg: string): string {
  if (/ENOSPC|not enough space|nicht genügend Speicherplatz/i.test(msg)) return 'Zu wenig Speicherplatz auf der Festplatte (für alles zusammen ca. 10 GB).';
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|ECONNRESET|UnknownHost/i.test(msg)) return 'Keine Verbindung zum Download – Internet prüfen, dann nochmal drücken. Schon Geladenes bleibt erhalten.';
  return msg.slice(0, 400);
}
