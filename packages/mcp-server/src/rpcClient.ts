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

  constructor(options: WorkbenchRpcClientOptions = {}) {
    this.baseUrl = trimSlashes(options.baseUrl ?? resolveRpcBaseUrl());
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.explicitToken = options.token;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; timeoutMs?: number } = {},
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
      signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
    };
    if (method === 'POST') init.body = JSON.stringify(options.body ?? {});

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), init);
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new WorkbenchRpcError(
          `Workbench Desktop did not answer ${method} ${path} within ${options.timeoutMs ?? this.timeoutMs} ms (${this.baseUrl}).`,
        );
      }
      throw new WorkbenchRpcError(
        `Workbench Desktop is not running or not reachable at ${this.baseUrl}. ` +
          'Start the Visual Workbench app (or set WORKBENCH_RPC_URL) and try again.',
        null,
        true,
      );
    }

    const raw = await response.text();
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
    return this.request('POST', '/dev/ensure', { body: payload, timeoutMs: Math.min(600000, (payload.timeoutMs ?? 180000) + 60000) });
  }
  installOnPhone(payload: PhoneInstallOptions & { timeoutMs?: number; cancel?: boolean; status?: boolean }): Promise<PhoneInstallStatus> {
    if (payload.status) return this.request('GET', '/phone/status', { timeoutMs: 15000 });
    return this.request('POST', '/phone/install', { body: payload, timeoutMs: Math.min(960000, (payload.timeoutMs ?? 600000) + 60000) });
  }
  getErrors(payload: GetErrorsPayload): Promise<GetErrorsResult> {
    return this.request('POST', '/errors', { body: payload, timeoutMs: 15000 });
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


}
