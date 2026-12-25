/**
 * Native app windows inside the Workbench (Windows).
 *
 * Desktop apps (Electron, Tauri, .NET, Flutter for Windows, Python GUIs) are not web pages: their real
 * window is docked into the desktop preview, 1:1 as the user's app – with its own title bar removed and
 * sized to the panel. Nothing is mirrored or re-rendered, so it costs no extra CPU or GPU.
 *
 *  - The window is found by process tree: only windows of processes started by our dev server (never
 *    an instance the user started themselves).
 *  - "child" mode: SetParent into the Workbench window (moves and clips with it, like a webview).
 *    When Windows refuses that (different DPI awareness), "owner" mode: an owned, frameless window kept
 *    exactly over the panel.
 *  - Win32 calls go through koffi (in process, no helper process); without it the feature reports
 *    'unsupported' and the old behaviour stays.
 *  - Timers only run while it matters: a 1 s search while waiting for the window (stops after 3 min),
 *    a 1.5 s liveness check while docked. Nothing at all when no native app runs.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

export type NativeDockStatus = 'off' | 'waiting' | 'docked' | 'released' | 'unsupported' | 'notfound';

export interface NativeDockState {
  /** The project is a desktop app and should be shown natively. */
  wanted: boolean;
  status: NativeDockStatus;
  mode: 'child' | 'owner' | null;
  title: string | null;
  exe: string | null;
  pid: number | null;
  detail: string;
}

/** Panel rect in the host window's client area, CSS pixels plus the device pixel ratio. */
export interface DockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
  /** Width the app should lay out at (desktop format, e.g. 1920); 0/undefined = natural size. */
  designWidth?: number;
}

/**
 * Device scale the app must render at so it lays out `designWidth` CSS pixels in the panel
 * (like the web preview: a 1920 px page scaled down). null = natural size.
 */
export function nativeScale(b: DockBounds | null): number | null {
  if (!b || !b.designWidth || b.designWidth < 200) return null;
  const s = (b.width * b.dpr) / b.designWidth;
  return Math.round(Math.min(4, Math.max(0.25, s)) * 100) / 100;
}

export interface NativeDockDeps {
  /** Root of the process tree whose windows may be docked (the dev server), or null. */
  rootPid(): number | null;
  /** Whether the current project should be shown natively at all. */
  wanted(): boolean;
  /** Native handle (HWND) of the window hosting the desktop panel + its client origin on screen. */
  host(): { hwnd: number; clientScreenX: number; clientScreenY: number; scale: number } | null;
  onState(state: NativeDockState): void;
  /** Pid of the app process whose window is docked now (null = none). */
  onDocked?(pid: number | null): void;
  log(...args: unknown[]): void;
}

// ------------------------------------------------------------------ pure helpers (unit tested)

const WS_CHILD = 0x40000000;
const WS_POPUP = 0x80000000;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_SYSMENU = 0x00080000;
const WS_MINIMIZEBOX = 0x00020000;
const WS_MAXIMIZEBOX = 0x00010000;
const WS_VISIBLE = 0x10000000;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_APPWINDOW = 0x00040000;
const WS_EX_NOACTIVATE = 0x08000000;

/** Style of a docked window: no frame; a child in child mode, a popup in owner mode. */
export function dockedStyle(style: number, mode: 'child' | 'owner'): number {
  let s = (style >>> 0) & ~(WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX);
  if (mode === 'child') s = (s & ~WS_POPUP) | WS_CHILD | WS_VISIBLE;
  else s = (s & ~WS_CHILD) | WS_POPUP | WS_VISIBLE;
  return s >>> 0;
}

/** Ex-style of a docked window: never its own taskbar button. */
export function dockedExStyle(exStyle: number): number {
  return ((exStyle >>> 0) & ~WS_EX_APPWINDOW) >>> 0;
}

export interface WindowCandidate {
  hwnd: number;
  pid: number;
  title: string;
  className: string;
  width: number;
  height: number;
  visible: boolean;
  owned: boolean;
  exStyle: number;
}

const IGNORED_CLASSES = /^(ConsoleWindowClass|PseudoConsoleWindow|IME|MSCTFIME UI|tooltips_class32|#32770|Chrome_SystemMessageWindow|Electron_NotifyIconHostWindow|GDI\+ Hook Window Class|CicMarshalWndClass)$/i;

/** The app's main window: visible, not owned, not a tool window, large enough – the largest wins. */
export function pickAppWindow(cands: WindowCandidate[]): WindowCandidate | null {
  let best: WindowCandidate | null = null;
  for (const c of cands) {
    if (!c.visible || c.owned) continue;
    if (c.exStyle & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) continue;
    if (IGNORED_CLASSES.test(c.className)) continue;
    if (c.width < 120 || c.height < 80) continue;
    if (!best || c.width * c.height > best.width * best.height) best = c;
  }
  return best;
}

/**
 * All pids below (and including) root, from a pid → parent pid list. Windows reuses process numbers: a
 * "child" that started before its parent belongs to an earlier process with that number (`startedAt`, 0 = unknown).
 */
export function processTree(root: number, entries: { pid: number; parent: number }[], startedAt?: (pid: number) => number): Set<number> {
  const children = new Map<number, number[]>();
  for (const e of entries) {
    if (e.pid === e.parent) continue;
    const list = children.get(e.parent);
    if (list) list.push(e.pid);
    else children.set(e.parent, [e.pid]);
  }
  const out = new Set<number>([root]);
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    for (const c of children.get(p) ?? []) {
      if (out.has(c)) continue;
      if (startedAt && !(startedAt(c) >= startedAt(p) && startedAt(c) > 0)) continue;
      out.add(c);
      stack.push(c);
    }
  }
  return out;
}

// ------------------------------------------------------------------ Win32 via koffi

interface Win32 {
  listWindows(): WindowCandidate[];
  processes(): { pid: number; parent: number; exe: string }[];
  /** Start time in ms (0 = unknown / not ours to ask). */
  startedAt(pid: number): number;
  isWindow(hwnd: number): boolean;
  getStyle(hwnd: number): number;
  getExStyle(hwnd: number): number;
  setStyle(hwnd: number, v: number): void;
  setExStyle(hwnd: number, v: number): void;
  setOwner(hwnd: number, owner: number): void;
  getOwner(hwnd: number): number;
  setParent(hwnd: number, parent: number): number;
  getParent(hwnd: number): number;
  setPos(hwnd: number, after: number, x: number, y: number, w: number, h: number, flags: number): boolean;
  show(hwnd: number, cmd: number): void;
  showAsync(hwnd: number, cmd: number): void;
  rect(hwnd: number): { left: number; top: number; right: number; bottom: number } | null;
}

const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_FRAMECHANGED = 0x0020;
const SWP_SHOWWINDOW = 0x0040;
const SWP_NOOWNERZORDER = 0x0200;
const SW_HIDE = 0;
/** SetWindowPos for another thread's window: post instead of waiting for it. */
const SWP_ASYNCWINDOWPOS = 0x4000;
const SW_SHOWNOACTIVATE = 4;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GWLP_HWNDPARENT = -8;
const GW_OWNER = 4;
const GA_PARENT = 1;

let win32Cache: Win32 | null | undefined;

function loadWin32(log: (...a: unknown[]) => void): Win32 | null {
  if (win32Cache !== undefined) return win32Cache;
  win32Cache = null;
  if (process.platform !== 'win32') return null;
  try {
    const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const RECT = koffi.struct('WbRECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
    const PROCESSENTRY32W = koffi.struct('WbPROCESSENTRY32W', {
      dwSize: 'uint32_t',
      cntUsage: 'uint32_t',
      th32ProcessID: 'uint32_t',
      th32DefaultHeapID: 'uintptr_t',
      th32ModuleID: 'uint32_t',
      cntThreads: 'uint32_t',
      th32ParentProcessID: 'uint32_t',
      pcPriClassBase: 'int32_t',
      dwFlags: 'uint32_t',
      szExeFile: koffi.array('char16_t', 260, 'String'),
    });
    const EnumProc = koffi.proto('bool __stdcall WbEnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
    const EnumWindows = user32.func('bool __stdcall EnumWindows(WbEnumWindowsProc *cb, intptr_t lParam)');
    const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32_t *pid)');
    const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
    const IsWindow = user32.func('bool __stdcall IsWindow(intptr_t hwnd)');
    const GetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32_t cmd)');
    const GetAncestor = user32.func('intptr_t __stdcall GetAncestor(intptr_t hwnd, uint32_t flags)');
    const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, _Out_ uint8_t *buf, int max)');
    const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr_t hwnd, _Out_ uint8_t *buf, int max)');
    const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)');
    const SetWindowLongPtrW = user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hwnd, int index, intptr_t value)');
    const SetParent = user32.func('intptr_t __stdcall SetParent(intptr_t child, intptr_t parent)');
    const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)');
    const ShowWindow = user32.func('bool __stdcall ShowWindow(intptr_t hwnd, int cmd)');
    // Async variant: never blocks the Workbench when the docked app's UI thread hangs.
    const ShowWindowAsync = user32.func('bool __stdcall ShowWindowAsync(intptr_t hwnd, int cmd)');
    const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, _Out_ WbRECT *r)');
    const CreateToolhelp32Snapshot = kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)');
    const Process32FirstW = kernel32.func('bool __stdcall Process32FirstW(intptr_t snap, _Inout_ WbPROCESSENTRY32W *pe)');
    const Process32NextW = kernel32.func('bool __stdcall Process32NextW(intptr_t snap, _Inout_ WbPROCESSENTRY32W *pe)');
    const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr_t h)');
    const OpenProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
    const GetProcessTimes = kernel32.func('bool __stdcall GetProcessTimes(intptr_t h, _Out_ uint64_t *created, _Out_ uint64_t *exited, _Out_ uint64_t *kernel, _Out_ uint64_t *user)');
    const peSize = koffi.sizeof(PROCESSENTRY32W);
    void RECT;

    const n = (v: unknown): number => Number(v);
    const text = (fn: (h: number, b: Buffer, m: number) => number, hwnd: number): string => {
      const buf = Buffer.alloc(512);
      const len = fn(hwnd, buf, 256);
      return len > 0 ? buf.toString('utf16le', 0, len * 2) : '';
    };
    const rect = (hwnd: number) => {
      const r = { left: 0, top: 0, right: 0, bottom: 0 };
      return GetWindowRect(hwnd, r) ? r : null;
    };
    win32Cache = {
      listWindows: () => {
        const out: WindowCandidate[] = [];
        const cb = koffi.register((hwnd: unknown) => {
          const h = n(hwnd);
          const pidOut = [0];
          GetWindowThreadProcessId(h, pidOut);
          const r = rect(h);
          out.push({
            hwnd: h,
            pid: n(pidOut[0]),
            title: '',
            className: '',
            width: r ? r.right - r.left : 0,
            height: r ? r.bottom - r.top : 0,
            visible: Boolean(IsWindowVisible(h)),
            owned: n(GetWindow(h, GW_OWNER)) !== 0,
            exStyle: n(GetWindowLongPtrW(h, GWL_EXSTYLE)) >>> 0,
          });
          return true;
        }, koffi.pointer(EnumProc));
        try {
          EnumWindows(cb, 0);
        } finally {
          koffi.unregister(cb);
        }
        // Titles/classes only for plausible windows (cheap anyway, but keeps the enum callback minimal).
        for (const c of out) {
          if (!c.visible || c.width < 120) continue;
          c.title = text(GetWindowTextW, c.hwnd);
          c.className = text(GetClassNameW, c.hwnd);
        }
        return out;
      },
      processes: () => {
        const snap = n(CreateToolhelp32Snapshot(0x2, 0));
        const list: { pid: number; parent: number; exe: string }[] = [];
        if (!snap || snap === -1) return list;
        try {
          const pe: Record<string, unknown> = { dwSize: peSize };
          let ok = Process32FirstW(snap, pe);
          while (ok) {
            list.push({ pid: n(pe['th32ProcessID']), parent: n(pe['th32ParentProcessID']), exe: String(pe['szExeFile'] ?? '') });
            pe['dwSize'] = peSize;
            ok = Process32NextW(snap, pe);
          }
        } finally {
          CloseHandle(snap);
        }
        return list;
      },
      startedAt: (pid) => {
        const h = n(OpenProcess(0x1000, false, pid)); // PROCESS_QUERY_LIMITED_INFORMATION
        if (!h) return 0;
        try {
          const created = [0];
          return GetProcessTimes(h, created, [0], [0], [0]) ? Math.floor(Number(created[0]) / 10_000) : 0;
        } finally {
          CloseHandle(h);
        }
      },
      isWindow: (h) => Boolean(IsWindow(h)),
      getStyle: (h) => n(GetWindowLongPtrW(h, GWL_STYLE)) >>> 0,
      getExStyle: (h) => n(GetWindowLongPtrW(h, GWL_EXSTYLE)) >>> 0,
      setStyle: (h, v) => void SetWindowLongPtrW(h, GWL_STYLE, v | 0),
      setExStyle: (h, v) => void SetWindowLongPtrW(h, GWL_EXSTYLE, v | 0),
      setOwner: (h, owner) => void SetWindowLongPtrW(h, GWLP_HWNDPARENT, owner),
      getOwner: (h) => n(GetWindow(h, GW_OWNER)),
      setParent: (h, p) => n(SetParent(h, p)),
      getParent: (h) => n(GetAncestor(h, GA_PARENT)),
      setPos: (h, after, x, y, w, hh, flags) => Boolean(SetWindowPos(h, after, x, y, w, hh, flags)),
      show: (h, cmd) => void ShowWindow(h, cmd),
      showAsync: (h, cmd) => void ShowWindowAsync(h, cmd),
      rect,
    };
  } catch (err) {
    log('native dock unavailable:', (err as Error).message);
    win32Cache = null;
  }
  return win32Cache;
}

// ------------------------------------------------------------------ service

interface Docked {
  hwnd: number;
  pid: number;
  title: string;
  exe: string;
  mode: 'child' | 'owner';
  hostHwnd: number;
  style: number;
  exStyle: number;
  owner: number;
  rect: { left: number; top: number; right: number; bottom: number } | null;
}

const SEARCH_MS = 1000;
/** Right after a start/restart the window appears any moment: look often so it never shows outside. */
const SEARCH_FAST_MS = 120;
const SEARCH_FAST_FOR_MS = 30_000;
const SEARCH_GIVE_UP_MS = 180_000;
const ALIVE_MS = 400;

export class NativeDock {
  private w: Win32 | null | undefined;
  private docked: Docked | null = null;
  private bounds: DockBounds | null = null;
  private status: NativeDockStatus = 'off';
  private detail = '';
  private searchTimer: NodeJS.Timeout | null = null;
  private aliveTimer: NodeJS.Timeout | null = null;
  private searchStartedAt = 0;
  /** The user popped the window out: don't grab it again until they ask (or the app restarts). */
  private releasedHwnd: number | null = null;
  private lastJson = '';

  constructor(private readonly deps: NativeDockDeps) {}

  private win32(): Win32 | null {
    if (this.w === undefined) this.w = loadWin32(this.deps.log);
    return this.w;
  }

  getState(): NativeDockState {
    const d = this.docked;
    return {
      wanted: this.deps.wanted(),
      status: this.status,
      mode: d?.mode ?? null,
      title: d?.title ?? null,
      exe: d?.exe ?? null,
      pid: d?.pid ?? null,
      detail: this.detail,
    };
  }

  /** Window handle of the docked app (for screenshots), or null. */
  dockedWindow(): number | null {
    return this.docked?.hwnd ?? null;
  }

  private emit(): void {
    const s = this.getState();
    const json = JSON.stringify(s);
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.deps.onState(s);
  }

  private set(status: NativeDockStatus, detail: string): void {
    this.status = status;
    this.detail = detail;
    this.emit();
  }

  /**
   * Re-evaluates what should happen (dev server started/stopped, project changed, mode switched).
   * Cheap; call it on every relevant change.
   */
  refresh(): void {
    if (!this.deps.wanted()) {
      this.undock();
      this.stopSearch();
      this.set('off', '');
      return;
    }
    if (!this.win32()) {
      this.set('unsupported', process.platform === 'win32' ? 'Fenster-Einbettung nicht verfügbar' : 'Nur unter Windows');
      return;
    }
    const root = this.deps.rootPid();
    if (!root) {
      // The app was stopped with its dev server: it ends with it, never pops out as its own window.
      this.forget();
      this.stopSearch();
      this.releasedHwnd = null;
      this.set('off', 'App läuft nicht – Dev-Server starten');
      return;
    }
    if (this.docked || this.status === 'released') return;
    this.startSearch();
  }

  private startSearch(): void {
    if (this.searchTimer) return;
    this.searchStartedAt = Date.now();
    this.set('waiting', 'Warte auf das App-Fenster …');
    const tick = (): void => {
      this.searchTimer = null;
      if (this.docked || !this.deps.wanted()) return;
      const found = this.findAppWindow();
      if (found && found.hwnd !== this.releasedHwnd) {
        this.dock(found);
        return;
      }
      if (Date.now() - this.searchStartedAt > SEARCH_GIVE_UP_MS) {
        this.set(
          'notfound',
          'Kein App-Fenster gefunden. Läuft die App schon außerhalb der Workbench (nur eine Instanz erlaubt)? Dann dort schließen und den Dev-Server neu starten.',
        );
        return;
      }
      this.searchTimer = setTimeout(tick, Date.now() - this.searchStartedAt < SEARCH_FAST_FOR_MS ? SEARCH_FAST_MS : SEARCH_MS);
      this.searchTimer.unref?.();
    };
    tick();
  }

  private stopSearch(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
  }

  private findAppWindow(): (WindowCandidate & { exe: string }) | null {
    const w = this.win32();
    const root = this.deps.rootPid();
    if (!w || !root) return null;
    try {
      const procs = w.processes();
      const tree = processTree(root, procs, (pid) => w.startedAt(pid));
      tree.delete(process.pid);
      const exeOf = new Map(procs.map((p) => [p.pid, p.exe]));
      const cands = w.listWindows().filter((c) => tree.has(c.pid));
      const pick = pickAppWindow(cands);
      return pick ? { ...pick, exe: exeOf.get(pick.pid) ?? '' } : null;
    } catch (err) {
      this.deps.log('native window search failed:', (err as Error).message);
      return null;
    }
  }

  private dock(c: WindowCandidate & { exe: string }): void {
    const w = this.win32();
    const host = this.deps.host();
    if (!w || !host) {
      this.startSearchLater();
      return;
    }
    const style = w.getStyle(c.hwnd);
    const exStyle = w.getExStyle(c.hwnd);
    const r0 = w.rect(c.hwnd);
    const d: Docked = {
      hwnd: c.hwnd,
      pid: c.pid,
      title: c.title || c.exe,
      exe: c.exe,
      mode: 'child',
      hostHwnd: host.hwnd,
      style,
      exStyle,
      owner: w.getOwner(c.hwnd),
      // Opened off-screen (wb-electron) → no sensible place to give back: undock centres it then.
      rect: r0 && r0.left > -10000 && r0.top > -10000 ? r0 : null,
    };
    this.deps.onDocked?.(c.pid);
    w.setStyle(c.hwnd, dockedStyle(style, 'child'));
    w.setExStyle(c.hwnd, dockedExStyle(exStyle));
    w.setParent(c.hwnd, host.hwnd);
    if (w.getParent(c.hwnd) !== host.hwnd) {
      // Windows refused the child relation (e.g. a non-DPI-aware app): keep it as an owned popup on top.
      d.mode = 'owner';
      w.setParent(c.hwnd, 0);
      w.setStyle(c.hwnd, dockedStyle(style, 'owner'));
      w.setOwner(c.hwnd, host.hwnd);
    }
    this.docked = d;
    this.deps.log(`native dock: ${d.title} (${d.exe}, pid ${d.pid}) as ${d.mode}`);
    this.applyBounds();
    this.set('docked', d.mode === 'child' ? 'Eingebettet' : 'Eingebettet (überlagert)');
    this.watchAlive();
  }

  private startSearchLater(): void {
    this.stopSearch();
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      this.refresh();
    }, SEARCH_MS);
    this.searchTimer.unref?.();
  }

  private watchAlive(): void {
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = setInterval(() => {
      const d = this.docked;
      if (!d) return;
      if (!this.win32()?.isWindow(d.hwnd)) {
        // App closed or restarted (e.g. Electron main-process change): look for the new window.
        this.docked = null;
        this.deps.onDocked?.(null);
        if (this.aliveTimer) clearInterval(this.aliveTimer);
        this.aliveTimer = null;
        this.status = 'off';
        this.refresh();
      }
    }, ALIVE_MS);
    this.aliveTimer.unref?.();
  }

  /** Panel rect from the renderer; null = panel hidden (the window is hidden too). */
  setBounds(bounds: DockBounds | null): void {
    this.bounds = bounds && bounds.width >= 2 && bounds.height >= 2 ? bounds : null;
    this.applyBounds();
  }

  /** The host window moved (owner mode follows it on screen). */
  hostMoved(): void {
    if (this.docked?.mode === 'owner') this.applyBounds();
  }

  /** The desktop panel moved to another Workbench window (detached / attached): re-dock there. */
  hostChanged(): void {
    if (!this.docked) return;
    this.undock();
    this.status = 'off';
    this.refresh();
  }

  private applyBounds(): void {
    const d = this.docked;
    const w = this.win32();
    if (!d || !w) return;
    const b = this.bounds;
    if (!w.isWindow(d.hwnd)) return;
    if (!b) {
      w.showAsync(d.hwnd, SW_HIDE);
      return;
    }
    const x = Math.round(b.x * b.dpr);
    const y = Math.round(b.y * b.dpr);
    const width = Math.max(1, Math.round(b.width * b.dpr));
    const height = Math.max(1, Math.round(b.height * b.dpr));
    if (d.mode === 'child') {
      w.setPos(d.hwnd, 0, x, y, width, height, SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS);
    } else {
      const host = this.deps.host();
      if (!host) return;
      w.setPos(d.hwnd, 0, host.clientScreenX + x, host.clientScreenY + y, width, height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS);
    }
    w.showAsync(d.hwnd, SW_SHOWNOACTIVATE);
  }

  /** Gives the app its own window back (original frame, size and position). */
  private undock(): void {
    const d = this.docked;
    this.docked = null;
    if (d) this.deps.onDocked?.(null);
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = null;
    const w = this.win32();
    if (!d || !w || !w.isWindow(d.hwnd)) return;
    try {
      w.show(d.hwnd, SW_HIDE);
      if (d.mode === 'child') w.setParent(d.hwnd, 0);
      else w.setOwner(d.hwnd, d.owner);
      w.setStyle(d.hwnd, d.style);
      w.setExStyle(d.hwnd, d.exStyle);
      const r = d.rect;
      if (r) w.setPos(d.hwnd, 0, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
      else w.setPos(d.hwnd, 0, 120, 120, 1280, 800, SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
    } catch (err) {
      this.deps.log('native undock failed:', (err as Error).message);
    }
  }

  /** "Als eigenes Fenster": the user wants the app outside again. */
  release(): NativeDockState {
    const hwnd = this.docked?.hwnd ?? null;
    this.stopSearch();
    this.undock();
    this.releasedHwnd = hwnd;
    this.set('released', 'Läuft als eigenes Fenster');
    return this.getState();
  }

  /** "Wieder einbetten". */
  redock(): NativeDockState {
    this.releasedHwnd = null;
    if (this.status === 'released' || this.status === 'notfound') this.status = 'off';
    this.refresh();
    return this.getState();
  }

  /** Drops the docked window without giving it its frame back (it is about to end). */
  private forget(): void {
    const d = this.docked;
    this.docked = null;
    if (d) this.deps.onDocked?.(null);
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = null;
    const w = this.win32();
    if (d && w?.isWindow(d.hwnd)) w.showAsync(d.hwnd, SW_HIDE);
  }

  /**
   * Workbench quits: the docked app belongs to it (started by its dev server) and ends with it –
   * hidden first, then its process tree is ended, so it never shows up as a loose window.
   */
  dispose(): void {
    this.stopSearch();
    const pid = this.docked?.pid ?? null;
    this.forget();
    if (pid && process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
      } catch {
        /* the dev server stop ends it too */
      }
    }
  }
}
