import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { InteractPayload, SurfaceType, SurfaceViewInfo, UIAnnotation, WorkbenchRpcApi } from '@visual-workbench/core';
import { WorkbenchRpcClient } from './rpcClient.js';

export const SERVER_NAME = 't3-workbench';
export const SERVER_VERSION = '0.1.0';

const statusEnum = z.enum(['open', 'queued', 'in_progress', 'resolved']);

const rectSchema = z.object({
  x: z.number().min(0).max(1).describe('Left edge, normalized 0..1'),
  y: z.number().min(0).max(1).describe('Top edge, normalized 0..1'),
  width: z.number().min(0).max(1).describe('Width, normalized 0..1'),
  height: z.number().min(0).max(1).describe('Height, normalized 0..1'),
});

type ContentBlock = CallToolResult['content'][number];

function json(value: unknown): { type: 'text'; text: string } {
  return { type: 'text', text: JSON.stringify(value, null, 2) };
}

function ok(...content: CallToolResult['content']): CallToolResult {
  return { content };
}

function fail(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return fail(error);
  }
}

/** Replace the (huge) base64 thumbnail by a flag so JSON results stay small. */
function slimAnnotation(a: UIAnnotation): Omit<UIAnnotation, 'thumbnailDataUrl'> & { hasThumbnail: boolean } {
  const { thumbnailDataUrl, ...rest } = a;
  return { ...rest, hasThumbnail: Boolean(thumbnailDataUrl) };
}

function dataUrlToImage(dataUrl: string): { data: string; mimeType: string } | null {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
  return m ? { mimeType: m[1]!, data: m[2]! } : null;
}

const MAX_CROP_IMAGES = 10;

/** Validate per-action required parameters; returns an error message or null. */
export function validateInteraction(payload: InteractPayload): string | null {
  const need = (keys: (keyof InteractPayload)[]): string | null => {
    const missing = keys.filter((k) => payload[k] === undefined || payload[k] === '');
    return missing.length ? `Action "${payload.action}" requires: ${missing.join(', ')}` : null;
  };
  switch (payload.action) {
    case 'click':
      return payload.target ? null : need(['x', 'y']);
    case 'swipe':
      return need(['x', 'y', 'endX', 'endY']);
    case 'type':
      return need(['text']);
    case 'navigate':
      return need(['url']);
    case 'keyevent':
      return need(['keyCode']);
    case 'switch_device':
      return payload.surface === 'desktop' ? need(['desktopPresetId']) : need(['deviceProfileId']);
    case 'scroll':
      return need(['deltaY']);
    default:
      return null;
  }
}

/** Sent to the AI when it connects: the Workbench is a shared workspace, not just a screenshot tool. */
export const WORKBENCH_INSTRUCTIONS = `The user works in Visual Workbench together with you: shared screen showing the open project live (desktop + phone preview, markings).
- "this/here": workbench_get_state, then workbench_capture_desktop/_mobile.
- Markings [D1]/[M1]/[AI-1]: workbench_get_annotations; "[D4] linked to [D2]" = copy [D2]'s style to [D4].
- Versions: workbench_list_versions, workbench_show_version (id/"live", compareId), workbench_diff_versions.
- Dev server: 1) workbench_ensure_dev({project: cwd}) 2) never start/kill servers yourself 3) ok:false → follow "next" 4) finish with workbench_get_errors({project: cwd}) = 0.
- Never build/package/run full tests for visual edits. Save incrementally → workbench_wait_for_reload with capture (maxWidth = cheaper).
- get_state.remoteProject: files live on that server path; PC mirrors them.
- Whiteboards (board param): "collab" = shared ideas/wireframes, "ai" = clean step log (default reveal:false). Tools: _overview, _diagram, _add (tables, svg drawings, pen lines, sizes), _get, _edit, _claim (show "KI arbeitet hier" before bigger board work).
- Done → workbench_update_annotation_status resolved + short note. Short replies in German.`;

/** One concrete next step for a failed workbench_ensure_dev, so the AI needs no own diagnosis. */
export function ensureDevNext(detail: string, errors: string[], phase?: string | null): string {
  if (phase === 'installing') return 'Missing packages are being installed automatically: keep editing, call workbench_ensure_dev again in a moment. Do not install or start anything yourself.';
  const all = `${detail}\n${errors.join('\n')}`;
  if (/anderes Projekt/i.test(all)) return 'Keep editing files; do not retry – the user looks at another chat. It starts when your chat is open.';
  if (/nicht gefunden|existiert nicht|Kein Projekt/i.test(all)) return 'Pass the absolute project folder (cwd) as project.';
  if (/noch nicht bereit/i.test(all)) return 'Still starting in the background: call workbench_ensure_dev again in a moment.';
  if (/EADDRINUSE|address already in use/i.test(all)) return 'Call workbench_ensure_dev({project, restart: true}) once.';
  if (/Cannot find module|not found|nicht erkannt|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/i.test(all)) return 'Missing package/command: add it to package.json, then workbench_ensure_dev({project, restart: true}).';
  return 'Fix the error lines shown (they come from your code or config), then call workbench_ensure_dev({project, restart: true}).';
}

export interface CreateWorkbenchMcpServerOptions {
  /** RPC backend; defaults to a WorkbenchRpcClient using WORKBENCH_RPC_URL. */
  rpc?: WorkbenchRpcApi;
}

export function createWorkbenchMcpServer(options: CreateWorkbenchMcpServerOptions = {}): McpServer {
  const rpc: WorkbenchRpcApi = options.rpc ?? new WorkbenchRpcClient();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: WORKBENCH_INSTRUCTIONS });

  const registerCapture = (surface: SurfaceType, name: string, description: string) => {
    server.registerTool(
      name,
      {
        title: `Capture ${surface} view`,
        description,
        inputSchema: {
          includeAnnotations: z
            .boolean()
            .optional()
            .describe('Draw the annotation markers ([D*]/[M*]/[AI-*]) into the screenshot'),
          maxWidth: z
            .number()
            .int()
            .min(64)
            .max(4096)
            .optional()
            .describe('Scale the image down to this width to save tokens (e.g. 800 for a quick check). Result has scale: divide screenshot px by it for interact x/y.'),
        },
      },
      ({ includeAnnotations, maxWidth }) =>
        guarded(async () => {
          const result = await rpc.capture(surface, includeAnnotations ?? false, maxWidth);
          const { pngBase64, ...metadata } = result;
          return ok({ type: 'image', data: pngBase64, mimeType: 'image/png' }, json(metadata));
        }),
    );
  };

  const registerInspect = (surface: SurfaceType, name: string, description: string) => {
    server.registerTool(
      name,
      { title: `Inspect ${surface} view`, description, inputSchema: {} },
      () => guarded(async () => ok(json(await rpc.inspect(surface)))),
    );
  };

  server.registerTool(
    'workbench_get_state',
    {
      title: 'Get workbench state',
      description:
        'What the user sees right now in the Workbench: project, dev-server status, desktop/phone URL (page), shown version (live or an older one, compare split), layout, hidden/detached panels, marking mode, devices and open annotations. Call this first when the user says "this" or "here".',
      inputSchema: {},
    },
    () =>
      guarded(async () => {
        const state = await rpc.getState();
        const openAnnotations = state.annotations.filter((a) => a.status === 'open' || a.status === 'queued');
        return ok(
          json({
            project: state.config.projectPath,
            framework: state.config.framework,
            devServer: state.devServer,
            layoutMode: state.config.layoutMode,
            desktop: { url: state.desktopCurrentUrl, presetId: state.config.activeDesktopPresetId, ...surfaceView(state.surfaces?.desktop) },
            mobile: {
              url: state.mobileCurrentUrl,
              ...surfaceView(state.surfaces?.mobile),
              bridgeMode: state.config.mobileBridgeMode,
              profileId: state.config.activeMobileProfileId,
              orientation: state.config.mobileOrientation,
              darkMode: state.config.darkModePreview,
              activeAdbSerial: state.activeAdbSerial,
              adbDevices: state.adbDevices,
            },
            annotations: {
              total: state.annotations.length,
              open: openAnnotations.length,
              openIds: openAnnotations.map((a) => a.id),
            },
            version: state.versionView ?? { active: null, compare: null },
            view: state.uiContext ?? null,
            autoVerifyAfterEdit: state.config.t3Code.autoVerifyAfterEdit,
            mcpConnected: state.mcpConnected,
            remoteProject: state.remoteProject
              ? { server: state.remoteProject.label, path: state.remoteProject.remotePath, mirror: state.remoteProject.status }
              : undefined,
          }),
        );
      }),
  );

  registerCapture(
    'desktop',
    'workbench_capture_desktop',
    'Take a PNG screenshot of the running desktop view (optionally with [D*] annotation markers). Returns the image plus resolution/URL metadata.',
  );
  registerCapture(
    'mobile',
    'workbench_capture_mobile',
    'Take a PNG screenshot of the running mobile view (viewport simulator or real Android device). Returns the image plus device/orientation metadata.',
  );
  registerInspect(
    'desktop',
    'workbench_inspect_desktop',
    'Read the DOM structure of the desktop webview: bounding boxes, CSS/Tailwind classes, text, plus visible console errors.',
  );
  registerInspect(
    'mobile',
    'workbench_inspect_mobile',
    'Read the mobile UI tree: uiautomator dump (real Android device) or mobile webview DOM, with element coordinates.',
  );

  server.registerTool(
    'workbench_interact_desktop',
    {
      title: 'Interact with desktop view',
      description:
        'Click, type, scroll (by target = selector or visible text, or by x/y), navigate to a route, or change the test resolution (switch_device with desktopPresetId, e.g. "1280x720") in the desktop view.',
      inputSchema: {
        action: z.enum(['click', 'type', 'scroll', 'navigate', 'switch_device']),
        target: z.string().optional().describe('CSS selector or visible text of the element, e.g. "#save" or "Save" (click/type/scroll) – preferred over x/y, scrolls it into view'),
        x: z.number().optional().describe('Click X in CSS pixels'),
        y: z.number().optional().describe('Click Y in CSS pixels'),
        text: z.string().optional().describe('Text to type (action=type)'),
        deltaY: z.number().optional().describe('Scroll amount in pixels, positive = down (action=scroll)'),
        url: z.string().optional().describe('Route or absolute URL (action=navigate)'),
        desktopPresetId: z.string().optional().describe('Desktop format id: fit, 1920x1080, 1366x768, 1440x900, 1920x1200, 2560x1080, 3440x1440, ipad-landscape, ipad-portrait, ipad-pro-landscape, …'),
      },
    },
    (args) =>
      guarded(async () => {
        const payload: InteractPayload = { surface: 'desktop', ...stripUndefined(args) };
        const problem = validateInteraction(payload);
        if (problem) return fail(problem);
        const result = await rpc.interact(payload);
        return result.ok ? ok(json(result)) : { isError: true, content: [json(result)] };
      }),
  );

  server.registerTool(
    'workbench_interact_mobile',
    {
      title: 'Interact with mobile view',
      description:
        'Tap (click), swipe, type, press Back/Home (keyevent), rotate the screen, scroll, navigate, or switch the device preset in the mobile view.',
      inputSchema: {
        action: z.enum(['click', 'swipe', 'type', 'keyevent', 'rotate', 'switch_device', 'scroll', 'navigate']),
        target: z.string().optional().describe('Element to tap/type into instead of x/y: CSS selector or visible text; on a real phone resource id or text'),
        x: z.number().optional().describe('Tap / swipe start X'),
        y: z.number().optional().describe('Tap / swipe start Y'),
        endX: z.number().optional().describe('Swipe end X'),
        endY: z.number().optional().describe('Swipe end Y'),
        text: z.string().optional().describe('Text to type (action=type)'),
        deltaY: z.number().optional().describe('Scroll amount in pixels (action=scroll)'),
        url: z.string().optional().describe('Route or URL (action=navigate)'),
        keyCode: z.string().optional().describe('Key name or code, e.g. "back", "home", "recents", "KEYCODE_ENTER"'),
        deviceProfileId: z.string().optional().describe('Device preset id, e.g. "pixel-9", "iphone-16-pro" (action=switch_device)'),
      },
    },
    (args) =>
      guarded(async () => {
        const payload: InteractPayload = { surface: 'mobile', ...stripUndefined(args) };
        const problem = validateInteraction(payload);
        if (problem) return fail(problem);
        const result = await rpc.interact(payload);
        return result.ok ? ok(json(result)) : { isError: true, content: [json(result)] };
      }),
  );

  server.registerTool(
    'workbench_get_annotations',
    {
      title: 'Get annotations',
      description:
        'List user/AI annotations ([D1], [M1], [AI-1] …) with selectors, comments and status. Defaults to open ones. Optionally attaches the screenshot crops as images.',
      inputSchema: {
        status: z.enum(['open', 'queued', 'in_progress', 'resolved', 'all']).optional().describe('Status filter (default: open)'),
        includeCrops: z.boolean().optional().describe(`Attach thumbnail crops as image blocks (max ${MAX_CROP_IMAGES})`),
      },
    },
    ({ status, includeCrops }) =>
      guarded(async () => {
        const annotations = await rpc.getAnnotations(status ?? 'open');
        const content: CallToolResult['content'] = [json({ count: annotations.length, annotations: annotations.map(slimAnnotation) })];
        if (includeCrops) {
          for (const a of annotations.slice(0, MAX_CROP_IMAGES)) {
            const image = a.thumbnailDataUrl ? dataUrlToImage(a.thumbnailDataUrl) : null;
            if (image) {
              content.push({ type: 'text', text: `Crop for ${a.id}` }, { type: 'image', ...image });
            }
          }
        }
        return ok(...content);
      }),
  );

  server.registerTool(
    'workbench_add_ai_annotation',
    {
      title: 'Add AI annotation',
      description:
        'Place an AI marker ([AI-n]) on the desktop or mobile view to flag a found problem or ask the user to check something. Returns the created annotation id.',
      inputSchema: {
        surface: z.enum(['desktop', 'mobile']),
        target: z.string().min(1).optional().describe('CSS selector or visible text of the element to mark (easier than rect)'),
        rect: rectSchema.optional().describe('Marked region, normalized to the view (0..1); only without target'),
        comment: z.string().min(1).describe('What is wrong / what should be checked'),
        routeOrActivity: z.string().optional(),
        deviceLabel: z.string().optional(),
      },
    },
    (args) =>
      guarded(async () => {
        if (!args.target && !args.rect) return fail('Needs target (selector or visible text) or rect.');
        const annotation = await rpc.addAiAnnotation(stripUndefined(args) as Parameters<WorkbenchRpcApi['addAiAnnotation']>[0]);
        return ok(json({ id: annotation.id, annotation: slimAnnotation(annotation) }));
      }),
  );

  server.registerTool(
    'workbench_update_annotation_status',
    {
      title: 'Update annotation status',
      description: 'Mark an annotation as in_progress or resolved (with a short resolution note).',
      inputSchema: {
        id: z.string().min(1).describe('Annotation id, e.g. "D1" or "AI-2"'),
        status: statusEnum,
        resolutionNote: z.string().optional().describe('Short reason / what was changed'),
      },
    },
    (args) =>
      guarded(async () => {
        const updated = await rpc.updateAnnotationStatus(stripUndefined(args) as Parameters<WorkbenchRpcApi['updateAnnotationStatus']>[0]);
        if (!updated) return fail(`Annotation "${args.id}" was not found.`);
        return ok(json({ ok: true, annotation: slimAnnotation(updated) }));
      }),
  );

  server.registerTool(
    'workbench_list_versions',
    {
      title: 'List project versions',
      description:
        'Other versions of the open project (sibling project folders like "Acme", "Acme-2.0" next to "Acme-v2"), with what the previews show right now. static = built, opens instantly; project = needs its own dev server.',
      inputSchema: { refresh: z.boolean().optional().describe('Scan again instead of using the 5-minute cache') },
    },
    ({ refresh }) =>
      guarded(async () => {
        if (!rpc.listVersions) return fail('This Workbench version does not support project versions.');
        return ok(json(await rpc.listVersions(refresh ?? false)));
      }),
  );

  server.registerTool(
    'workbench_show_version',
    {
      title: 'Show / compare a project version',
      description:
        'Switch the desktop and/or phone preview to a version (id from workbench_list_versions) or back to "live", and/or show a version next to the live desktop preview (compareId; null ends the split view). surface limits the switch to one preview (e.g. phone = old version, desktop = live). A remote version is fetched once, which can take a moment.',
      inputSchema: {
        id: z.string().nullable().optional().describe('Version id, "live" or null = back to the live app; omit to keep'),
        compareId: z.string().nullable().optional().describe('Version id for the split view, null = end it; omit to keep'),
        surface: z.enum(['desktop', 'mobile', 'both']).optional().describe('Which preview id applies to (default both)'),
      },
    },
    ({ id, compareId, surface }) =>
      guarded(async () => {
        if (!rpc.showVersion) return fail('This Workbench version does not support project versions.');
        if (id === undefined && compareId === undefined) return fail('Give id and/or compareId.');
        const result = await rpc.showVersion(stripUndefined({ id, compareId, surface }));
        return result.ok ? ok(json(result)) : fail(result.detail ?? 'Version could not be shown');
      }),
  );

  server.registerTool(
    'workbench_diff_versions',
    {
      title: 'Diff two project versions',
      description:
        'Compares the source files of two versions locally (ids from workbench_list_versions, or "live" = the open project): changed/added/removed files plus a unified diff. Cheaper than comparing screenshots.',
      inputSchema: {
        a: z.string().describe('Version id or "live"'),
        b: z.string().describe('Version id or "live"'),
        path: z.string().optional().describe('Only files below this sub folder, e.g. "src/components"'),
        maxLines: z.number().int().min(20).max(4000).optional().describe('Max diff lines (default 400)'),
      },
    },
    ({ a, b, path, maxLines }) =>
      guarded(async () => {
        if (!rpc.diffVersions) return fail('This Workbench version does not support version diffs.');
        const result = await rpc.diffVersions(stripUndefined({ a, b, path, maxLines }));
        return result.ok ? ok(json(result)) : fail(result.detail ?? 'Diff failed');
      }),
  );

  server.registerTool(
    'workbench_ensure_dev',
    {
      title: 'Open project + get dev server ready',
      description:
        'One call before testing: opens the project in the Workbench (server path of this chat, e.g. the cwd; omitted = the open one), starts or re-attaches its dev server and waits until the page answers. Returns status, url and – only on failure – the last error lines. Already running = instant. restart=true only after config/dependency changes.',
      inputSchema: {
        project: z.string().optional().describe('Project folder (absolute path); omit for the project open now'),
        restart: z.boolean().optional().describe('Force a fresh start of the dev server'),
        timeoutMs: z.number().int().min(1000).max(600000).optional().describe('Max wait for ready (default 180000)'),
      },
    },
    ({ project, restart, timeoutMs }) =>
      guarded(async () => {
        if (!rpc.ensureDev) return fail('This Workbench version cannot start the dev server – update the Workbench.');
        const r = await rpc.ensureDev(stripUndefined({ project, restart, timeoutMs }));
        if (r.ok) return ok(json({ ok: true, url: r.url, waitedMs: r.waitedMs }));
        return fail(JSON.stringify({ ...r, next: ensureDevNext(r.detail ?? '', r.errors ?? r.log ?? [], r.phase) }));
      }),
  );

  server.registerTool(
    'workbench_install_on_phone',
    {
      title: 'Install the app on the user\'s phone',
      description:
        'Builds the Android app of the open project on the user\'s PC (debug build in the PC copy of the project – the server does no build work; build:false = newest existing APK, fetched from the server if needed) and installs + starts it on the phone connected there via adb (USB or wireless debugging). Waits for the phone if it is not connected yet. needsTools in the answer = build tools are missing on the PC: ask the user to press „Alles installieren & bauen“ (it accepts licences, so only the user can). Use this instead of running adb yourself – the phone is connected to the PC, not to the server. Same as the "Auf mein Handy laden" button.',
      inputSchema: {
        build: z.boolean().optional().describe('Build a fresh APK first (default true); false = install the newest existing APK'),
        waitMs: z.number().int().min(0).max(3600000).optional().describe('How long to wait for a connected phone (default 600000)'),
        timeoutMs: z.number().int().min(0).max(900000).optional().describe('How long this call waits for the result (default 600000; 0 = start and return)'),
        status: z.boolean().optional().describe('Only return the status of the current/last run'),
        cancel: z.boolean().optional().describe('Abort the running install'),
      },
    },
    ({ build, waitMs, timeoutMs, status, cancel }) =>
      guarded(async () => {
        if (!rpc.installOnPhone) return fail('This Workbench version cannot install on the phone – update the Workbench.');
        const r = await rpc.installOnPhone(stripUndefined({ build, waitMs, timeoutMs, status, cancel }));
        if (r.running) return ok(json({ running: true, step: r.step, detail: r.detail, next: 'Still running – call again with status:true later.' }));
        return r.ok || status || cancel ? ok(json(r)) : fail(JSON.stringify(r));
      }),
  );

  server.registerTool(
    'workbench_get_errors',
    {
      title: 'Errors of the running project',
      description:
        'New errors of the project open in the Workbench since your last check: dev-server log + browser console of the live page, deduplicated with counts. Call it while working and always before you say you are done; fix what it lists, then call again – empty = clean. matches=false: the Workbench shows another project.',
      inputSchema: {
        project: z.string().optional().describe('Your project folder (cwd) – only its errors are returned'),
        keep: z.boolean().optional().describe('Do not mark them as read'),
      },
    },
    ({ project, keep }) =>
      guarded(async () => {
        if (!rpc.getErrors) return fail('This Workbench version cannot report errors – update the Workbench.');
        const r = await rpc.getErrors(stripUndefined({ project, keep }));
        if (!r.matches) return ok(json({ matches: false, project: r.project, note: 'Workbench zeigt ein anderes Projekt' }));
        if (!r.total) {
          // No error lines but no page either: not "clean".
          if (r.devStatus === 'running' || r.devStatus === 'reloading') return ok(json({ errors: 0, devStatus: r.devStatus }));
          return ok(json({ errors: 0, devStatus: r.devStatus, ...(r.devError ? { devError: r.devError } : {}), next: 'Dev server is not running, so nothing was checked: call workbench_ensure_dev({project}).' }));
        }
        return ok(json({ devStatus: r.devStatus, ...(r.devError ? { devError: r.devError } : {}), total: r.total, errors: r.errors.map((e) => `[${e.source}]${e.count > 1 ? ` ${e.count}x` : ''} ${e.text}`) }));
      }),
  );

  const wbColor = z.enum(['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'pink', 'teal']);
  const wbShape = z
    .enum(['rect', 'rounded', 'ellipse', 'diamond', 'pill', 'cylinder', 'database', 'parallelogram', 'hexagon', 'document', 'cloud', 'person', 'queue'])
    .describe('Box form: rounded (default), rect, pill, ellipse, diamond (decision), cylinder/database (data store), document, cloud (external service), person (user/actor), queue, hexagon, parallelogram (input/output)');
  const wbSize = z.enum(['small', 'body', 'large', 'title', 'huge']).describe('Text size: small 12 · body 14 · large 22 · title 36 (board heading) · huge 72');
  const wbSide = z.enum(['top', 'right', 'bottom', 'left']);
  /** How to make a board people understand at a glance – shared by all whiteboard tools. */
  const WB_GUIDE =
    ' GOOD BOARD: show the idea\'s real shape (flow → arrows, time → left-to-right, comparison → table, hierarchy → tree, loop → cycle), not the chat answer cut into boxes. Start new content with a title-size text and a 1-2 sentence summary under it. Few words per item. One color = one meaning across the board (max 4, e.g. green done, yellow open, red risk) – the rest gray. Label arrows when not obvious. Keep it within ~1500x750 per topic; 24 gap between items, 64 where an arrow runs. Extend what is already on the board instead of adding a second version; never delete or move what the user made unless asked. Unknown facts go on the board as questions, not guesses.';
  const wbNode = z.object({
    ref: z.string().optional().describe('Your name for it, used by edges in this call'),
    type: z
      .enum(['note', 'shape', 'text', 'frame', 'image', 'video', 'link', 'draw'])
      .optional()
      .describe(
        'note = sticky card (default without edges), shape = flowchart box (default with edges), text = free heading/text, frame = titled area, image = image card (url or svg), video = video card (mp4/webm/mov/youtube/vimeo/tiktok url), link = social/web link card (url + title), draw = pen line (points)',
      ),
    text: z.string().optional().default('').describe('Markdown-lite caption/body: # heading, - bullets, [ ] tasks, **bold**, `code`, [label](https://...), | table | rows'),
    url: z.string().optional().describe('Image, video or link URL (https://, http://, data:image/..., or absolute local file path)'),
    poster: z.string().optional().describe('Optional thumbnail image URL for video or link cards'),
    title: z.string().optional().describe('Optional short title for image, video or link cards'),
    shape: wbShape.optional(),
    color: wbColor.optional(),
    size: wbSize.optional(),
    table: z.array(z.array(z.string()).max(12)).max(60).optional().describe('A real table on a note: rows of cells, row 1 = header. Use for comparisons, KPIs, plans/prices – never a grid of boxes.'),
    svg: z.string().max(300_000).optional().describe('An SVG drawing (sketch, icon, wireframe, chart, illustration) shown as an image card – inline everything, no scripts'),
    points: z.array(z.number()).max(8000).optional().describe('type draw: pen line [x0,y0,x1,y1,…] relative to x/y; a point every ~20 units for curves'),
    strokeWidth: z.number().min(1).max(40).optional().describe('type draw: line width (default 3)'),
    locked: z.boolean().optional().describe('Pin it: cannot be moved or deleted until unlocked'),
    x: z.number().optional(),
    y: z.number().optional(),
    w: z.number().optional(),
    h: z.number().optional(),
  });
  const wbEdge = z.object({
    from: z.string().describe('ref from this call or an existing node id'),
    to: z.string(),
    label: z.string().optional(),
    style: z.enum(['solid', 'dashed']).optional(),
    arrow: z.enum(['end', 'both', 'none']).optional(),
    route: z.enum(['elbow', 'curve', 'straight']).optional().describe('elbow = right-angled (default), curve, straight'),
    color: wbColor.optional(),
    fromSide: wbSide.optional().describe('Side the arrow leaves (default: automatic)'),
    toSide: wbSide.optional().describe('Side the arrow arrives (default: automatic)'),
  });
  const wbProject = z.string().optional().describe('Your project folder (cwd); omit = the project open in the Workbench');
  const wbResult = (r: Awaited<ReturnType<NonNullable<WorkbenchRpcApi['applyWhiteboard']>>>): CallToolResult =>
    r.ok
      ? ok(json(stripUndefined({ ok: true, project: r.project, refs: Object.keys(r.refs).length ? r.refs : undefined, added: r.addedNodes.length || undefined, edges: r.addedEdges.length || undefined, updated: r.updated.length || undefined, deleted: r.deleted.length || undefined, lockedSkipped: r.lockedSkipped?.length ? r.lockedSkipped : undefined, note: r.lockedSkipped?.length ? 'Some items are locked by the user and were NOT moved/deleted. Leave them, or unlock with update {id, locked:false} only if the user asked.' : undefined, total: r.counts })))
      : fail(r.detail ?? 'Whiteboard unchanged');
  const noWb = 'This Workbench version has no whiteboard – update the Workbench.';

  const wbBoard = z
    .enum(['collab', 'ai'])
    .optional()
    .describe('Target board: "collab" (default, shared with user) or "ai" (clean AI documentation & step log).');

  server.registerTool(
    'workbench_whiteboard_get',
    {
      title: 'Read the project whiteboard',
      description:
        "Reads one of the project's two whiteboards (collab = shared user/AI workspace, ai = clean AI doc/step log): every note, shape, text and frame with id, text, position, color and who made it, plus connectors. Use ids to connect, edit or delete.",
      inputSchema: { project: wbProject, board: wbBoard },
    },
    ({ project, board }) =>
      guarded(async () => {
        if (!rpc.getWhiteboard) return fail(noWb);
        return ok(json(await rpc.getWhiteboard(stripUndefined({ project, board }))));
      }),
  );

  const wbSection = z.object({
    title: z.string().describe('Section heading, e.g. "Architektur", "Kennzahlen"'),
    color: wbColor.optional().describe('Section color (its cards inherit it)'),
    items: z
      .array(z.union([z.string(), wbNode]))
      .max(60)
      .optional()
      .describe('Cards: Markdown text (# title, - bullets, [ ] tasks, **bold**, | table |). Short, one topic per card.'),
    mermaid: z.string().optional().describe('Small flowchart shown in this section above its cards'),
    columns: z.number().int().min(1).max(4).optional().describe('Card columns (default 1, or 2 for >3 cards)'),
  });

  server.registerTool(
    'workbench_whiteboard_overview',
    {
      title: 'Structured overview on the whiteboard',
      description:
        'Builds a clean, structured board from titled sections (frames side by side, cards in a grid, optional Mermaid flow per section, arrows between cards via item refs + edges) and shows it to the user. Best for "make a project overview / report". Read the project first and pick sections that fit it, e.g. app/software: Ziel & Status, Seiten/Screens, Architektur (mermaid), Daten & APIs, Integrationen, Offene Punkte; social media/marketing: Kennzahlen (one card per KPI), Top-Posts (table), Zielgruppe, Learnings, Nächste Schritte; research/school: Thema, Kernaussagen, Quellen, Fragen. 3-6 sections, 2-8 short cards each, colors by meaning (green done, yellow open, red risk). Items take table/svg/size too. To redo an overview, delete the old frame ids first (workbench_whiteboard_edit).' + WB_GUIDE,
      inputSchema: {
        sections: z.array(wbSection).min(1).max(24),
        title: z.string().optional().describe('Frame title around the whole overview'),
        sectionColumns: z.number().int().min(1).max(6).optional().describe('Sections per row (default up to 3)'),
        edges: z.array(wbEdge).max(200).optional().describe('Arrows between item refs / mermaid ids of different sections'),
        board: wbBoard,
        reveal: z.boolean().optional().describe('Switch UI to this board (default: true for collab, false for ai).'),
        project: wbProject,
      },
    },
    ({ sections, title, sectionColumns, edges, board, reveal, project }) =>
      guarded(async () => {
        if (!rpc.applyWhiteboard) return fail(noWb);
        return wbResult(await rpc.applyWhiteboard(stripUndefined({ sections, title, sectionColumns, edges, board, reveal, project })));
      }),
  );

  server.registerTool(
    'workbench_whiteboard_diagram',
    {
      title: 'Draw a flowchart on the whiteboard',
      description:
        'Draws a Mermaid flowchart (graph TD/LR: A[Box] --> B{Decision} -- yes --> C((Circle)), -.-> dashed, subgraph = frame) on the project whiteboard as editable boxes + arrows, laid out automatically next to the existing content, and shows it to the user. Use for flows, architecture, user journeys, data flow. Mermaid shapes: [(DB)] cylinder, [/in/] parallelogram, {{hex}}.' + WB_GUIDE,
      inputSchema: {
        mermaid: z.string().describe('Mermaid flowchart source'),
        title: z.string().optional().describe('Frame title around the diagram'),
        board: wbBoard,
        reveal: z.boolean().optional().describe('Switch UI to this board (default: true for collab, false for ai).'),
        project: wbProject,
      },
    },
    ({ mermaid, title, board, reveal, project }) =>
      guarded(async () => {
        if (!rpc.applyWhiteboard) return fail(noWb);
        return wbResult(await rpc.applyWhiteboard(stripUndefined({ mermaid, title, board, reveal, project })));
      }),
  );

  server.registerTool(
    'workbench_whiteboard_add',
    {
      title: 'Add to the whiteboard',
      description:
        'Adds notes, shapes, text, images, videos (MP4/WebM/YouTube/Vimeo/TikTok), links and connectors to the project whiteboard and shows them to the user: social media boards, content plans, overviews, checklists, mind maps. Positions are optional – without x/y it lays them out (grid, or a flow when edges are given) right of the existing content. title wraps everything in a frame. Also: tables (table), SVG drawings/wireframes (svg), pen lines (type draw), text sizes (size), more box forms (database, document, cloud, person, queue), arrow sides (fromSide/toSide), pinned items (locked).' + WB_GUIDE,
      inputSchema: {
        nodes: z.array(wbNode).max(200).optional(),
        edges: z.array(wbEdge).max(400).optional(),
        title: z.string().optional().describe('Frame title around the added items'),
        layout: z.enum(['auto', 'TB', 'LR', 'grid', 'none']).optional().describe('auto (default), TB/LR flow, grid, none = use x/y'),
        board: wbBoard,
        reveal: z.boolean().optional().describe('Switch UI to this board (default: true for collab, false for ai).'),
        project: wbProject,
      },
    },
    ({ nodes, edges, title, layout, board, reveal, project }) =>
      guarded(async () => {
        if (!rpc.applyWhiteboard) return fail(noWb);
        return wbResult(await rpc.applyWhiteboard(stripUndefined({ nodes, edges, title, layout, board, reveal, project })));
      }),
  );

  server.registerTool(
    'workbench_whiteboard_edit',
    {
      title: 'Edit / delete whiteboard items',
      description: 'Changes text, color, shape, position or size of whiteboard items by id (from workbench_whiteboard_get), deletes items (their connectors go too) or clears the whole board.',
      inputSchema: {
        update: z
          .array(
            z.object({
              id: z.string(),
              text: z.string().optional(),
              url: z.string().optional(),
              poster: z.string().optional(),
              title: z.string().optional(),
              color: wbColor.optional(),
              shape: wbShape.optional(),
              size: wbSize.optional(),
              locked: z.boolean().optional().describe('true = pin, false = unpin (needed before moving/deleting a pinned item)'),
              x: z.number().optional(),
              y: z.number().optional(),
              w: z.number().optional(),
              h: z.number().optional(),
            }),
          )
          .max(400)
          .optional(),
        deleteIds: z.array(z.string()).max(400).optional(),
        clear: z.boolean().optional().describe('Remove everything (only when the user asks)'),
        board: wbBoard,
        project: wbProject,
      },
    },
    ({ update, deleteIds, clear, board, project }) =>
      guarded(async () => {
        if (!rpc.applyWhiteboard) return fail(noWb);
        return wbResult(await rpc.applyWhiteboard(stripUndefined({ update, deleteIds, clear, board, project })));
      }),
  );

  server.registerTool(
    'workbench_whiteboard_claim',
    {
      title: 'Show where you are working on the whiteboard',
      description:
        'Shows the user a live "KI arbeitet hier" frame on the whiteboard BEFORE you build something bigger there, so they see at once where you work. Give the area (x/y/w/h) or the ids you will change; neither = right of the existing content. The frame disappears with your next whiteboard write (or done: true, or after 2 min). Costs nothing – call it first for any board change that takes more than one step.',
      inputSchema: {
        x: z.number().optional(),
        y: z.number().optional(),
        w: z.number().optional(),
        h: z.number().optional(),
        ids: z.array(z.string()).max(400).optional().describe('Items you are going to change'),
        label: z.string().max(80).optional().describe('Short note, e.g. "Architektur-Übersicht"'),
        done: z.boolean().optional().describe('Remove the frame'),
        board: wbBoard,
        project: wbProject,
      },
    },
    ({ x, y, w, h, ids, label, done, board, project }) =>
      guarded(async () => {
        if (!rpc.claimWhiteboard) return fail(noWb);
        return ok(json(await rpc.claimWhiteboard(stripUndefined({ claim: done ? null : stripUndefined({ x, y, w, h, ids, label }), board, project }))));
      }),
  );

  server.registerTool(
    'workbench_wait_for_reload',
    {
      title: 'Wait for hot reload',
      description:
        'After editing code, wait for the dev server hot-reload signal (default timeout 5000 ms). With capture it also returns the screenshot(s) and console errors of the reloaded page in the same call – the fastest way to verify an edit.',
      inputSchema: {
        timeoutMs: z.number().int().min(100).max(30000).optional().describe('Max wait in ms (default 5000)'),
        capture: z.enum(['desktop', 'mobile', 'both']).optional().describe('Also screenshot this view after the reload'),
        maxWidth: z.number().int().min(64).max(4096).optional().describe('Width of those screenshots (default 1280; scale is reported)'),
      },
    },
    ({ timeoutMs, capture, maxWidth }) =>
      guarded(async () => {
        const reload = await rpc.waitForReload(timeoutMs ?? 5000);
        if (!capture) return ok(json(reload));
        const surfaces: SurfaceType[] = capture === 'both' ? ['desktop', 'mobile'] : [capture];
        const blocks: ContentBlock[] = [];
        const views: Record<string, unknown> = {};
        for (const surface of surfaces) {
          try {
            const { pngBase64, ...meta } = await rpc.capture(surface, false, maxWidth ?? 1280);
            blocks.push({ type: 'image', data: pngBase64, mimeType: 'image/png' });
            const consoleErrors = await rpc.inspect(surface).then((r) => r.consoleErrors.slice(-10), () => undefined);
            views[surface] = { ...meta, consoleErrors };
          } catch (err) {
            views[surface] = { error: err instanceof Error ? err.message : String(err) };
          }
        }
        return ok(...blocks, json({ ...reload, views }));
      }),
  );

  return server;
}

function surfaceView(v: SurfaceViewInfo | undefined): Record<string, unknown> {
  if (!v) return {};
  return { page: v.page, shows: v.shows, ...(v.version ? { version: v.version.name, versionId: v.version.id } : {}), ...(v.source ? { source: v.source } : {}) };
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
