import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createWorkbenchMcpServer, WorkbenchRpcClient } from './index.js';

interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
const now = '2026-01-01T00:00:00.000Z';

function annotation(id: string, status = 'open', thumb?: string) {
  return {
    id,
    author: 'user',
    surface: 'desktop',
    deviceLabel: 'Desktop',
    routeOrActivity: '/',
    rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
    comment: `comment ${id}`,
    status,
    selectedForPrompt: true,
    createdAt: now,
    updatedAt: now,
    ...(thumb ? { thumbnailDataUrl: thumb } : {}),
  };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

describe('workbench MCP tools against a mock RPC server', () => {
  let http: Server;
  let baseUrl: string;
  let client: Client;
  const requests: Recorded[] = [];

  before(async () => {
    http = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const body = await readBody(req);
      requests.push({ method: req.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /health':
          return send(200, { ok: true });
        case 'GET /state':
          return send(200, {
            config: {
              projectPath: 'C:/app',
              framework: 'web-vite',
              layoutMode: 'auto',
              activeDesktopPresetId: 'fit',
              activeMobileProfileId: 'pixel-9',
              mobileOrientation: 'portrait',
              mobileBridgeMode: 'simulator',
              darkModePreview: false,
              t3Code: { autoVerifyAfterEdit: true },
            },
            devServer: { status: 'running' },
            annotations: [annotation('D1'), annotation('D2', 'resolved')],
            adbDevices: [],
            activeAdbSerial: null,
            desktopCurrentUrl: 'http://localhost:5173/',
            mobileCurrentUrl: 'http://localhost:5173/',
            mcpConnected: true,
            surfaces: {
              desktop: { url: 'http://localhost:5173/', page: '/', shows: 'live', version: null, source: '/home/dev/projects/Acme-v2' },
              mobile: { url: 'http://localhost:4100/', page: '/', shows: 'version', version: { id: 'r:old', name: 'Acme-2.0' }, source: '/home/dev/projects/Acme-2.0' },
            },
          });
        case 'GET /capture':
          return send(200, {
            surface: url.searchParams.get('surface'),
            pngBase64: PNG_B64,
            width: 1280,
            height: 720,
            deviceLabel: 'Desktop',
            urlOrActivity: '/',
            capturedAt: now,
          });
        case 'GET /inspect':
          return send(200, {
            surface: url.searchParams.get('surface'),
            urlOrActivity: '/',
            elements: [{ selector: '#root' }],
            consoleErrors: ['boom'],
          });
        case 'POST /interact': {
          const payload = body as { action: string };
          if (payload.action === 'navigate') return send(409, { error: 'navigation blocked' });
          return send(200, { ok: true, detail: `did ${payload.action}` });
        }
        case 'GET /annotations':
          return send(200, [annotation('D1', 'open', `data:image/png;base64,${PNG_B64}`)]);
        case 'POST /annotations/ai':
          return send(200, { ...annotation('AI-1'), author: 'ai', comment: (body as { comment: string }).comment });
        case 'POST /annotations/status': {
          const id = (body as { id: string }).id;
          return send(200, id === 'missing' ? null : annotation(id, (body as { status: string }).status));
        }
        case 'GET /versions':
          return send(200, {
            current: { name: 'Acme-v2', location: '/home/dev/projects/Acme-v2' },
            versions: [{ id: 'r:/home/dev/projects/Acme-2.0/out', name: 'Acme-2.0', kind: 'static', location: '/home/dev/projects/Acme-2.0/out', remote: true, modifiedAt: 1 }],
            view: { active: null, compare: null },
          });
        case 'POST /versions/show': {
          const b = body as { id?: string | null; compareId?: string | null };
          if (b.compareId === 'missing') return send(200, { ok: false, detail: 'Unbekannte Version: missing', view: { active: null, compare: null } });
          return send(200, { ok: true, detail: 'ok', view: { active: null, compare: b.compareId ? { id: b.compareId, name: 'Acme-2.0', url: 'http://localhost:1/' } : null } });
        }
        case 'POST /versions/diff': {
          const b = body as { a: string; b: string };
          if (b.b === 'missing') return send(200, { ok: false, detail: 'Unbekannte Version: missing' });
          return send(200, { ok: true, a: { name: 'live', source: '/x' }, b: { name: 'Acme-2.0', source: '/y' }, files: [{ path: 'src/a.ts', change: 'modified' }], diff: '-a\n+b', truncated: false });
        }
        case 'GET /wait-for-reload':
          return send(200, { reloaded: true, durationMs: 420, lastReloadAt: now, errorMessage: null });
        case 'POST /whiteboard/apply':
          return send(200, { ok: true, project: '/p', refs: { a: 'wb1' }, addedNodes: ['wb1', 'wb2'], addedEdges: ['e1'], updated: [], deleted: [], bounds: null, counts: { nodes: 2, edges: 1 } });
        default:
          return send(404, { error: 'not found' });
      }
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const rpc = new WorkbenchRpcClient({ baseUrl });
    const server = createWorkbenchMcpServer({ rpc });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  after(async () => {
    await client.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    requests.length = 0;
    return (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.find((c) => c.type === 'text')!.text!;

  it('registers all documented tools', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'workbench_add_ai_annotation',
      'workbench_capture_desktop',
      'workbench_capture_mobile',
      'workbench_diff_versions',
      'workbench_ensure_dev',
      'workbench_get_annotations',
      'workbench_get_errors',
      'workbench_get_state',
      'workbench_inspect_desktop',
      'workbench_inspect_mobile',
      'workbench_install_on_phone',
      'workbench_interact_desktop',
      'workbench_interact_mobile',
      'workbench_list_versions',
      'workbench_show_version',
      'workbench_update_annotation_status',
      'workbench_wait_for_reload',
      'workbench_whiteboard_add',
      'workbench_whiteboard_claim',
      'workbench_whiteboard_diagram',
      'workbench_whiteboard_edit',
      'workbench_whiteboard_get',
      'workbench_whiteboard_overview',
    ]);
  });

  it('builds a structured overview from sections', async () => {
    const sections = [{ title: 'Kennzahlen', color: 'green' as const, items: ['**12k** Views', { text: 'CTR 4 %', ref: 'ctr' }] }];
    const r = await call('workbench_whiteboard_overview', { sections, title: 'Report', sectionColumns: 2 });
    assert.ok(!r.isError);
    assert.equal(requests[0]!.path, '/whiteboard/apply');
    assert.deepEqual(requests[0]!.body, { sections, title: 'Report', sectionColumns: 2 });
  });

  it('draws a mermaid flowchart on the whiteboard', async () => {
    const r = await call('workbench_whiteboard_diagram', { mermaid: 'graph TD\nA-->B', title: 'Ablauf', board: 'ai' });
    assert.ok(!r.isError);
    assert.equal(requests[0]!.path, '/whiteboard/apply');
    assert.deepEqual(requests[0]!.body, { mermaid: 'graph TD\nA-->B', title: 'Ablauf', board: 'ai' });
    const out = JSON.parse(textOf(r));
    assert.equal(out.added, 2);
    assert.deepEqual(out.refs, { a: 'wb1' });
  });

  it('tells the AI how to work with the user in the Workbench', () => {
    const instructions = client.getInstructions() ?? '';
    assert.match(instructions, /together with you/);
    assert.ok(instructions.length < 1200, `instructions stay short (${instructions.length})`);
    assert.match(instructions, /Never build\/package/);
  });

  it('list_versions and show_version forward to the desktop', async () => {
    const list = JSON.parse(textOf(await call('workbench_list_versions', { refresh: true })));
    assert.equal(list.versions[0].name, 'Acme-2.0');
    assert.equal(requests[0]!.query['refresh'], 'true');
    const shown = await call('workbench_show_version', { compareId: 'r:/home/dev/projects/Acme-2.0/out' });
    assert.equal(shown.isError, undefined);
    assert.deepEqual(requests[0]!.body, { compareId: 'r:/home/dev/projects/Acme-2.0/out' });
    assert.equal(JSON.parse(textOf(shown)).view.compare.name, 'Acme-2.0');
    const missing = await call('workbench_show_version', { compareId: 'missing' });
    assert.equal(missing.isError, true);
    assert.equal((await call('workbench_show_version', {})).isError, true);
  });

  it('show_version can switch one preview only, diff_versions forwards', async () => {
    await call('workbench_show_version', { id: 'r:old', surface: 'mobile' });
    assert.deepEqual(requests[0]!.body, { id: 'r:old', surface: 'mobile' });
    const diff = JSON.parse(textOf(await call('workbench_diff_versions', { a: 'live', b: 'r:old', path: 'src' })));
    assert.deepEqual(requests[0]!.body, { a: 'live', b: 'r:old', path: 'src' });
    assert.equal(diff.files[0].path, 'src/a.ts');
    assert.equal((await call('workbench_diff_versions', { a: 'live', b: 'missing' })).isError, true);
  });

  it('get_state tells per preview which version and source folder the user sees', async () => {
    const data = JSON.parse(textOf(await call('workbench_get_state')));
    assert.equal(data.desktop.shows, 'live');
    assert.equal(data.mobile.shows, 'version');
    assert.equal(data.mobile.version, 'Acme-2.0');
    assert.equal(data.mobile.source, '/home/dev/projects/Acme-2.0');
  });

  it('get_state returns a summary', async () => {
    const r = await call('workbench_get_state');
    assert.equal(r.isError, undefined);
    const data = JSON.parse(textOf(r));
    assert.equal(data.devServer.status, 'running');
    assert.equal(data.annotations.open, 1);
    assert.deepEqual(data.annotations.openIds, ['D1']);
    assert.equal(data.mobile.profileId, 'pixel-9');
  });

  it('capture_desktop returns an image block + metadata without the base64', async () => {
    const r = await call('workbench_capture_desktop', { includeAnnotations: true });
    assert.equal(r.content[0]!.type, 'image');
    assert.equal(r.content[0]!.mimeType, 'image/png');
    assert.equal(r.content[0]!.data, PNG_B64);
    const meta = JSON.parse(textOf(r));
    assert.equal(meta.width, 1280);
    assert.equal(meta.pngBase64, undefined);
    assert.deepEqual(requests[0]!.query, { surface: 'desktop', includeAnnotations: 'true' });
  });

  it('capture_mobile targets the mobile surface', async () => {
    const r = await call('workbench_capture_mobile');
    assert.equal(r.content[0]!.type, 'image');
    assert.deepEqual(requests[0]!.query, { surface: 'mobile', includeAnnotations: 'false' });
  });

  it('inspect tools return structured JSON', async () => {
    const d = JSON.parse(textOf(await call('workbench_inspect_desktop')));
    assert.equal(d.surface, 'desktop');
    assert.deepEqual(d.consoleErrors, ['boom']);
    const m = JSON.parse(textOf(await call('workbench_inspect_mobile')));
    assert.equal(m.surface, 'mobile');
  });

  it('interact_desktop posts the payload with surface=desktop', async () => {
    const r = await call('workbench_interact_desktop', { action: 'click', x: 10, y: 20 });
    assert.equal(r.isError, undefined);
    assert.deepEqual(requests[0]!.body, { surface: 'desktop', action: 'click', x: 10, y: 20 });
    assert.equal(JSON.parse(textOf(r)).detail, 'did click');
  });

  it('interact_desktop accepts a target instead of coordinates', async () => {
    const r = await call('workbench_interact_desktop', { action: 'click', target: 'Speichern' });
    assert.equal(r.isError, undefined);
    assert.deepEqual(requests[0]!.body, { surface: 'desktop', action: 'click', target: 'Speichern' });
    const none = await call('workbench_add_ai_annotation', { surface: 'desktop', comment: 'x' });
    assert.equal(none.isError, true);
    assert.match(textOf(none), /target/);
  });

  it('interact_mobile supports swipe/keyevent/rotate/switch_device', async () => {
    assert.equal((await call('workbench_interact_mobile', { action: 'swipe', x: 1, y: 2, endX: 3, endY: 4 })).isError, undefined);
    assert.deepEqual(requests[0]!.body, { surface: 'mobile', action: 'swipe', x: 1, y: 2, endX: 3, endY: 4 });
    await call('workbench_interact_mobile', { action: 'keyevent', keyCode: 'back' });
    assert.equal((requests[0]!.body as Record<string, unknown>)["keyCode"], 'back');
    await call('workbench_interact_mobile', { action: 'rotate' });
    assert.equal((requests[0]!.body as Record<string, unknown>).action, 'rotate');
    await call('workbench_interact_mobile', { action: 'switch_device', deviceProfileId: 'iphone-se' });
    assert.equal((requests[0]!.body as Record<string, unknown>).deviceProfileId, 'iphone-se');
  });

  it('validates required interaction parameters before calling the RPC', async () => {
    const r = await call('workbench_interact_desktop', { action: 'click', x: 1 });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /requires: y/);
    assert.equal(requests.length, 0);
    const r2 = await call('workbench_interact_mobile', { action: 'switch_device' });
    assert.equal(r2.isError, true);
    assert.match(textOf(r2), /deviceProfileId/);
  });

  it('surfaces RPC HTTP errors as tool errors', async () => {
    const r = await call('workbench_interact_desktop', { action: 'navigate', url: '/x' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /HTTP 409.*navigation blocked/);
  });

  it('get_annotations defaults to open and strips thumbnails', async () => {
    const r = await call('workbench_get_annotations');
    assert.equal(requests[0]!.query['status'], 'open');
    const data = JSON.parse(textOf(r));
    assert.equal(data.count, 1);
    assert.equal(data.annotations[0].hasThumbnail, true);
    assert.equal(data.annotations[0].thumbnailDataUrl, undefined);
    assert.equal(r.content.filter((c) => c.type === 'image').length, 0);
  });

  it('get_annotations can attach crops as images', async () => {
    const r = await call('workbench_get_annotations', { status: 'all', includeCrops: true });
    assert.equal(requests[0]!.query['status'], 'all');
    const img = r.content.find((c) => c.type === 'image')!;
    assert.equal(img.data, PNG_B64);
    assert.equal(img.mimeType, 'image/png');
  });

  it('add_ai_annotation returns the created id', async () => {
    const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
    const r = await call('workbench_add_ai_annotation', { surface: 'mobile', rect, comment: 'cut off' });
    assert.equal(JSON.parse(textOf(r)).id, 'AI-1');
    assert.deepEqual(requests[0]!.body, { surface: 'mobile', rect, comment: 'cut off' });
  });

  it('add_ai_annotation rejects out-of-range rects (schema validation)', async () => {
    const r = await call('workbench_add_ai_annotation', {
      surface: 'desktop',
      rect: { x: 5, y: 0, width: 1, height: 1 },
      comment: 'x',
    });
    assert.equal(r.isError, true);
    assert.equal(requests.length, 0);
  });

  it('update_annotation_status confirms and reports missing ids', async () => {
    const r = await call('workbench_update_annotation_status', { id: 'D1', status: 'resolved', resolutionNote: 'fixed' });
    assert.equal(JSON.parse(textOf(r)).annotation.status, 'resolved');
    assert.deepEqual(requests[0]!.body, { id: 'D1', status: 'resolved', resolutionNote: 'fixed' });
    const missing = await call('workbench_update_annotation_status', { id: 'missing', status: 'resolved' });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /not found/);
  });

  it('wait_for_reload passes the timeout and returns the result', async () => {
    const r = await call('workbench_wait_for_reload', { timeoutMs: 1500 });
    assert.equal(requests[0]!.query['timeoutMs'], '1500');
    assert.deepEqual(JSON.parse(textOf(r)), { reloaded: true, durationMs: 420, lastReloadAt: now, errorMessage: null });
    await call('workbench_wait_for_reload');
    assert.equal(requests[0]!.query['timeoutMs'], '5000');
  });

  it('wait_for_reload with capture returns the screenshot and console errors in one call', async () => {
    const r = await call('workbench_wait_for_reload', { capture: 'desktop' });
    assert.equal(r.content[0]!.type, 'image');
    const meta = JSON.parse(textOf(r));
    assert.equal(meta.reloaded, true);
    assert.deepEqual(meta.views.desktop.consoleErrors, ['boom']);
    assert.ok(requests.some((q) => q.path === '/capture' && q.query['maxWidth'] === '1280'));
  });

  it('capture forwards maxWidth for cheaper screenshots', async () => {
    await call('workbench_capture_desktop', { maxWidth: 800 });
    assert.deepEqual(requests[0]!.query, { surface: 'desktop', includeAnnotations: 'false', maxWidth: '800' });
  });
});

describe('WorkbenchRpcClient', () => {
  it('reports a clear error when Workbench Desktop is not running', async () => {
    // Port 1 on localhost is virtually guaranteed to refuse connections.
    const rpc = new WorkbenchRpcClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 });
    await assert.rejects(rpc.getState(), (e: Error & { notRunning?: boolean }) => {
      assert.match(e.message, /Workbench Desktop is not running/);
      assert.equal(e.notRunning, true);
      return true;
    });
  });

  it('tool handlers turn connection failures into isError results', async () => {
    const server = createWorkbenchMcpServer({ rpc: new WorkbenchRpcClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(st), c.connect(ct)]);
    const r = (await c.callTool({ name: 'workbench_get_state', arguments: {} })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text!, /not running/);
    await c.close();
  });

  /** fetch stub: every entry answers one call (Error = connection failure with that code). */
  const scripted = (answers: Array<unknown>) => {
    const calls: Array<{ path: string; body: Record<string, unknown> | null }> = [];
    const rpc = new WorkbenchRpcClient({
      baseUrl: 'http://wb.test',
      token: 'x',
      fetch: async (input, init) => {
        calls.push({ path: new URL(input).pathname, body: init?.body ? JSON.parse(init.body as string) : null });
        const a = answers.length > 1 ? answers.shift() : answers[0];
        if (typeof a === 'string') throw Object.assign(new TypeError('fetch failed'), { cause: { code: a } });
        return new Response(JSON.stringify(a));
      },
    });
    return { rpc, calls };
  };

  it('ensureDev waits in short calls, restarts only once and survives a dropped tunnel', async () => {
    const starting = { ok: false, project: '/p', status: 'starting', url: null, waitedMs: 1, detail: 'Nach 45 s noch nicht bereit' };
    const { rpc, calls } = scripted([starting, 'ECONNREFUSED', { ...starting, ok: true, status: 'running', url: 'http://localhost:1/' }]);
    const r = await rpc.ensureDev({ project: '/p', restart: true });
    assert.equal(r.ok, true);
    assert.deepEqual(calls.map((c) => c.body?.['restart']), [true, undefined, undefined]);
    assert.ok(calls.every((c) => Number(c.body?.['timeoutMs']) <= 45_000));
  });

  it('a slow answer is "busy", not "not running"', async () => {
    const { rpc } = scripted(['UND_ERR_HEADERS_TIMEOUT']);
    await assert.rejects(rpc.ensureDev({ project: '/p' }), (e: Error & { notRunning?: boolean }) => {
      assert.match(e.message, /still busy/);
      assert.equal(e.notRunning, false);
      return true;
    });
  });

  it('never repeats a cut-off action that may already have happened', async () => {
    const { rpc, calls } = scripted(['ECONNRESET']);
    await assert.rejects(rpc.interact({ surface: 'desktop', action: 'click', x: 1, y: 1 }));
    assert.equal(calls.length, 1);
  });

  it('installOnPhone starts the build and follows its status', async () => {
    const { rpc, calls } = scripted([{ running: true, step: 'build', detail: '' }, { running: false, step: 'done', detail: '', ok: true }]);
    assert.equal((await rpc.installOnPhone({})).ok, true);
    assert.deepEqual(calls.map((c) => c.path), ['/phone/install', '/phone/status']);
    assert.equal(calls[0]!.body?.['timeoutMs'], 0);
  });

  it('honours WORKBENCH_RPC_URL and strips trailing slashes', async () => {
    const saved = process.env['WORKBENCH_RPC_URL'];
    process.env['WORKBENCH_RPC_URL'] = 'http://127.0.0.1:9999///';
    try {
      assert.equal(new WorkbenchRpcClient().baseUrl, 'http://127.0.0.1:9999');
    } finally {
      if (saved === undefined) delete process.env['WORKBENCH_RPC_URL'];
      else process.env['WORKBENCH_RPC_URL'] = saved;
    }
  });

  it('defaults to the core default port', () => {
    const saved = process.env['WORKBENCH_RPC_URL'];
    delete process.env['WORKBENCH_RPC_URL'];
    try {
      assert.equal(new WorkbenchRpcClient().baseUrl, 'http://127.0.0.1:45910');
    } finally {
      if (saved !== undefined) process.env['WORKBENCH_RPC_URL'] = saved;
    }
  });
});
