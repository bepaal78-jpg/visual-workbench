import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import type {
  WhiteboardApplyPayload,
  AddAiAnnotationPayload,
  AnnotationStatus,
  InteractPayload,
  ShowVersionPayload,
  SurfaceType,
  UpdateAnnotationStatusPayload,
  WorkbenchRpcApi,
} from '@visual-workbench/core';
import { DEFAULT_WORKBENCH_RPC_PORT } from '@visual-workbench/core';

/**
 * Local JSON-over-HTTP bridge for `packages/mcp-server` (bound to 127.0.0.1 only).
 *
 *   GET  /health                         → { ok, app, port }
 *   GET  /state                          → WorkbenchStateSnapshot
 *   POST /capture        { surface, includeAnnotations?, maxWidth? } → CaptureResult
 *   POST /inspect        { surface }                       → InspectResult
 *   POST /interact       InteractPayload                   → { ok, detail? }
 *   GET  /annotations?status=open|queued|in_progress|resolved|all → UIAnnotation[]
 *   POST /annotations/ai AddAiAnnotationPayload            → UIAnnotation
 *   POST /annotations/status UpdateAnnotationStatusPayload → UIAnnotation | null
 *   POST /wait-for-reload { timeoutMs? }                   → WaitForReloadResult
 *   GET  /versions?refresh=true                            → WorkbenchVersionsResult
 *   POST /versions/show  { id?, compareId? }               → ShowVersionResult
 *   POST /dev/ensure     { project?, restart?, timeoutMs? } → EnsureDevResult
 *   POST /errors         { project?, keep? }                → GetErrorsResult
 *   POST /phone/install  { build?, waitMs?, timeoutMs?, cancel? } → PhoneInstallStatus
 *   GET  /phone/status                                      → PhoneInstallStatus
 *
 * GET with query parameters is accepted for /capture, /inspect and /wait-for-reload too.
 * Errors: HTTP 4xx/5xx with `{ "error": "message" }`.
 */

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const SURFACES: SurfaceType[] = ['desktop', 'mobile'];
const STATUSES: Array<AnnotationStatus | 'all'> = ['open', 'queued', 'in_progress', 'resolved', 'all'];

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return; // drain and discard; the socket is closed after the 413 reply
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new HttpError(400, 'JSON body must be an object'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

function asSurface(v: unknown): SurfaceType {
  if (typeof v === 'string' && (SURFACES as string[]).includes(v)) return v as SurfaceType;
  throw new HttpError(400, 'surface must be "desktop" or "mobile"');
}

function asBool(v: unknown): boolean {
  return v === true || v === 'true' || v === '1' || v === 1;
}

function asMaxWidth(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 64) throw new HttpError(400, 'maxWidth must be a number >= 64');
  return Math.min(4096, Math.round(n));
}

function isLocalHost(host: string | undefined, port: number): boolean {
  if (!host) return true; // HTTP/1.0 clients
  const h = host.toLowerCase();
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, '127.0.0.1', 'localhost'].includes(h);
}

function isAllowedOrigin(origin: string | undefined): boolean {
  // Node/MCP clients send no Origin. Reject any browser Origin header (CSRF / DNS rebinding).
  return !origin;
}

/** Browsers send Sec-Fetch-Site / Referer even on no-cors GETs without Origin: reject any cross-site browser request. */
function isBrowserCrossSite(req: IncomingMessage, port: number): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'none' && site !== 'same-origin') return true;
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer) {
    try {
      const u = new URL(referer);
      if (!isLocalHost(u.host, port) || (u.port && Number(u.port) !== port)) return true;
    } catch {
      return true;
    }
  }
  return false;
}


function inUnit(n: number): boolean {
  return n >= 0 && n <= 1;
}

export interface WorkbenchRpcServerOptions {
  port?: number;
  host?: string;
  /** Called for every authenticated API request (used for the "MCP connected" indicator). */
  onRequest?: (path: string) => void;
  log?: (message: string) => void;
  /** Accepted access tokens (x-workbench-token / Bearer). Empty or absent = no token required (tests). */
  tokens?: () => Iterable<string>;
}

function tokenMatches(given: string, allowed: Iterable<string>): boolean {
  const g = Buffer.from(given);
  for (const t of allowed) {
    const b = Buffer.from(t);
    if (t && b.length === g.length && timingSafeEqual(b, g)) return true;
  }
  return false;
}

export class WorkbenchRpcServer {
  private server: http.Server | null = null;
  private readonly port: number;
  private readonly host: string;
  private listening = false;

  constructor(
    private readonly api: WorkbenchRpcApi,
    private readonly options: WorkbenchRpcServerOptions = {},
  ) {
    this.port = options.port ?? DEFAULT_WORKBENCH_RPC_PORT;
    this.host = options.host ?? '127.0.0.1';
  }

  isListening(): boolean {
    return this.listening;
  }

  getPort(): number {
    const addr = this.server?.address() as AddressInfo | null | undefined;
    return addr?.port ?? this.port;
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    server.keepAliveTimeout = 5000;
    // waitForReload may block up to 2 minutes.
    server.requestTimeout = 150000;
    this.server = server;
    return new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        this.server = null;
        this.listening = false;
        reject(err.code === 'EADDRINUSE' ? new Error(`RPC-Port ${this.port} ist bereits belegt (läuft die Workbench schon?)`) : err);
      };
      server.once('error', onError);
      server.listen(this.port, this.host, () => {
        server.off('error', onError);
        server.on('error', (err) => this.options.log?.(`RPC server error: ${err.message}`));
        this.listening = true;
        this.options.log?.(`Workbench RPC listening on http://${this.host}:${this.getPort()}`);
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listening = false;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      setTimeout(resolve, 2000).unref();
    });
  }

  private send(res: ServerResponse, status: number, body: unknown, close = false): void {
    if (res.headersSent) return;
    const json = JSON.stringify(body ?? null);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(json),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(close ? { Connection: 'close' } : {}),
    });
    res.end(json, close ? () => res.socket?.destroy() : undefined);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!isLocalHost(req.headers.host, this.getPort())) throw new HttpError(403, 'Forbidden host');
      if (!isAllowedOrigin(req.headers.origin)) throw new HttpError(403, 'Forbidden origin');
      if (isBrowserCrossSite(req, this.getPort())) throw new HttpError(403, 'Forbidden cross-site request');
      const allowed = [...(this.options.tokens?.() ?? []), process.env['WORKBENCH_RPC_TOKEN'] ?? ''].filter(Boolean);
      const reqPath = (req.url ?? '/').split('?')[0];
      if (allowed.length && reqPath !== '/health') {
        const hdr = req.headers['x-workbench-token'];
        const given = (Array.isArray(hdr) ? hdr[0] : hdr) ?? (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '');
        if (!given || !tokenMatches(given, allowed)) throw new HttpError(401, 'Unauthorized RPC request');
      }
      const method = (req.method ?? 'GET').toUpperCase();
      if (method === 'OPTIONS') throw new HttpError(405, 'CORS is not supported');
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, `Method ${method} is not allowed`);
      if (method === 'POST' && (!req.headers['content-type'] || !/^application\/json\b/i.test(req.headers['content-type']))) {
        throw new HttpError(415, 'Content-Type must be application/json');
      }
      const rawUrl = req.url ?? '/';
      if (!/^\/(?!\/)/.test(rawUrl) && rawUrl !== '/') throw new HttpError(400, 'Invalid request target');
      let url: URL;
      try {
        url = new URL(rawUrl, `http://127.0.0.1:${this.getPort()}`);
        decodeURIComponent(url.pathname);
      } catch {
        throw new HttpError(400, 'Invalid URL');
      }
      const route = url.pathname.replace(/\/+$/, '') || '/';
      const query = Object.fromEntries(url.searchParams.entries());
      const body = (method === 'POST' ? await readBody(req) : {}) as Record<string, unknown>;
      const input: Record<string, unknown> = { ...query, ...(body && typeof body === 'object' ? body : {}) };

      if (route !== '/health') this.options.onRequest?.(route);
      const result = await this.dispatch(method, route, input);
      this.send(res, 200, result);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      this.send(res, status, { error: err instanceof Error && err.message ? err.message : 'Request failed' }, status === 413);
    }
  }

  private async dispatch(method: string, route: string, input: Record<string, unknown>): Promise<unknown> {
    const requirePost = (): void => {
      if (method !== 'POST') throw new HttpError(405, `${route} requires POST`);
    };
    switch (route) {
      case '/':
      case '/health':
        return { ok: true, app: 'visual-workbench', port: this.getPort() };
      case '/state':
        return this.api.getState();
      case '/capture':
        return this.api.capture(asSurface(input['surface']), asBool(input['includeAnnotations']), asMaxWidth(input['maxWidth']));
      case '/inspect':
        return this.api.inspect(asSurface(input['surface']));
      case '/interact': {
        requirePost();
        const payload = input as unknown as InteractPayload;
        asSurface(payload.surface);
        if (typeof payload.action !== 'string') throw new HttpError(400, 'action is required');
        if (payload.target !== undefined && typeof payload.target !== 'string') throw new HttpError(400, 'target must be a string');
        return this.api.interact(payload);
      }
      case '/annotations': {
        const status = (input['status'] ?? input['statusFilter'] ?? 'all') as AnnotationStatus | 'all';
        if (!STATUSES.includes(status)) throw new HttpError(400, `Invalid status filter: ${String(status)}`);
        return this.api.getAnnotations(status);
      }
      case '/annotations/ai': {
        requirePost();
        const payload = input as unknown as AddAiAnnotationPayload;
        asSurface(payload.surface);
        if (payload.target !== undefined && (typeof payload.target !== 'string' || !payload.target.trim())) throw new HttpError(400, 'target must be a selector or visible text');
        const r = payload.target ? { x: 0, y: 0, width: 1, height: 1 } : payload.rect;
        if (!r || [r.x, r.y, r.width, r.height].some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
          throw new HttpError(400, 'rect {x,y,width,height} (normalized 0..1) is required');
        }
        if (!inUnit(r.x) || !inUnit(r.y) || !inUnit(r.width) || !inUnit(r.height) || r.x + r.width > 1.0001 || r.y + r.height > 1.0001) {
          throw new HttpError(400, 'rect values must be normalized to 0..1 and stay inside the surface');
        }
        if (typeof payload.comment !== 'string' || !payload.comment.trim()) throw new HttpError(400, 'comment is required');
        if (payload.comment.length > 4000) throw new HttpError(400, 'comment: max 4000 characters');
        for (const key of ['routeOrActivity', 'deviceLabel'] as const) {
          const v = (payload as unknown as Record<string, unknown>)[key];
          if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 2000)) throw new HttpError(400, `${key}: string, max 2000 characters`);
        }
        return this.api.addAiAnnotation(payload);
      }
      case '/versions': {
        if (!this.api.listVersions) throw new HttpError(404, 'Versions are not supported by this Workbench');
        return this.api.listVersions(asBool(input['refresh']));
      }
      case '/versions/show': {
        requirePost();
        if (!this.api.showVersion) throw new HttpError(404, 'Versions are not supported by this Workbench');
        const payload: ShowVersionPayload = {};
        for (const key of ['id', 'compareId'] as const) {
          if (!(key in input)) continue;
          const v = input[key];
          if (v !== null && typeof v !== 'string') throw new HttpError(400, `${key} must be a version id, "live" or null`);
          payload[key] = v;
        }
        if ('surface' in input) {
          const sf = input['surface'];
          if (sf !== 'desktop' && sf !== 'mobile' && sf !== 'both') throw new HttpError(400, 'surface must be desktop, mobile or both');
          payload.surface = sf;
        }
        return this.api.showVersion(payload);
      }
      case '/versions/diff': {
        requirePost();
        if (!this.api.diffVersions) throw new HttpError(404, 'Version diff is not supported by this Workbench');
        const a = input['a'];
        const b = input['b'];
        if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) throw new HttpError(400, 'a and b (version id or "live") are required');
        const sub = input['path'];
        const maxLines = input['maxLines'];
        return this.api.diffVersions({
          a,
          b,
          ...(typeof sub === 'string' && sub ? { path: sub } : {}),
          ...(typeof maxLines === 'number' && Number.isFinite(maxLines) ? { maxLines: Math.max(20, Math.min(4000, Math.round(maxLines))) } : {}),
        });
      }
      case '/phone/install':
      case '/phone/status': {
        if (!this.api.installOnPhone) throw new HttpError(404, 'installOnPhone is not supported by this Workbench');
        if (route === '/phone/status') return this.api.installOnPhone({ status: true });
        requirePost();
        const waitMs = Number(input['waitMs']);
        const timeoutMs = Number(input['timeoutMs']);
        return this.api.installOnPhone({
          ...(input['build'] === false || input['build'] === 'false' ? { build: false } : {}),
          ...(Number.isFinite(waitMs) && waitMs >= 0 ? { waitMs: Math.min(waitMs, 3_600_000) } : {}),
          ...(Number.isFinite(timeoutMs) && timeoutMs >= 0 ? { timeoutMs: Math.min(timeoutMs, 900_000) } : {}),
          ...(asBool(input['cancel']) ? { cancel: true } : {}),
        });
      }
      case '/errors': {
        if (!this.api.getErrors) throw new HttpError(404, 'getErrors is not supported by this Workbench');
        const project = input['project'];
        return this.api.getErrors({
          ...(typeof project === 'string' && project.trim() ? { project: project.trim() } : {}),
          ...(asBool(input['keep']) ? { keep: true } : {}),
        });
      }
      case '/dev/ensure': {
        requirePost();
        if (!this.api.ensureDev) throw new HttpError(404, 'ensureDev is not supported by this Workbench');
        const project = input['project'];
        if (project !== undefined && project !== null && typeof project !== 'string') throw new HttpError(400, 'project must be a path');
        const timeoutMs = Number(input['timeoutMs']);
        return this.api.ensureDev({
          ...(typeof project === 'string' && project.trim() ? { project: project.trim() } : {}),
          ...(asBool(input['restart']) ? { restart: true } : {}),
          ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs: Math.min(timeoutMs, 600000) } : {}),
        });
      }
      case '/whiteboard': {
        if (!this.api.getWhiteboard) throw new HttpError(404, 'Whiteboard is not supported by this Workbench');
        const project = input['project'];
        const board = input['board'] === 'ai' ? 'ai' : input['board'] === 'collab' ? 'collab' : undefined;
        return this.api.getWhiteboard({
          ...(typeof project === 'string' && project.trim() ? { project: project.trim() } : {}),
          ...(board ? { board } : {}),
        });
      }
      case '/whiteboard/apply': {
        requirePost();
        if (!this.api.applyWhiteboard) throw new HttpError(404, 'Whiteboard is not supported by this Workbench');
        const arr = (k: string): unknown[] | undefined => {
          const v = input[k];
          if (v === undefined || v === null) return undefined;
          if (!Array.isArray(v)) throw new HttpError(400, `${k} must be an array`);
          if (v.length > 400) throw new HttpError(400, `${k}: max 400 entries`);
          if (k !== 'deleteIds' && v.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) throw new HttpError(400, `${k}: every entry must be an object`);
          return v;
        };
        const nodes = arr('nodes');
        const edges = arr('edges');
        const update = arr('update');
        const deleteIds = arr('deleteIds');
        const mermaid = input['mermaid'];
        if (mermaid !== undefined && typeof mermaid !== 'string') throw new HttpError(400, 'mermaid must be text');
        const layout = input['layout'];
        if (layout !== undefined && !['auto', 'TB', 'LR', 'grid', 'none'].includes(layout as string)) throw new HttpError(400, 'layout must be auto, TB, LR, grid or none');
        const str = (k: string): string | undefined => (typeof input[k] === 'string' && (input[k] as string).trim() ? (input[k] as string) : undefined);
        const payload: WhiteboardApplyPayload = {};
        if (str('project')) payload.project = str('project')!.trim();
        if (input['board'] === 'ai' || input['board'] === 'collab') payload.board = input['board'];
        if (str('title')) payload.title = str('title')!.slice(0, 200);
        if (nodes) payload.nodes = nodes as WhiteboardApplyPayload['nodes'];
        if (edges) payload.edges = edges as WhiteboardApplyPayload['edges'];
        if (update) payload.update = update as WhiteboardApplyPayload['update'];
        if (deleteIds) payload.deleteIds = deleteIds.filter((x): x is string => typeof x === 'string');
        if (typeof mermaid === 'string' && mermaid.trim()) payload.mermaid = mermaid.slice(0, 50000);
        if (layout) payload.layout = layout as WhiteboardApplyPayload['layout'];
        const sections = input['sections'];
        if (sections !== undefined && sections !== null) {
          if (!Array.isArray(sections)) throw new HttpError(400, 'sections must be an array');
          if (sections.length > 24) throw new HttpError(400, 'sections: max 24');
          payload.sections = sections.filter((x): x is NonNullable<WhiteboardApplyPayload['sections']>[number] => !!x && typeof x === 'object' && typeof (x as { title?: unknown }).title === 'string');
        }
        const sectionColumns = Number(input['sectionColumns']);
        if (Number.isFinite(sectionColumns) && sectionColumns > 0) payload.sectionColumns = Math.min(6, Math.round(sectionColumns));
        if (asBool(input['clear'])) payload.clear = true;
        if (input['reveal'] === false || input['reveal'] === 'false') payload.reveal = false;
        else if (input['reveal'] === true || input['reveal'] === 'true') payload.reveal = true;
        return this.api.applyWhiteboard(payload);
      }
      case '/whiteboard/claim': {
        requirePost();
        if (!this.api.claimWhiteboard) throw new HttpError(404, 'Whiteboard is not supported by this Workbench');
        const raw = input['claim'];
        const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
        let claim: import('@visual-workbench/core').WhiteboardClaim | null = null;
        if (raw && typeof raw === 'object') {
          const c = raw as Record<string, unknown>;
          claim = {};
          for (const k of ['x', 'y'] as const) if (n(c[k]) !== undefined) claim[k] = Math.max(-1e6, Math.min(1e6, n(c[k])!));
          for (const k of ['w', 'h'] as const) if (n(c[k]) !== undefined) claim[k] = Math.max(1, Math.min(1e5, n(c[k])!));
          if (Array.isArray(c['ids'])) claim.ids = c['ids'].filter((x): x is string => typeof x === 'string').slice(0, 400);
          if (typeof c['label'] === 'string') claim.label = c['label'].slice(0, 80);
        }
        const project = typeof input['project'] === 'string' && input['project'].trim() ? input['project'].trim() : undefined;
        const board = input['board'] === 'ai' ? 'ai' : input['board'] === 'collab' ? 'collab' : undefined;
        return this.api.claimWhiteboard({ claim, ...(board ? { board } : {}), ...(project ? { project } : {}) });
      }
      case '/annotations/status': {
        requirePost();
        const payload = input as unknown as UpdateAnnotationStatusPayload;
        if (typeof payload.id !== 'string' || !payload.id) throw new HttpError(400, 'id is required');
        if (!STATUSES.includes(payload.status) || payload.status === ('all' as string)) throw new HttpError(400, 'invalid status');
        const note = (payload as unknown as Record<string, unknown>)['note'];
        if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 4000)) throw new HttpError(400, 'note: string, max 4000 characters');
        return this.api.updateAnnotationStatus(payload);
      }
      case '/wait-for-reload': {
        const raw = input['timeoutMs'];
        const timeoutMs = raw === undefined ? undefined : Number(raw);
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) throw new HttpError(400, 'timeoutMs must be a positive number');
        return this.api.waitForReload(timeoutMs === undefined ? undefined : Math.min(timeoutMs, 120000));
      }
      default:
        throw new HttpError(404, `Unknown endpoint ${route}`);
    }
  }
}
