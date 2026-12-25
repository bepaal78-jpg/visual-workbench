import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_WORKBENCH_RPC_PORT } from '@visual-workbench/core';
import type {
  EnsureDevPayload,
  PhoneInstallOptions,
  PhoneInstallStatus,
  GetErrorsPayload,
  GetErrorsResult,
  WhiteboardApplyPayload,
  WhiteboardApplyResult,
  WhiteboardGetResult,
  EnsureDevResult,
  AddAiAnnotationPayload,
  AnnotationStatus,
  CaptureResult,
  InspectResult,
  InteractPayload,
  ShowVersionPayload,
  DiffVersionsPayload,
  DiffVersionsResult,
  ShowVersionResult,
  SurfaceType,
  UIAnnotation,
  UpdateAnnotationStatusPayload,
  WaitForReloadResult,
  WorkbenchRpcApi,
  WorkbenchStateSnapshot,
  WorkbenchVersionsResult,
} from '@visual-workbench/core';

/**
 * HTTP contract spoken with Workbench Desktop (JSON in / JSON out):
 *   GET  /health
 *   GET  /state
 *   GET  /capture?surface=desktop|mobile&includeAnnotations=true|false
 *   GET  /inspect?surface=desktop|mobile
 *   POST /interact              body: InteractPayload
 *   GET  /annotations?status=open|queued|in_progress|resolved|all
 *   POST /annotations/ai        body: AddAiAnnotationPayload
 *   POST /annotations/status    body: UpdateAnnotationStatusPayload
 *   GET  /wait-for-reload?timeoutMs=5000
 *   GET  /versions?refresh=true
 *   POST /versions/show         body: ShowVersionPayload
 *   POST /dev/ensure            body: EnsureDevPayload
 *   POST /phone/install         body: { build?, waitMs?, timeoutMs?, cancel? }
 *   GET  /phone/status
 *   POST /errors                body: GetErrorsPayload
 * Errors are answered with a non-2xx status and an optional `{ "error": "message" }` body.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface WorkbenchRpcClientOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  /** Default request timeout in ms (default 15000). */
  timeoutMs?: number;
  /** Access token; default: resolveRpcToken() on every request (the Workbench may create it later). */
  token?: string;
}

export class WorkbenchRpcError extends Error {
  readonly status: number | null;
  readonly notRunning: boolean;
  constructor(message: string, status: number | null = null, notRunning = false) {
    super(message);
    this.name = 'WorkbenchRpcError';
    this.status = status;
    this.notRunning = notRunning;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** One HTTP call stays well below undici's 300 s header limit; longer waits are many short calls. */
const SLICE_MS = 45_000;
/** How long a dropped connection may take to come back (the Workbench re-opens its SSH tunnel by itself). */
const RECONNECT_MS = 8_000;

/** System/undici error code behind a failed fetch ("fetch failed" hides it in cause). */
function errorCode(error: unknown): string {
  const e = error as { code?: unknown; cause?: { code?: unknown; errors?: { code?: unknown }[] } } | null;
  const code = e?.cause?.code ?? e?.cause?.errors?.[0]?.code ?? e?.code;
  return typeof code === 'string' ? code : '';
}

function trimSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

export function resolveRpcBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['WORKBENCH_RPC_URL']?.trim();
  if (fromEnv) return trimSlashes(fromEnv);
  const port = Number(env['WORKBENCH_RPC_PORT']?.trim());
  const usePort = Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_WORKBENCH_RPC_PORT;
  return `http://127.0.0.1:${usePort}`;
}

/** Access token: WORKBENCH_RPC_TOKEN, else the one the Workbench keeps in ~/.t3-workbench/rpc-token. */
export function resolveRpcToken(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['WORKBENCH_RPC_TOKEN']?.trim();
  if (fromEnv) return fromEnv;
  try {
    return readFileSync(join(homedir(), '.t3-workbench', 'rpc-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

export class WorkbenchRpcClient implements WorkbenchRpcApi {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly explicitToken: string | undefined;
  /** Unreachable a moment ago: the next calls fail right away instead of waiting for a reconnect again. */
  private downUntil = 0;

  constructor(options: WorkbenchRpcClientOptions = {}) {
    this.baseUrl = trimSlashes(options.baseUrl ?? resolveRpcBaseUrl());
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.explicitToken = options.token;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; timeoutMs?: number; repeatable?: boolean } = {},
  ): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const token = this.explicitToken ?? resolveRpcToken();
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/json',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(token ? { 'x-workbench-token': token } : {}),
      },
    };
    if (method === 'POST') init.body = JSON.stringify(options.body ?? {});

    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const reconnectUntil = Date.now() < this.downUntil ? 0 : Date.now() + Math.min(RECONNECT_MS, timeoutMs / 2);
    let response: Response;
    let raw: string;
    for (;;) {
      try {
        init.signal = AbortSignal.timeout(timeoutMs);
        response = await this.fetchImpl(url.toString(), init);
        raw = await response.text();
        this.downUntil = 0;
        break;
      } catch (error) {
        const code = errorCode(error);
        if ((error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) || /^UND_ERR_(HEADERS|BODY)_TIMEOUT$/.test(code)) {
          throw new WorkbenchRpcError(
            `Workbench Desktop is connected but still busy: no answer to ${method} ${path} within ${timeoutMs} ms (${this.baseUrl}). Call the tool again.`,
          );
        }
        // Refused = never sent. A connection cut half way is only repeated when that cannot do something twice.
        const retry = code === 'ECONNREFUSED' || ((method === 'GET' || options.repeatable === true) && /^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/.test(code));
        if (retry && Date.now() < reconnectUntil) {
          await sleep(500);
          continue;
        }
        this.downUntil = Date.now() + 30_000;
      throw new WorkbenchRpcError(
        `Workbench Desktop is not running or not reachable at ${this.baseUrl}. ` +
          'Start the Visual Workbench app (or set WORKBENCH_RPC_URL) and try again. ' +
          'Meanwhile keep editing files – they show up as soon as it is back; do not start a dev server yourself.' +
          (code ? ` (${code})` : ''),
          null,
          true,
        );
      }
    }

    let parsed: unknown = undefined;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      const detail =
        parsed && typeof parsed === 'object' && 'error' in parsed ? String((parsed as { error: unknown }).error) : raw.slice(0, 200);
      throw new WorkbenchRpcError(
        `Workbench RPC ${method} ${path} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status,
      );
    }
    if (parsed === undefined) {
      throw new WorkbenchRpcError(`Workbench RPC ${method} ${path} returned an invalid (non-JSON) response.`, response.status);
    }
    return parsed as T;
  }

  health(): Promise<{ ok: boolean; [key: string]: unknown }> {
    return this.request('GET', '/health', { timeoutMs: 3000 });
  }

  getState(): Promise<WorkbenchStateSnapshot> {
    return this.request('GET', '/state');
  }

  capture(surface: SurfaceType, includeAnnotations = false, maxWidth?: number): Promise<CaptureResult> {
    return this.request('GET', '/capture', { query: { surface, includeAnnotations, maxWidth }, timeoutMs: 30000 });
  }

  inspect(surface: SurfaceType): Promise<InspectResult> {
    return this.request('GET', '/inspect', { query: { surface }, timeoutMs: 30000 });
  }

  interact(payload: InteractPayload): Promise<{ ok: boolean; detail?: string }> {
    return this.request('POST', '/interact', { body: payload });
  }

  getAnnotations(statusFilter: AnnotationStatus | 'all' = 'all'): Promise<UIAnnotation[]> {
    return this.request('GET', '/annotations', { query: { status: statusFilter } });
  }

  addAiAnnotation(payload: AddAiAnnotationPayload): Promise<UIAnnotation> {
    return this.request('POST', '/annotations/ai', { body: payload });
  }

  updateAnnotationStatus(payload: UpdateAnnotationStatusPayload): Promise<UIAnnotation | null> {
    return this.request('POST', '/annotations/status', { body: payload });
  }

  waitForReload(timeoutMs = 5000): Promise<WaitForReloadResult> {
    return this.request('GET', '/wait-for-reload', { query: { timeoutMs }, timeoutMs: timeoutMs + 5000 });
  }

  listVersions(refresh = false): Promise<WorkbenchVersionsResult> {
    return this.request('GET', '/versions', { query: { refresh }, timeoutMs: 45000 });
  }

  showVersion(payload: ShowVersionPayload): Promise<ShowVersionResult> {
    // A remote version is fetched once before it can be shown.
    return this.request('POST', '/versions/show', { body: payload, timeoutMs: 200000 });
  }

  diffVersions(payload: DiffVersionsPayload): Promise<DiffVersionsResult> {
    return this.request('POST', '/versions/diff', { body: payload, timeoutMs: 200000 });
  }
  ensureDev(payload: EnsureDevPayload): Promise<EnsureDevResult> {
    return this.ensureDevSliced(payload);
  }
  installOnPhone(payload: PhoneInstallOptions & { timeoutMs?: number; cancel?: boolean; status?: boolean }): Promise<PhoneInstallStatus> {
    if (payload.status) return this.request('GET', '/phone/status', { timeoutMs: 15000 });
    return this.installPolled(payload);
  }
  getErrors(payload: GetErrorsPayload): Promise<GetErrorsResult> {
    return this.request('POST', '/errors', { body: payload, timeoutMs: 15000, repeatable: payload.keep === true });
  }
  getWhiteboard(payload: { project?: string }): Promise<WhiteboardGetResult> {
    return this.request('POST', '/whiteboard', { body: payload, timeoutMs: 15000 });
  }
  applyWhiteboard(payload: WhiteboardApplyPayload): Promise<WhiteboardApplyResult & { project: string | null }> {
    return this.request('POST', '/whiteboard/apply', { body: payload, timeoutMs: 20000 });
  }
  claimWhiteboard(payload: Parameters<NonNullable<WorkbenchRpcApi['claimWhiteboard']>>[0]): ReturnType<NonNullable<WorkbenchRpcApi['claimWhiteboard']>> {
    return this.request('POST', '/whiteboard/claim', { body: payload, timeoutMs: 10000 });
  }

  /** Waits in short calls until the page answers, the start failed or the time is used up. */
  private async ensureDevSliced(payload: EnsureDevPayload): Promise<EnsureDevResult> {
    const t0 = Date.now();
    const total = Math.min(600_000, payload.timeoutMs ?? 180_000);
    let restart = payload.restart;
    for (;;) {
      const left = Math.max(1000, total - (Date.now() - t0));
      const slice = Math.min(SLICE_MS, left);
      const body: EnsureDevPayload = { ...payload, timeoutMs: slice };
      if (!restart) delete body.restart;
      // Opening a project may take longer than the slice itself (mirror check, SSH).
      const r = await this.request<EnsureDevResult>('POST', '/dev/ensure', { body, timeoutMs: slice + 60_000, repeatable: !restart });
      restart = false;
      const waiting = !r.ok && (r.status === 'starting' || r.status === 'reloading' || r.status === 'running');
      const wrongProject = /anderes Projekt|another project/i.test(r.detail ?? '');
      if (!waiting || wrongProject || Date.now() - t0 >= total - 500) return { ...r, waitedMs: Date.now() - t0 };
      await sleep(300);
    }
  }

  /** Starts the install and follows its status in short calls (a build takes minutes). */
  private async installPolled(payload: PhoneInstallOptions & { timeoutMs?: number; cancel?: boolean }): Promise<PhoneInstallStatus> {
    const t0 = Date.now();
    const total = Math.min(900_000, payload.timeoutMs ?? 600_000);
    let s = await this.request<PhoneInstallStatus>('POST', '/phone/install', { body: { ...payload, timeoutMs: 0 }, timeoutMs: 60_000 });
    while (s.running && !payload.cancel && Date.now() - t0 < total) {
      await sleep(Math.min(1500, Math.max(50, total - (Date.now() - t0))));
      s = await this.request<PhoneInstallStatus>('GET', '/phone/status', { timeoutMs: 15_000 });
    }
    return s;
  }
}
