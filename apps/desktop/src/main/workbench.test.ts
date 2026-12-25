import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setLanguage, type UIAnnotation } from '@visual-workbench/core';
import { buildHandoffText, dataUrlImage, type HandoffContext } from './chatHandoff.js';
import { mergeKnownProjects, readMirrorSidecars } from './knownProjects.js';
import { mirrorPathFor, safeLocalPath, shQuote } from './remoteMirror.js';
import { EMBED_BLACK_CSS, EMBED_FULL_COMPOSER_JS, T3Embed, environmentIdFromT3Url, threadIdFromT3Url, type T3EmbedDeps } from './t3Embed.js';
import { failLoadRetryDelayMs, frameworkHasHmr, isLocalPreviewUrl, shouldRecoverBlankPage } from './previewRecovery.js';
import { injectReload, isInside, parseArgs } from './wbServe.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const annotation = (over: Partial<UIAnnotation>): UIAnnotation => ({
  id: 'D1',
  author: 'user',
  surface: 'desktop',
  deviceLabel: '1920×1080',
  routeOrActivity: '/inbox',
  rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
  comment: '',
  status: 'open',
  selectedForPrompt: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const ctx = (over: Partial<HandoffContext> = {}): HandoffContext => ({
  projectPath: 'C:\\p',
  framework: 'web-generic',
  devStatus: 'running',
  devCommand: 'wb-serve',
  desktopUrl: 'http://localhost:5190/',
  mobileUrl: null,
  mobileDevice: 'Pixel 9 portrait',
  remote: null,
  mcpPort: 45910,
  ...over,
});

describe('chat handoff text', () => {
  beforeEach(() => setLanguage('de'));
  afterEach(() => setLanguage('en'));
  it('is English by default', () => {
    setLanguage('en');
    const text = buildHandoffText({
      ctx: ctx(),
      annotations: [annotation({ id: 'M1', surface: 'mobile', kind: 'change', comment: 'Bigger' })],
      images: [],
      imageIndex: new Map(),
    });
    assert.match(text, /Please work on this marker from the preview \(1× Change\):/);
    assert.match(text, /\[M1\] CHANGE – Please change \(see comment\)/);
    assert.match(text, /Comment: “Bigger”/);
    assert.match(text, /Workbench MCP active \(port 45910\)/);
  });
  it('lists every marking with its kind meaning, comment and image number', () => {
    const text = buildHandoffText({
      ctx: ctx(),
      annotations: [
        annotation({ id: 'D1', kind: 'dislike' }),
        annotation({ id: 'M1', surface: 'mobile', kind: 'change', comment: 'Button größer\nund blau' }),
        annotation({ id: 'D2', kind: 'like' }),
      ],
      images: [{ name: 'a.png', mime: 'image/png', base64: 'x', caption: 'Ausschnitt D1' }],
      imageIndex: new Map([['D1', 1]]),
      extraText: 'Bitte zügig',
    });
    assert.ok(text.startsWith('Bitte zügig'));
    assert.match(text, /3 Markierungen .*1× Gefällt nicht, 1× Ändern, 1× Gut so/);
    assert.match(text, /\[D1\] GEFÄLLT NICHT – /);
    assert.match(text, /Bild 1/);
    assert.match(text, /Kommentar: „Button größer \/ und blau“/);
    assert.match(text, /„Gut so“-Stellen bitte unverändert lassen/);
    assert.match(text, /Workbench-MCP aktiv \(Port 45910\)/);
  });

  it('tells a remote agent not to run preview work on the server', () => {
    const text = buildHandoffText({
      ctx: ctx({
        mcpPort: null,
        remote: {
          environmentId: 'e',
          label: 'vmd',
          host: 'h',
          user: 'root',
          port: 22,
          remotePath: '/home/dev/projects/x',
          localPath: 'C:\\m\\x',
          status: 'live',
          detail: '',
          filesSynced: 1,
          lastChangeAt: null,
        },
      }),
      annotations: [annotation({ comment: 'zu eng' })],
      images: [],
      imageIndex: new Map(),
    });
    assert.match(text, /\/home\/dev\/projects\/x auf vmd/);
    assert.match(text, /KEINE Dev-Server/);
    assert.doesNotMatch(text, /Workbench-MCP/);
    // Missing kind on old data = „Ändern".
    assert.match(text, /\[D1\] ÄNDERN/);
  });

  it('parses image data URLs', () => {
    assert.deepEqual(dataUrlImage('data:image/jpeg;base64,QUJD'), { mime: 'image/jpeg', base64: 'QUJD', ext: 'jpg' });
    assert.equal(dataUrlImage('data:text/plain;base64,QUJD'), null);
    assert.equal(dataUrlImage(undefined), null);
  });
});

describe('T3 URLs', () => {
  it('extracts environment and thread ids', () => {
    const env = '47532c04-4303-4d29-a4f6-51104bf4e14e';
    const thread = 'f8425cfc-07b8-443c-b1f2-b67ff2e99133';
    const url = `http://127.0.0.1:3773/${env}/${thread}`;
    assert.equal(threadIdFromT3Url(url, 'http://127.0.0.1:3773'), thread);
    assert.equal(environmentIdFromT3Url(url, 'http://127.0.0.1:3773'), env);
    assert.equal(environmentIdFromT3Url('http://127.0.0.1:3773/settings/general', 'http://127.0.0.1:3773'), null);
  });

  it('keeps T3 embedded composer in full desktop mode on narrow panels', () => {
    const calls: string[] = [];
    class FakeMediaQueryList {
      constructor(public media: string, private _matches: boolean) {}
      get matches(): boolean {
        return this._matches;
      }
    }
    const cachedCompact = new FakeMediaQueryList('(max-width: 639px)', true);
    const cachedDark = new FakeMediaQueryList('(prefers-color-scheme: dark)', true);
    const fakeWindow = {
      MediaQueryList: FakeMediaQueryList,
      matchMedia: (q: string) => {
        calls.push(q);
        return new FakeMediaQueryList(q, true);
      },
    };
    const fn = new Function('window', 'document', EMBED_FULL_COMPOSER_JS);
    fn(fakeWindow, undefined);
    fn(fakeWindow, undefined); // idempotent
    assert.equal(fakeWindow.matchMedia('(max-width: 639px)').matches, false);
    assert.equal(fakeWindow.matchMedia('(max-width: 639.98px)').matches, false);
    assert.equal(fakeWindow.matchMedia('(width < 40rem)').matches, false);
    assert.equal(fakeWindow.matchMedia('(prefers-color-scheme: dark)').matches, true);
    assert.equal(fakeWindow.matchMedia('(max-width: 767px)').matches, true);
    assert.equal(cachedCompact.matches, false);
    assert.equal(cachedDark.matches, true);
    assert.deepEqual(calls, ['(prefers-color-scheme: dark)', '(max-width: 767px)']);
    assert.match(EMBED_BLACK_CSS, /\[data-chat-composer-mobile-collapsed="true"\]>\[data-chat-composer-body="true"\]\{display:block!important\}/);
    assert.match(EMBED_BLACK_CSS, /\[data-chat-composer-transition-prompt="true"\].*display:none!important/);
  });
});

describe('T3 direct server connection', () => {
  it('reads the server port from server-runtime.json', async () => {
    const { parseRemotePort } = await import('./t3Direct.js');
    assert.equal(parseRemotePort('{"port":3773,"origin":"http://127.0.0.1:3773"}'), 3773);
    assert.equal(parseRemotePort('{"origin":"http://127.0.0.1:4100"}'), 4100);
    assert.equal(parseRemotePort('{}'), null);
    assert.equal(parseRemotePort('garbage'), null);
  });

  it('extracts the pairing token from t3 pair output', async () => {
    const { parsePairToken } = await import('./t3Direct.js');
    assert.equal(parsePairToken('Pair URL: http://x/pair#token=abcDEF_123-x\nToken: abcDEF_123-x'), 'abcDEF_123-x');
    assert.equal(parsePairToken('nothing'), null);
  });

  it('never launches T3 Code when the local app goes away', () => {
    let launches = 0;
    const sync = {
      isDesktopAppRunning: () => false,
      launchDesktopApp: () => {
        launches++;
        return true;
      },
    };
    const embed = new T3Embed({ sync, userDataDir: os.tmpdir(), log: () => undefined, onState: () => undefined } as unknown as T3EmbedDeps);
    (embed as unknown as { update(p: object): void }).update({ phase: 'ready' });
    (embed as unknown as { handleServerExited(): void }).handleServerExited();
    embed.dispose();
    assert.equal(launches, 0);
    assert.equal(embed.getState().phase, 'offline');
  });
});

describe('T3 SSH tunnel discovery', async () => {
  const { parseSshTunnels } = await import('./t3Environments.js');

  it('parses standard, bind-address, compact -L and trailing-option ssh tunnel commands', () => {
    const parsed = parseSshTunnels([
      'ssh.exe -N -L 51234:127.0.0.1:3773 root@dev.example.com',
      'ssh.exe -L 127.0.0.1:52345:127.0.0.1:3773 root@1.2.3.4 -o ServerAliveInterval=15',
      'ssh.exe -L53456:localhost:3773 -N user@example.com -T',
      'ssh.exe root@ignored.example.com',
    ]);
    assert.deepEqual(parsed, [
      { localPort: 51234, user: 'root', host: 'dev.example.com' },
      { localPort: 52345, user: 'root', host: '1.2.3.4' },
      { localPort: 53456, user: 'user', host: 'example.com' },
    ]);
  });
});

describe('remote mirror helpers', () => {
  it('keeps mirrored paths inside the mirror', () => {
    const root = path.join(os.tmpdir(), 'wb-mirror-root');
    assert.equal(safeLocalPath(root, 'app/web_ui/src/a.css'), path.join(root, 'app', 'web_ui', 'src', 'a.css'));
    assert.equal(safeLocalPath(root, '../evil'), null);
    assert.equal(safeLocalPath(root, 'a/../../evil'), null);
    assert.equal(safeLocalPath(root, 'C:/Windows/x'), null);
    assert.equal(safeLocalPath(root, '/etc/passwd'), null);
    assert.equal(safeLocalPath(root, ''), null);
  });

  it('derives a stable, safe mirror folder', () => {
    const a = mirrorPathFor('C:\\base', { label: 'dev server', host: '1.2.3.4' }, '/home/dev/projects/Acme-v2');
    const b = mirrorPathFor('C:\\base', { label: 'dev server', host: '1.2.3.4' }, '/home/dev/projects/Acme-v2');
    assert.equal(a, b);
    assert.match(path.basename(a), /^Acme-v2-[0-9a-f]{6}$/);
    assert.equal(path.basename(path.dirname(a)), 'dev_server');
  });

  it('quotes shell arguments', () => {
    assert.equal(shQuote("it's"), "'it'\\''s'");
  });
});

describe('wb-serve', () => {
  it('parses arguments', () => {
    const o = parseArgs(['--port', '5191', '--watch', 'src', '--watch', 'fonts', '--build', 'python b.py {out}/index.html']);
    assert.equal(o.port, 5191);
    assert.deepEqual(o.watch, ['src', 'fonts']);
    assert.equal(o.build, 'python b.py {out}/index.html');
    assert.throws(() => parseArgs(['--port', '0']));
    assert.throws(() => parseArgs(['--nope']));
  });

  it('injects the reload client once', () => {
    const html = injectReload('<html><body><p>x</p></body></html>');
    assert.match(html, /\/__wb\/events.*<\/body>/s);
    assert.equal(injectReload(html), html);
    assert.match(injectReload('<p>no body</p>'), /\/__wb\/events/);
    const tricky = injectReload(`<body><script>var t='<\/body>';var u="</body>";</script></body>`);
    assert.ok(tricky.indexOf('/__wb/events') > tricky.indexOf('var u='), 'snippet must go before the real closing body');
  });

  it('rejects paths outside the served folder', () => {
    const root = path.join(os.tmpdir(), 'site');
    assert.ok(isInside(root, path.join(root, 'a', 'b.html')));
    assert.ok(isInside(root, root));
    assert.ok(!isInside(root, path.join(os.tmpdir(), 'site2', 'x')));
    assert.ok(!isInside(root, path.join(root, '..', 'x')));
  });

  it('serves, builds and pushes a reload after a file change', { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-serve-test-'));
    writeFileSync(path.join(dir, 'src.txt'), 'v1');
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const build = `"${process.execPath}" -e "const fs=require('fs');fs.writeFileSync(process.argv[1],'<body>'+fs.readFileSync('src.txt','utf8')+'</body>')" "{out}/index.html"`;
    const child = spawn(process.execPath, [path.join(here, 'wbServe.js'), '--port', String(port), '--watch', '.', '--build', build], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const waitFor = async (re: RegExp, ms = 15_000): Promise<void> => {
      const end = Date.now() + ms;
      while (!re.test(out)) {
        if (Date.now() > end) throw new Error(`timeout waiting for ${re} – output:\n${out}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const get = (p: string): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: p }, (res) => {
            let body = '';
            res.on('data', (c: Buffer) => (body += c.toString()));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          })
          .on('error', reject);
      });
    try {
      await waitFor(/Local:\s+http:\/\/localhost:\d+\//);
      const first = await get('/');
      assert.equal(first.status, 200);
      assert.match(first.body, /<body>v1<script>/);
      assert.equal((await get('/..%2f..%2fwindows%2fwin.ini')).status, 403);

      const reloaded = new Promise<void>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/__wb/events' }, (res) => {
          res.on('data', (c: Buffer) => {
            if (c.toString().includes('data: reload')) {
              req.destroy();
              resolve();
            }
          });
        });
        req.on('error', (err) => ((err as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(err)));
      });
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(path.join(dir, 'src.txt'), 'v2');
      await reloaded;
      assert.match((await get('/')).body, /<body>v2<script>/);
      assert.match(out, /Reloading page \(\d+ ms\)/);
    } finally {
      child.kill();
      await new Promise((r) => setTimeout(r, 200));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Aufs Handy (adb deploy)', async () => {
  const { localPortOf, deviceUrlFor, findApks, parseBadgingPackage, isAdbAddress } = await import('./adbDeploy.js');
  const { AdbCli } = await import('./adbCli.js');

  it('only forwards PC-local URLs and maps them for the phone', () => {
    assert.equal(localPortOf('http://localhost:5190/'), 5190);
    assert.equal(localPortOf('http://127.0.0.1:5173/app?x=1'), 5173);
    assert.equal(localPortOf('http://0.0.0.0:3000'), 3000);
    assert.equal(localPortOf('http://localhost/'), 80);
    assert.equal(localPortOf('https://example.com:8443/'), null);
    assert.equal(localPortOf('file:///C:/x.html'), null);
    assert.equal(localPortOf('nonsense'), null);
    assert.equal(deviceUrlFor('http://0.0.0.0:3000/a'), 'http://localhost:3000/a');
    assert.equal(deviceUrlFor('http://localhost:5190/'), 'http://localhost:5190/');
  });

  it('finds built APKs newest first, skips dependencies and test APKs', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-apk-'));
    try {
      const mk = (rel: string, ageMs: number) => {
        const f = path.join(dir, rel);
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, 'apk');
        const t = new Date(Date.now() - ageMs);
        utimesSync(f, t, t);
      };
      mk('app/build/app/outputs/flutter-apk/app-debug.apk', 60_000);
      mk('app/build/app/outputs/flutter-apk/app-release.apk', 1_000);
      mk('app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk', 0);
      mk('node_modules/some-lib/fixture.apk', 0);
      const found = findApks(dir).map((a) => path.relative(dir, a.path).replace(/\\/g, '/'));
      assert.deepEqual(found, [
        'app/build/app/outputs/flutter-apk/app-release.apk',
        'app/build/app/outputs/flutter-apk/app-debug.apk',
        'app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists a WLAN phone only once (mDNS name + IP:port)', async () => {
    const { dedupeWirelessDevices } = await import('./adbCli.js');
    const phone = { model: 'SM_S921B', state: 'device', androidVersion: '16', screenWidth: 1080, screenHeight: 2340 };
    const out = dedupeWirelessDevices([
      { serial: '192.168.1.23:34359', ...phone },
      { serial: 'adb-RFCY40H19PB-6EwFBe._adb-tls-connect._tcp', ...phone },
      { serial: 'R58M123', ...phone },
    ]);
    assert.deepEqual(out.map((d) => d.serial), ['192.168.1.23:34359', 'R58M123']);
    // Without an IP:port twin, the mDNS entry stays.
    assert.equal(dedupeWirelessDevices([{ serial: 'adb-RFCY40H19PB-6EwFBe._adb-tls-connect._tcp', ...phone }]).length, 1);
  });

  it('parses aapt output and WLAN addresses', () => {
    assert.equal(parseBadgingPackage("package: name='de.acme.mail' versionCode='3' versionName='1.0'\nsdkVersion:'24'"), 'de.acme.mail');
    assert.equal(parseBadgingPackage('ERROR'), null);
    assert.ok(isAdbAddress('192.168.1.42:37115'));
    assert.ok(isAdbAddress('pixel.local:5555'));
    assert.ok(!isAdbAddress('192.168.1.42'));
    assert.ok(!isAdbAddress('a b:1'));
  });

  it('sends the right adb commands (scripted fake adb)', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-fakeadb-'));
    const logFile = path.join(dir, 'calls.log');
    const fake = path.join(dir, 'fake-adb.cjs');
    writeFileSync(
      fake,
      `const fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(logFile)},JSON.stringify(a)+'\\n');
const j=a.join(' ');
if(a[0]==='devices'){process.stdout.write('List of devices attached\\nR58M123 device product:x model:Galaxy_S21 device:o transport_id:1\\n');}
else if(j.includes('getprop')){process.stdout.write('14\\n');}
else if(j.includes('wm size')){process.stdout.write('Physical size: 1080x2400\\n');}
else if(a.includes('install')){process.stdout.write('Performing Streamed Install\\nSuccess\\n');}
else if(a[0]==='connect'){process.stdout.write('connected to '+a[1]+'\\n');}
else if(a[0]==='pair'){process.stdout.write('Successfully paired to '+a[1]+'\\n');}
else if(j.includes('resolve-activity')){process.stdout.write(j.includes('de.acme.mail')?'priority=0 isDefault=false\\nde.acme.mail/.Main$Start\\n':'No activity found\\n');}
else if(j.includes('am start')){process.stdout.write('Starting: Intent { act=android.intent.action.VIEW }\\n');}
`,
    );
    try {
      const adb = new AdbCli(process.execPath, [fake]);
      const devices = await adb.listDevices();
      assert.equal(devices[0]?.serial, 'R58M123');
      assert.equal(devices[0]?.state, 'device');
      await adb.reverse('R58M123', 5190);
      await adb.openUrl('R58M123', 'http://localhost:5190/?a=1&b=2');
      await adb.install('R58M123', path.join(dir, 'app debug.apk'));
      await adb.launchPackage('R58M123', 'de.acme.mail');
      await adb.launchPackage('R58M123', 'de.acme.other');
      await adb.pair('192.168.0.5:40001', '123456');
      await adb.connect('192.168.0.5:5555');
      await assert.rejects(adb.reverse('R58M123; rm -rf /', 1), /Seriennummer/);
      await assert.rejects(adb.openUrl('R58M123', 'javascript:alert(1)'), /http/);
      await assert.rejects(adb.launchPackage('R58M123', 'x; reboot'), /Paketname/);
      await assert.rejects(adb.pair('192.168.0.5:40001', '12'), /6 Ziffern/);
      const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
      const has = (args: string[]) => calls.some((c) => JSON.stringify(c) === JSON.stringify(args));
      assert.ok(has(['-s', 'R58M123', 'reverse', 'tcp:5190', 'tcp:5190']));
      assert.ok(has(['-s', 'R58M123', 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', "'http://localhost:5190/?a=1&b=2'"]));
      assert.ok(has(['-s', 'R58M123', 'install', '-r', '-t', path.join(dir, 'app debug.apk')]));
      assert.ok(has(['-s', 'R58M123', 'shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-n', "'de.acme.mail/.Main$Start'"]));
      assert.ok(has(['-s', 'R58M123', 'shell', 'monkey', '-p', 'de.acme.other', '-c', 'android.intent.category.LAUNCHER', '1']));
      assert.ok(!has(['-s', 'R58M123', 'shell', 'monkey', '-p', 'de.acme.mail', '-c', 'android.intent.category.LAUNCHER', '1']));
      assert.ok(has(['pair', '192.168.0.5:40001', '123456']));
      assert.ok(has(['connect', '192.168.0.5:5555']));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('knownProjects merge & mirror sidecars', () => {
  it('reads .wb-remote.json sidecars and deduplicates mirror paths from local T3 projects', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-known-'));
    const mirrorBase = path.join(tmp, 'remote-mirrors');
    const envDir = path.join(mirrorBase, 'Dev_VPS');
    const acmeV2Dir = path.join(envDir, 'Acme-v2-c464c7');
    const acme20Dir = path.join(envDir, 'Acme-2.0-5ec7de');
    const localDir = path.join(tmp, 'Ai');
    mkdirSync(acmeV2Dir, { recursive: true });
    mkdirSync(acme20Dir, { recursive: true });
    mkdirSync(localDir, { recursive: true });
    writeFileSync(`${acmeV2Dir}.wb-remote.json`, JSON.stringify({ environmentId: 'env-1', remoteRoot: '/home/dev/projects/Acme-v2' }));
    writeFileSync(`${acme20Dir}.wb-remote.json`, JSON.stringify({ environmentId: 'env-1', remoteRoot: '/home/dev/projects/Acme-2.0' }));
    try {
      const sidecars = readMirrorSidecars(mirrorBase, [{ environmentId: 'env-1', label: 'Dev VPS' }]);
      assert.equal(sidecars.length, 2);
      const merged = mergeKnownProjects({
        remote: [
          {
            id: 't3r:env-1:p1',
            title: 'Acme-v2',
            path: acmeV2Dir,
            source: 't3-code',
            remoteEnvironmentId: 'env-1',
            remoteLabel: 'Dev VPS',
            remotePath: '/home/dev/projects/Acme-v2',
          },
        ],
        mirrorSidecars: sidecars,
        localT3: [
          { id: 't3:dup', title: 'Acme-v2-c464c7', path: acmeV2Dir, source: 't3-code', t3Kind: 'project' },
          { id: 't3:ai', title: 'Ai', path: localDir, source: 't3-code', t3Kind: 'project' },
        ],
        recentPaths: [acme20Dir, localDir],
        mirrorBase,
      });
      assert.deepEqual(
        merged.map((e) => [e.title, e.remoteLabel ?? null]),
        [
          ['Acme-v2', 'Dev VPS'],
          ['Acme-2.0', 'Dev VPS'],
          ['Ai', null],
        ],
      );

      // strictT3: exact 1:1 mirror of T3 projects – stale recentPaths & deleted remote sidecars are excluded.
      const strict = mergeKnownProjects({
        remote: [
          {
            id: 't3r:env-1:p1',
            title: 'Acme-v2',
            path: acmeV2Dir,
            source: 't3-code',
            remoteEnvironmentId: 'env-1',
            remoteLabel: 'Dev VPS',
            remotePath: '/home/dev/projects/Acme-v2',
          },
        ],
        mirrorSidecars: sidecars,
        localT3: [{ id: 't3:ai', title: 'Ai', path: localDir, source: 't3-code', t3Kind: 'project' }],
        recentPaths: [path.join(tmp, 'deleted-old-project'), localDir],
        mirrorBase,
        strictT3: true,
        loadedRemoteEnvs: new Set(['env-1']),
        pathExists: () => true,
      });
      assert.deepEqual(
        strict.map((e) => [e.title, e.remoteLabel ?? null]),
        [
          ['Acme-v2', 'Dev VPS'],
          ['Ai', null],
        ],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('preview recovery and reload guards', () => {
  it('never reloads loading SPAs, non-local URLs, media pages, or already-retried pages', () => {
    const base = {
      isLocalUrl: true,
      isLoading: false,
      devStatus: 'running',
      readyState: 'complete',
      textLength: 0,
      hasMediaOrControls: false,
      innerHtmlLength: 20,
      blankRetries: 0,
    };
    assert.equal(shouldRecoverBlankPage(base), true);
    assert.equal(shouldRecoverBlankPage({ ...base, isLocalUrl: false }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, isLoading: true }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, devStatus: 'starting' }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, readyState: 'interactive' }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, textLength: 1 }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, hasMediaOrControls: true }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, innerHtmlLength: 140 }), false);
    assert.equal(shouldRecoverBlankPage({ ...base, blankRetries: 1 }), false);
  });

  it('never force-reloads HMR frameworks after an AI edit', () => {
    assert.equal(frameworkHasHmr('vite'), true);
    assert.equal(frameworkHasHmr('next'), true);
    assert.equal(frameworkHasHmr('react'), true);
    assert.equal(frameworkHasHmr('web-generic'), false);
    assert.equal(frameworkHasHmr('unknown'), false);
  });

  it('uses fast retry delays on initial load failure and matches local URLs', () => {
    assert.equal(failLoadRetryDelayMs(0), 250);
    assert.equal(failLoadRetryDelayMs(1), 450);
    assert.equal(failLoadRetryDelayMs(2), 750);
    assert.equal(failLoadRetryDelayMs(50), 5000);
    assert.equal(isLocalPreviewUrl('http://localhost:5173/'), true);
    assert.equal(isLocalPreviewUrl('http://127.0.0.1:3000/app'), true);
    assert.equal(isLocalPreviewUrl('https://example.com/'), false);
  });
});

describe('ADB QR pairing and mDNS discovery', async () => {
  const { formatAdbQrPayload, ipOfAdbAddress, parseMdnsServices, pickConnectService, pickPairingService } = await import('./adbDeploy.js');

  it('formats WIFI:T:ADB QR payload cleanly', () => {
    assert.equal(formatAdbQrPayload('STUDIO-t3wb-1234', 'ab12cd34'), 'WIFI:T:ADB;S:STUDIO-t3wb-1234;P:ab12cd34;;');
    assert.equal(formatAdbQrPayload('bad;name', 'pw:1'), 'WIFI:T:ADB;S:badname;P:pw1;;');
  });

  it('parses adb mdns services across platform-tools formats and picks matching IP', () => {
    const out = [
      'List of discovered mdns services',
      'STUDIO-t3wb-1234\t_adb-tls-pairing._tcp\t192.168.1.42:37123',
      'adb-R5CX12345-xyz._adb-tls-connect._tcp.\t192.168.1.42:41567',
      'adb-OTHER-999\t_adb-tls-connect._tcp\t192.168.1.99:40000',
    ].join('\n');
    const services = parseMdnsServices(out);
    assert.equal(services.length, 3);
    const pair = pickPairingService(services, 'STUDIO-t3wb-1234');
    assert.equal(pair?.address, '192.168.1.42:37123');
    const conn = pickConnectService(services, ipOfAdbAddress(pair!.address));
    assert.equal(conn?.address, '192.168.1.42:41567');
  });
});

describe('dual whiteboard slots (collab vs ai)', async () => {
  const { WhiteboardStore, boardSlotOfKey, whiteboardSlotKey } = await import('./whiteboardStore.js');

  it('keeps collab and ai boards completely isolated under one project key', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'wb-slots-'));
    try {
      const store = new WhiteboardStore(tmp);
      const collabKey = whiteboardSlotKey('proj-abc', 'collab');
      const aiKey = whiteboardSlotKey('proj-abc', 'ai');
      assert.equal(collabKey, 'proj-abc');
      assert.equal(aiKey, 'proj-abc__ai');
      assert.equal(boardSlotOfKey(collabKey), 'collab');
      assert.equal(boardSlotOfKey(aiKey), 'ai');

      store.apply(collabKey, { nodes: [{ text: 'User idea' }] }, 'user');
      store.apply(aiKey, { nodes: [{ text: 'Step 1 done' }] }, 'ai');
      assert.equal(store.get(collabKey).nodes.length, 1);
      assert.equal(store.get(collabKey).nodes[0]!.text, 'User idea');
      assert.equal(store.get(aiKey).nodes.length, 1);
      assert.equal(store.get(aiKey).nodes[0]!.text, 'Step 1 done');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
