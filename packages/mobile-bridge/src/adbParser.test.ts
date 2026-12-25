import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdbClient,
  ADB_MISSING_MESSAGE,
  DeviceSimulatorService,
  escapeInputText,
  normalizeKeyCode,
  parseAdbDevicesOutput,
  parseBounds,
  decodeXmlEntities,
  parseUiAutomatorXml,
  parseWmSizeOutput,
} from './index.js';
import type { ExecFn, ExecResult } from './index.js';

describe('parseAdbDevicesOutput', () => {
  it('keeps the space in the mDNS name of a phone announced twice', () => {
    const [d] = parseAdbDevicesOutput('List of devices attached\nadb-R5C1-abc (2)._adb-tls-connect._tcp device product:e1 model:SM_S921B device:e1s transport_id:4\n');
    assert.deepEqual(d, { serial: 'adb-R5C1-abc (2)._adb-tls-connect._tcp', model: 'SM S921B', state: 'device' });
  });

  it('parses detailed device lines', () => {
    const out = [
      'List of devices attached',
      'R58M123ABC             device usb:1-1 product:e3qxeea model:SM_S928B device:e3q transport_id:1',
      'emulator-5554          offline transport_id:2',
      '192.168.1.5:5555       unauthorized usb:2 transport_id:3',
      '',
    ].join('\r\n');
    const devices = parseAdbDevicesOutput(out);
    assert.equal(devices.length, 3);
    assert.deepEqual(devices[0], { serial: 'R58M123ABC', model: 'SM S928B', state: 'device' });
    assert.equal(devices[1]!.state, 'offline');
    assert.equal(devices[1]!.model, 'emulator-5554');
    assert.equal(devices[2]!.serial, '192.168.1.5:5555');
    assert.equal(devices[2]!.state, 'unauthorized');
  });

  it('ignores daemon banners and returns [] for empty output', () => {
    assert.deepEqual(parseAdbDevicesOutput(''), []);
    assert.deepEqual(
      parseAdbDevicesOutput('* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\n\n'),
      [],
    );
  });

  it('handles "no permissions" lines', () => {
    const d = parseAdbDevicesOutput('List of devices attached\nABC no permissions (user x is not in the plugdev group); see [http://developer.android.com/tools/device.html] usb:1-2\n');
    assert.equal(d.length, 1);
    assert.equal(d[0]!.state, 'no permissions');
  });
});

describe('parseWmSizeOutput', () => {
  it('parses physical size', () => {
    assert.deepEqual(parseWmSizeOutput('Physical size: 1080x2400\n'), { width: 1080, height: 2400 });
  });
  it('prefers override size', () => {
    assert.deepEqual(parseWmSizeOutput('Physical size: 1080x2400\r\nOverride size: 720x1600\r\n'), { width: 720, height: 1600 });
  });
  it('returns null for garbage', () => {
    assert.equal(parseWmSizeOutput('error: device offline'), null);
    assert.equal(parseWmSizeOutput(''), null);
  });
});

const XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example" content-desc="" clickable="false" enabled="true" focusable="false" scrollable="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Sign &amp; Go" resource-id="com.example:id/login" class="android.widget.Button" package="com.example" content-desc="" clickable="true" enabled="true" focusable="true" scrollable="false" bounds="[100,200][500,320]" />
    <node index="1" text="" resource-id="" class="android.widget.ImageView" package="com.example" content-desc="Menu &quot;open&quot;" clickable="true" enabled="true" focusable="true" scrollable="false" bounds="[10,20][110,120]" />
    <node index="2" text="" resource-id="" class="android.view.View" package="com.example" content-desc="" clickable="false" enabled="true" focusable="false" scrollable="false" bounds="[0,0][0,0]" />
    <node index="3" text="bad" class="android.view.View" bounds="oops" />
  </node>
</hierarchy>
UI hierchary dumped to: /dev/tty`;

describe('parseUiAutomatorXml', () => {
  it('parses nodes with bounds, text, id and class', () => {
    const els = parseUiAutomatorXml(XML);
    assert.equal(els.length, 4); // root, button, image, zero-size view (bad bounds skipped)
    const button = els.find((e) => e.selector === 'com.example:id/login')!;
    assert.equal(button.textPreview, 'Sign & Go');
    assert.equal(button.tagName, 'android.widget.Button');
    assert.equal(button.componentName, 'Button');
    assert.deepEqual(button.boundingBox, { x: 100, y: 200, width: 400, height: 120 });
    assert.equal(button.computedStyles?.['clickable'], 'true');
  });

  it('decodes entities in content-desc and uses it as preview', () => {
    const img = parseUiAutomatorXml(XML).find((e) => e.tagName === 'android.widget.ImageView')!;
    assert.equal(img.textPreview, 'Menu "open"');
    assert.equal(img.selector, 'android.widget.ImageView[10,20]');
  });

  it('onlyUseful drops structural nodes', () => {
    const els = parseUiAutomatorXml(XML, { onlyUseful: true });
    assert.equal(els.length, 2);
  });

  it('returns [] for empty/invalid XML', () => {
    assert.deepEqual(parseUiAutomatorXml(''), []);
    assert.deepEqual(parseUiAutomatorXml('ERROR: null root node returned by UiTestAutomationBridge.'), []);
  });

  it('parseBounds handles invalid input', () => {
    assert.equal(parseBounds('nope'), null);
    assert.deepEqual(parseBounds('[1,2][4,8]'), { x: 1, y: 2, width: 3, height: 6 });
  });
});

describe('key/text helpers', () => {
  it('normalizes key codes', () => {
    assert.equal(normalizeKeyCode('back'), 'KEYCODE_BACK');
    assert.equal(normalizeKeyCode('KEYCODE_HOME'), 'KEYCODE_HOME');
    assert.equal(normalizeKeyCode('recents'), 'KEYCODE_APP_SWITCH');
    assert.equal(normalizeKeyCode('66'), '66');
    assert.equal(normalizeKeyCode(4), '4');
    assert.equal(normalizeKeyCode('a; rm -rf /'), null);
    assert.equal(normalizeKeyCode(''), null);
  });
  it('escapes input text safely', () => {
    assert.equal(escapeInputText('hello world'), "'hello%sworld'");
    assert.equal(escapeInputText("it's; $(x)"), `'it'\\''s;%s$(x)'`);
  });
});

describe('DeviceSimulatorService', () => {
  const sim = new DeviceSimulatorService();

  it('lists the built-in presets', () => {
    const ids = sim.listPresets().map((p) => p.id);
    assert.ok(ids.includes('pixel-9'));
    assert.ok(ids.includes('iphone-16-pro'));
  });

  it('computes portrait viewport', () => {
    const v = sim.computeViewport('pixel-9');
    assert.equal(v.width, 412);
    assert.equal(v.height, 923);
    assert.equal(v.orientation, 'portrait');
    assert.equal(v.pixelWidth, Math.round(412 * 2.625));
    assert.equal(v.colorScheme, 'light');
    assert.match(v.userAgent, /Android/);
    assert.deepEqual(v.safeArea, { top: 52, right: 0, bottom: 24, left: 0 });
  });

  it('rotates dimensions and safe-area in landscape', () => {
    const v = sim.computeViewport('iphone-16-pro', { orientation: 'landscape', colorScheme: 'dark' });
    assert.equal(v.width, 874);
    assert.equal(v.height, 402);
    assert.equal(v.colorScheme, 'dark');
    assert.equal(v.hasDynamicIsland, true);
    assert.deepEqual(v.safeArea, { top: 0, right: 62, bottom: 21, left: 62 });
    assert.match(v.userAgent, /iPhone/);
  });

  it('iPhone SE has no side insets in landscape', () => {
    const v = sim.computeViewport('iphone-se', { orientation: 'landscape' });
    assert.deepEqual(v.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });
  });

  it('throws for unknown presets', () => {
    assert.throws(() => sim.computeViewport('nope'), /Unknown device preset/);
  });

  it('manages custom presets', () => {
    const s = new DeviceSimulatorService();
    const p = s.addCustomPreset({ name: 'My Phone 1', width: 360, height: 780.4, dpr: 3 });
    assert.equal(p.id, 'custom-my-phone-1');
    assert.equal(p.isCustom, true);
    assert.equal(p.height, 780);
    assert.match(p.userAgent, /Android/);
    assert.equal(s.listCustomPresets().length, 1);
    assert.equal(s.computeViewport(p.id, { orientation: 'landscape' }).width, 780);
    assert.equal(s.removeCustomPreset(p.id), true);
    assert.equal(s.getPreset(p.id), undefined);
  });

  it('validates custom presets', () => {
    const s = new DeviceSimulatorService();
    assert.throws(() => s.addCustomPreset({ name: ' ', width: 100, height: 100 }), RangeError);
    assert.throws(() => s.addCustomPreset({ name: 'x', width: -1, height: 100 }), RangeError);
    assert.throws(() => s.addCustomPreset({ name: 'x', width: 100, height: NaN }), RangeError);
    assert.throws(() => s.addCustomPreset({ name: 'x', width: 100, height: 100, id: 'pixel-9' }), /collides/);
  });

  it('does not leak internal state via returned objects', () => {
    const s = new DeviceSimulatorService();
    s.listPresets()[0]!.width = 1;
    assert.equal(s.getPreset('pixel-9')!.width, 412);
  });
});

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

describe('AdbClient', () => {
  it('degrades gracefully when adb is missing', async () => {
    const exec: ExecFn = async () => ({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), errorCode: 'ENOENT' });
    const client = new AdbClient({ exec, localAppData: 'C:/does-not-exist' });
    assert.equal(await client.isAvailable(), false);
    assert.deepEqual(await client.listDevices(), []);
    assert.equal(await client.getScreenSize('x'), null);
    assert.deepEqual(await client.dumpUiTree('x'), []);
    const shot = await client.captureScreenPngResult('x');
    assert.equal(shot.ok, false);
    assert.equal(shot.error, ADB_MISSING_MESSAGE);
    assert.equal((await client.captureScreenPng('x')).length, 0);
    const tap = await client.sendTap('x', 1, 2);
    assert.equal(tap.ok, false);
    assert.equal(tap.message, ADB_MISSING_MESSAGE);
  });

  it('lists devices and enriches them', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_file, args) => {
      calls.push(args);
      const joined = args.join(' ');
      if (joined === 'version') return ok('Android Debug Bridge version 1.0.41');
      if (joined === 'devices -l') return ok('List of devices attached\nABC device usb:1 model:Pixel_9\nDEF unauthorized\n');
      if (joined.endsWith('wm size')) return ok('Physical size: 1080x2424\n');
      if (joined.endsWith('getprop ro.build.version.release')) return ok('15\n');
      return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('boom') };
    };
    const client = new AdbClient({ exec });
    const devices = await client.listDevices();
    assert.equal(devices.length, 2);
    assert.deepEqual(devices[0], {
      serial: 'ABC',
      model: 'Pixel 9',
      state: 'device',
      androidVersion: '15',
      screenWidth: 1080,
      screenHeight: 2424,
    });
    assert.equal(devices[1]!.androidVersion, undefined);
  });

  it('builds correct input commands', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_f, args) => {
      calls.push(args);
      return ok();
    };
    const client = new AdbClient({ exec });
    await client.sendTap('S', 10.4, 20.6);
    await client.sendSwipe('S', 1, 2, 3, 4, 250);
    await client.sendText('S', 'a b');
    await client.sendKeyEvent('S', 'back');
    await client.setDarkMode('S', true);
    await client.setOrientation('S', true);
    const cmds = calls.slice(1).map((a) => a.join(' '));
    assert.deepEqual(cmds, [
      '-s S shell input tap 10 21',
      '-s S shell input swipe 1 2 3 4 250',
      "-s S shell input text 'a%sb'",
      '-s S shell input keyevent KEYCODE_BACK',
      '-s S shell cmd uimode night yes',
      '-s S shell settings put system accelerometer_rotation 0',
      '-s S shell settings put system user_rotation 1',
    ]);
  });

  it('rejects invalid input without calling adb', async () => {
    let called = 0;
    const exec: ExecFn = async () => {
      called++;
      return ok();
    };
    const client = new AdbClient({ exec });
    assert.equal((await client.sendText('S', 'häh')).ok, false);
    assert.equal((await client.sendKeyEvent('S', 'a;b')).ok, false);
    assert.equal((await client.sendTap('S', NaN, 1)).ok, false);
    assert.equal(called, 0);
  });

  it('captures PNG and validates signature', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('data')]);
    const good: ExecFn = async (_f, args) => (args[0] === 'version' ? ok('v') : { code: 0, stdout: png, stderr: Buffer.alloc(0) });
    const bad: ExecFn = async (_f, args) => (args[0] === 'version' ? ok('v') : ok('not a png'));
    assert.deepEqual((await new AdbClient({ exec: good }).captureScreenPngResult('S')).png, png);
    const res = await new AdbClient({ exec: bad }).captureScreenPngResult('S');
    assert.equal(res.ok, false);
    assert.match(res.error!, /invalid PNG/);
  });

  it('dumps the UI tree via uiautomator', async () => {
    const exec: ExecFn = async (_f, args) => {
      const j = args.join(' ');
      if (j === 'version') return ok('v');
      if (j.includes('uiautomator dump')) return ok('UI hierchary dumped to: x');
      if (j.includes('exec-out cat')) return ok(XML);
      return ok();
    };
    const tree = await new AdbClient({ exec }).dumpUiTree('S');
    assert.equal(tree.length, 2);
  });

  it('reports command failures cleanly', async () => {
    const exec: ExecFn = async (_f, args) =>
      args[0] === 'version' ? ok('v') : { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('error: device offline\n') };
    const res = await new AdbClient({ exec }).sendTap('S', 1, 1);
    assert.deepEqual(res, { ok: false, message: 'Tap failed: error: device offline' });
  });
});

describe('decodeXmlEntities', () => {
  it('keeps out-of-range numeric entities instead of throwing', () => {
    assert.equal(decodeXmlEntities('a&#x110000;b&#99999999999;c&#65;'), 'a&#x110000;b&#99999999999;cA');
    assert.doesNotThrow(() => parseUiAutomatorXml('<hierarchy><node text="&#x110000;" bounds="[0,0][100,100]" class="Text"/></hierarchy>'));
  });

  it('reads attributes in single quotes (Android uses them when the value contains a double quote)', () => {
    const [el] = parseUiAutomatorXml(`<hierarchy><node index="0" text='it&apos;s "x" a=b &lt;c&gt;' resource-id="id/t" class="android.widget.EditText" bounds="[0,0][100,40]" /></hierarchy>`);
    assert.equal(el!.textPreview, `it's "x" a=b <c>`);
    assert.equal(el!.tagName, 'android.widget.EditText');
  });
});
