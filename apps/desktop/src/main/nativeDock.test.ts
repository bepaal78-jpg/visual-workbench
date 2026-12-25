import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NativeDock, dockedExStyle, dockedStyle, pickAppWindow, processTree, type WindowCandidate } from './nativeDock.js';
import { wantsNativeDock } from './nativeDockService.js';

const WS_CHILD = 0x40000000;
const WS_POPUP = 0x80000000;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_VISIBLE = 0x10000000;
const WS_EX_APPWINDOW = 0x00040000;
const WS_EX_TOOLWINDOW = 0x00000080;

function cand(p: Partial<WindowCandidate>): WindowCandidate {
  return { hwnd: 1, pid: 10, title: 'App', className: 'Chrome_WidgetWin_1', width: 800, height: 600, visible: true, owned: false, exStyle: 0, ...p };
}

describe('dockedStyle', () => {
  const normal = (0x14cf0000 | WS_CAPTION | WS_THICKFRAME) >>> 0; // WS_OVERLAPPEDWINDOW | visible
  it('child mode removes the frame and makes it a visible child', () => {
    const s = dockedStyle(normal, 'child');
    assert.equal(s & WS_CAPTION, 0);
    assert.equal(s & WS_THICKFRAME, 0);
    assert.ok(s & WS_CHILD);
    assert.equal(s & WS_POPUP, 0);
    assert.ok(s & WS_VISIBLE);
  });
  it('owner mode is a frameless popup', () => {
    const s = dockedStyle((normal | WS_CHILD) >>> 0, 'owner');
    assert.equal(s & WS_CHILD, 0);
    assert.ok(s & WS_POPUP);
    assert.equal(s & WS_CAPTION, 0);
  });
  it('no taskbar button while docked', () => {
    assert.equal(dockedExStyle(WS_EX_APPWINDOW | 0x100) & WS_EX_APPWINDOW, 0);
    assert.equal(dockedExStyle(WS_EX_APPWINDOW | 0x100), 0x100);
  });
});

describe('pickAppWindow', () => {
  it('takes the largest visible main window', () => {
    const pick = pickAppWindow([cand({ hwnd: 1, width: 400, height: 300 }), cand({ hwnd: 2, width: 1200, height: 800 }), cand({ hwnd: 3, width: 1600, height: 900, visible: false })]);
    assert.equal(pick?.hwnd, 2);
  });
  it('skips owned, tool, tiny and helper windows', () => {
    assert.equal(
      pickAppWindow([
        cand({ hwnd: 1, owned: true }),
        cand({ hwnd: 2, exStyle: WS_EX_TOOLWINDOW }),
        cand({ hwnd: 3, width: 50, height: 50 }),
        cand({ hwnd: 4, className: 'ConsoleWindowClass' }),
      ]),
      null,
    );
  });
});

describe('processTree', () => {
  it('a process older than its "parent" is a stranger (reused process number)', () => {
    const started: Record<number, number> = { 100: 50, 101: 60, 700: 1, 701: 70 };
    const entries = [{ pid: 101, parent: 100 }, { pid: 700, parent: 100 }, { pid: 701, parent: 700 }, { pid: 5, parent: 100 }];
    assert.deepEqual([...processTree(100, entries, (p) => started[p] ?? 0)].sort(), [100, 101]);
  });

  it('collects all descendants, ignores unrelated and self-parented entries', () => {
    const tree = processTree(100, [
      { pid: 101, parent: 100 },
      { pid: 102, parent: 101 },
      { pid: 103, parent: 102 },
      { pid: 200, parent: 1 },
      { pid: 0, parent: 0 },
    ]);
    assert.deepEqual([...tree].sort(), [100, 101, 102, 103]);
  });
  it('survives cycles', () => {
    const tree = processTree(1, [
      { pid: 2, parent: 1 },
      { pid: 1, parent: 2 },
    ]);
    assert.deepEqual([...tree].sort(), [1, 2]);
  });
});

describe('wantsNativeDock', () => {
  it('desktop frameworks on Windows', () => {
    assert.equal(wantsNativeDock({}, { framework: 'electron', desktopUrl: 'http://localhost:5173' }, 'win32'), true);
    assert.equal(wantsNativeDock({}, { framework: 'tauri', desktopUrl: null }, 'win32'), true);
    assert.equal(wantsNativeDock({}, { framework: 'native-windows', desktopUrl: null }, 'win32'), true);
    assert.equal(wantsNativeDock({}, { framework: 'flutter', desktopUrl: null }, 'win32'), true);
  });
  it('web projects, tauri web dev server, remote non-electron, flutter web, "web" mode and other platforms stay web', () => {
    assert.equal(wantsNativeDock({}, { framework: 'web-vite', desktopUrl: 'http://localhost:5173' }, 'win32'), false);
    assert.equal(wantsNativeDock({}, { framework: 'tauri', desktopUrl: 'http://localhost:3023/messenger/', command: 'pnpm run dev' }, 'win32'), false);
    assert.equal(wantsNativeDock({}, { framework: 'tauri', desktopUrl: 'http://localhost:3023/messenger/', command: 'pnpm tauri dev' }, 'win32'), true);
    assert.equal(wantsNativeDock({}, { framework: 'tauri', desktopUrl: null, remote: true }, 'win32'), false);
    assert.equal(wantsNativeDock({}, { framework: 'electron', desktopUrl: null, remote: true }, 'win32'), true);
    assert.equal(wantsNativeDock({}, { framework: 'flutter', desktopUrl: 'http://localhost:8080' }, 'win32'), false);
    assert.equal(wantsNativeDock({ desktopPreviewMode: 'web' }, { framework: 'electron', desktopUrl: null }, 'win32'), false);
    assert.equal(wantsNativeDock({}, { framework: 'electron', desktopUrl: null }, 'linux'), false);
  });
});

describe('NativeDock state', () => {
  it('is off when not wanted and never touches Win32', () => {
    const states: string[] = [];
    const dock = new NativeDock({ rootPid: () => 1, wanted: () => false, host: () => null, onState: (s) => states.push(s.status), log: () => undefined });
    dock.refresh();
    dock.refresh();
    assert.equal(dock.getState().status, 'off');
    assert.equal(dock.dockedWindow(), null);
    assert.deepEqual(states, ['off']);
    dock.dispose();
  });
});

it('render scale fits the format width into the panel', async () => {
  const { nativeScale } = await import('./nativeDock.js');
  assert.equal(nativeScale(null), null);
  assert.equal(nativeScale({ x: 0, y: 0, width: 1000, height: 562, dpr: 1.25 }), null);
  assert.equal(nativeScale({ x: 0, y: 0, width: 1000, height: 562, dpr: 1.25, designWidth: 1920 }), 0.65);
  assert.equal(nativeScale({ x: 0, y: 0, width: 1920, height: 1080, dpr: 1, designWidth: 1920 }), 1);
  assert.equal(nativeScale({ x: 0, y: 0, width: 100, height: 60, dpr: 1, designWidth: 1920 }), 0.25);
});
