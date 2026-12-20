import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { CaptureResult, ChatMessage, SurfaceType, UIAnnotation } from '@visual-workbench/core';
import { BUILTIN_MOBILE_PRESETS } from '@visual-workbench/core';
import { buildChildEnv, killProcessTree, killProcessTreeSync } from '@visual-workbench/adapters';
import type { ChatEvent, SendChatPayload, T3ConnectionStatus } from '../preload/api.js';
import type { StateStore } from './stateStore.js';

export const CACHE_DIR_NAME = '.t3workbench-cache';
const MODEL_PATTERN = /^[\w.:/\-[\]]{1,80}$/;
const REASONING_PATTERN = /^(low|medium|high|xhigh|max|ultrathink)$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLI_CHECK_TTL_MS = 60_000;

export interface T3BridgeDeps {
  store: StateStore;
  capture(surface: SurfaceType, includeAnnotations: boolean): Promise<CaptureResult>;
  emit(event: ChatEvent): void;
  rpcStatus(): { port: number; listening: boolean };
}

type Transport = 'claude-cli' | 'gemini-cli';

interface PreparedContext {
  prompt: string;
  cacheDir: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function pct(n: number): string {
  return `${Math.round(n * 1000) / 10}%`;
}

async function commandExists(cmd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    execFile(finder, [cmd], { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(!err && Boolean(stdout.toString().trim())));
  });
}

/**
 * Sends Workbench chat requests – with the attached `[D*]`/`[M*]` annotations and
 * screenshots (saved to `<project>/.t3workbench-cache/`) – to an AI coding agent in
 * the `[WB] <App>` project context, streaming the reply as ChatEvents.
 *
 * Transport: local Claude Code CLI (`claude -p --output-format stream-json`, with a
 * persistent session per project) or Gemini CLI. The T3 Code server is health-checked
 * via `checkConnection()`; its thread RPC contract is not wired here yet.
 */
export class T3Bridge {
  private queue: Promise<void> = Promise.resolve();
  private active: ChildProcess | null = null;
  private disposed = false;
  private cliCache: { at: number; claude: boolean; gemini: boolean; claudePartial: boolean } | null = null;

  constructor(private readonly deps: T3BridgeDeps) {}

  // --------------------------------------------------------- public API

  async send(payload: SendChatPayload): Promise<ChatMessage> {
    const store = this.deps.store;
    const content = String(payload?.content ?? '').trim();
    if (!content) throw new Error('Nachricht ist leer');
    if (!store.hasProject()) throw new Error('Kein Projekt geöffnet');
    if (payload.model && !MODEL_PATTERN.test(payload.model)) throw new Error(`Ungültiger Modellname: ${payload.model}`);

    const annotations = this.pickAnnotations(payload.attachAnnotationIds ?? payload.annotationIds);
    const userMessage: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content,
      createdAt: nowIso(),
      ...(payload.model ? { model: payload.model } : {}),
      ...(annotations.length ? { attachedAnnotationIds: annotations.map((a) => a.id) } : {}),
    };
    store.addChatMessage(userMessage);
    this.deps.emit({ type: 'message', message: userMessage });

    const assistant: ChatMessage = { id: randomUUID(), role: 'assistant', content: '', createdAt: nowIso(), ...(payload.model ? { model: payload.model } : {}) };
    store.addChatMessage(assistant);
    this.deps.emit({ type: 'message', message: assistant });

    // Queue: one agent run at a time per project.
    this.queue = this.queue.then(() => this.run(payload, content, annotations, assistant.id)).catch(() => undefined);
    return userMessage;
  }

  /** Builds the full agent prompt (context, annotations, screenshots) without running an agent. */
  async buildPrompt(payload: SendChatPayload): Promise<{ prompt: string; content: string; annotationIds: string[] }> {
    const content = String(payload?.content ?? '').trim();
    if (!content) throw new Error('Nachricht ist leer');
    if (!this.deps.store.hasProject()) throw new Error('Kein Projekt geöffnet');
    const annotations = this.pickAnnotations(payload.attachAnnotationIds ?? payload.annotationIds);
    const ctx = await this.prepareContext(payload, content, annotations);
    return { prompt: ctx.prompt, content, annotationIds: annotations.map((a) => a.id) };
  }

  async checkConnection(): Promise<T3ConnectionStatus> {
    const config = this.deps.store.getConfig();
    const serverUrl = config.t3Code.serverUrl;
    let serverReachable = false;
    let detail = '';
    try {
      const res = await fetch(serverUrl, { method: 'GET', signal: AbortSignal.timeout(1500) });
      serverReachable = true;
      detail = `T3 Code Server antwortet (HTTP ${res.status}).`;
      await res.body?.cancel().catch(() => undefined);
    } catch (err) {
      detail = `T3 Code Server unter ${serverUrl} nicht erreichbar (${(err as Error).name === 'TimeoutError' ? 'Timeout' : (err as Error).message}).`;
    }
    const cli = await this.cliAvailability();
    const transport = cli.claude ? 'claude-cli' : cli.gemini ? 'gemini-cli' : 'none';
    detail += transport === 'none' ? ' Keine lokale KI-CLI (claude / gemini) gefunden.' : ` Chat läuft über ${transport === 'claude-cli' ? 'Claude Code CLI' : 'Gemini CLI'}.`;
    const rpc = this.deps.rpcStatus();
    return {
      connected: serverReachable || transport !== 'none',
      serverReachable,
      serverUrl,
      transport,
      cliAvailable: { claude: cli.claude, gemini: cli.gemini },
      projectTitle: config.t3Code.projectTitle,
      threadPrefix: config.t3Code.threadPrefix,
      mcpPort: rpc.port,
      rpcPort: rpc.port,
      rpcListening: rpc.listening,
      detail,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const child = this.active;
    this.active = null;
    if (child?.pid != null && child.exitCode === null) await killProcessTree(child.pid);
  }

  killSync(): void {
    this.disposed = true;
    const child = this.active;
    if (child?.pid != null && child.exitCode === null) killProcessTreeSync(child.pid);
  }

  // -------------------------------------------------------- internals

  private pickAnnotations(ids?: string[]): UIAnnotation[] {
    const all = this.deps.store.getAnnotations('all');
    if (ids && ids.length) return all.filter((a) => ids.includes(a.id));
    return all.filter((a) => a.selectedForPrompt && a.status !== 'resolved');
  }

  private async cliAvailability(): Promise<{ claude: boolean; gemini: boolean; claudePartial: boolean }> {
    if (this.cliCache && Date.now() - this.cliCache.at < CLI_CHECK_TTL_MS) return this.cliCache;
    const [claude, gemini] = await Promise.all([commandExists('claude'), commandExists('gemini')]);
    let claudePartial = false;
    if (claude) {
      claudePartial = await new Promise<boolean>((resolve) => {
        execFile('claude', ['--help'], { shell: process.platform === 'win32', windowsHide: true, timeout: 10000, env: buildChildEnv() }, (err, stdout) =>
          resolve(!err && /--include-partial-messages/.test(String(stdout))),
        );
      });
    }
    this.cliCache = { at: Date.now(), claude, gemini, claudePartial };
    return this.cliCache;
  }

  private status(messageId: string, status: string): void {
    this.deps.emit({ type: 'status', messageId, status });
  }

  private async run(payload: SendChatPayload, content: string, annotations: UIAnnotation[], messageId: string): Promise<void> {
    if (this.disposed) return;
    const store = this.deps.store;
    let text = '';
    const append = (delta: string): void => {
      if (!delta) return;
      text += delta;
      store.updateChatMessage(messageId, { content: text }, false);
      this.deps.emit({ type: 'delta', messageId, delta, content: text });
    };
    try {
      this.status(messageId, 'Kontext + Screenshots werden vorbereitet…');
      const ctx = await this.prepareContext(payload, content, annotations);
      const cli = await this.cliAvailability();
      const transport = this.chooseTransport(payload, cli);
      if (!transport) throw new Error('Keine KI-CLI gefunden. Bitte Claude Code (`claude`) oder Gemini CLI (`gemini`) installieren und im PATH verfügbar machen.');
      this.status(messageId, transport === 'claude-cli' ? 'Claude Code arbeitet…' : 'Gemini arbeitet…');
      if (transport === 'claude-cli') await this.runClaude(ctx, payload.model, payload.reasoning, cli.claudePartial, messageId, append);
      else await this.runGemini(ctx, payload.model, append);
      if (!text.trim()) append('(Keine Textantwort erhalten.)');
      const final = store.updateChatMessage(messageId, { content: text }, true);
      if (final) this.deps.emit({ type: 'done', message: final });
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const final = store.updateChatMessage(messageId, { content: text ? `${text}\n\n⚠️ ${msg}` : `⚠️ ${msg}` }, true);
      this.deps.emit({ type: 'error', messageId, error: msg });
      if (final) this.deps.emit({ type: 'done', message: final });
    }
  }

  private chooseTransport(payload: SendChatPayload, cli: { claude: boolean; gemini: boolean }): Transport | null {
    const provider = payload.provider ?? 'auto';
    const wantsGemini = provider === 'gemini' || (provider === 'auto' && /^gemini/i.test(payload.model ?? ''));
    if (wantsGemini) return cli.gemini ? 'gemini-cli' : cli.claude && provider === 'auto' ? 'claude-cli' : null;
    if (provider === 'claude') return cli.claude ? 'claude-cli' : null;
    return cli.claude ? 'claude-cli' : cli.gemini ? 'gemini-cli' : null;
  }

  private async prepareContext(payload: SendChatPayload, content: string, annotations: UIAnnotation[]): Promise<PreparedContext> {
    const store = this.deps.store;
    const snap = store.getSnapshot();
    const config = snap.config;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const cacheRoot = path.join(config.projectPath, CACHE_DIR_NAME);
    const cacheDir = path.join(cacheRoot, `chat-${stamp}`);
    await fs.mkdir(cacheDir, { recursive: true });
    // Keep the target repo clean even without a root .gitignore entry.
    await fs.writeFile(path.join(cacheRoot, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
    const rel = (p: string): string => path.relative(config.projectPath, p).replace(/\\/g, '/');

    // 1) Annotation crops.
    const cropPaths = new Map<string, string>();
    for (const a of annotations) {
      const m = a.thumbnailDataUrl?.match(/^data:image\/(png|jpeg|webp);base64,(.+)$/);
      if (!m) continue;
      const safeId = a.id.replace(/[^a-zA-Z0-9_-]/g, '_') || 'item';
      const file = path.join(cacheDir, `${safeId}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
      await fs.writeFile(file, Buffer.from(m[2]!, 'base64'));
      cropPaths.set(a.id, rel(file));
    }

    // 2) Full screenshots (with markers drawn in).
    let surfaces: SurfaceType[];
    if (payload.attachScreenshots === true) surfaces = ['desktop', 'mobile'];
    else if (Array.isArray(payload.attachScreenshots)) surfaces = payload.attachScreenshots;
    else if (payload.attachScreenshots === false) surfaces = [];
    else surfaces = [...new Set(annotations.map((a) => a.surface))];
    const shots: string[] = [];
    for (const surface of surfaces) {
      try {
        const cap = await this.deps.capture(surface, true);
        const file = path.join(cacheDir, `${surface}-full.png`);
        await fs.writeFile(file, Buffer.from(cap.pngBase64, 'base64'));
        shots.push(`- ${surface}: ${rel(file)} (${cap.width}×${cap.height}, ${cap.deviceLabel}, ${cap.urlOrActivity})`);
      } catch (err) {
        shots.push(`- ${surface}: Screenshot fehlgeschlagen (${(err as Error).message})`);
      }
    }

    // 3) Machine-readable context.
    const contextJson = {
      project: config.t3Code.projectTitle,
      projectPath: config.projectPath,
      framework: config.framework,
      devServer: snap.devServer,
      desktopUrl: snap.desktopCurrentUrl || snap.devServer.desktopUrl,
      mobileUrl: snap.mobileCurrentUrl || snap.devServer.mobileUrl,
      annotations: annotations.map(({ thumbnailDataUrl: _t, ...a }) => ({ ...a, cropFile: cropPaths.get(a.id) ?? null })),
    };
    const contextFile = path.join(cacheDir, 'context.json');
    await fs.writeFile(contextFile, JSON.stringify(contextJson, null, 2));

    // 4) Prompt.
    const profile = BUILTIN_MOBILE_PRESETS.find((p) => p.id === config.activeMobileProfileId);
    const rpc = this.deps.rpcStatus();
    const lines: string[] = [
      `${config.t3Code.threadPrefix} Projekt ${config.t3Code.projectTitle}`,
      `Projektpfad: ${config.projectPath}`,
      `Framework: ${config.framework} · Dev-Server: ${snap.devServer.status}${snap.devServer.desktopUrl ? ` (${snap.devServer.desktopUrl})` : ''}`,
      `Desktop-Ansicht: ${snap.desktopCurrentUrl || '–'} · Handy-Ansicht: ${profile?.name ?? config.activeMobileProfileId} ${config.mobileOrientation} (${config.mobileBridgeMode})`,
    ];
    if (rpc.listening) {
      lines.push(
        `Visual Workbench MCP/RPC aktiv (http://127.0.0.1:${rpc.port}). Tools: workbench_get_state, workbench_capture_desktop/mobile, workbench_inspect_desktop/mobile, workbench_interact_*, workbench_get_annotations, workbench_add_ai_annotation, workbench_update_annotation_status, workbench_wait_for_reload, workbench_list_versions, workbench_show_version.`,
      );
      if (config.t3Code.autoVerifyAfterEdit) {
        lines.push('Auto-Verify: Nach jeder Code-Änderung workbench_wait_for_reload aufrufen, dann Desktop + Handy per Screenshot prüfen und erledigte Markierungen auf "resolved" setzen.');
      }
    }
    if (annotations.length) {
      lines.push('', `Markierungen (Details: ${rel(contextFile)}):`);
      for (const a of annotations) {
        const r = a.rect;
        lines.push(
          `[${a.id}] ${a.surface === 'desktop' ? 'Desktop' : 'Handy'} · ${a.deviceLabel}${a.versionName ? ` · Version „${a.versionName}“` : ''} · Route ${a.routeOrActivity}${a.linkedIds?.length ? ` · verbunden mit ${a.linkedIds.map((l) => `[${l}]`).join(', ')}` : ''} · Bereich x=${pct(r.x)} y=${pct(r.y)} w=${pct(r.width)} h=${pct(r.height)} · Status ${a.status}`,
        );
        if (a.domContext) {
          const d = a.domContext;
          lines.push(`    Element: ${d.selector}${d.componentName ? ` · Komponente ${d.componentName}` : ''}${d.sourceFileHint ? ` · Quelle ${d.sourceFileHint}` : ''}${d.textPreview ? ` · Text "${d.textPreview}"` : ''}`);
        }
        lines.push(`    Kommentar: ${a.comment || '(kein Kommentar)'}`);
        const crop = cropPaths.get(a.id);
        if (crop) lines.push(`    Ausschnitt: ${crop}`);
      }
    }
    if (shots.length) lines.push('', 'Screenshots (Marker eingezeichnet):', ...shots);
    lines.push('', '---', content);
    return { prompt: lines.join('\n'), cacheDir };
  }

  private spawnCli(cmd: string, args: string[], cwd: string, extraEnv?: Record<string, string | undefined>): ChildProcess {
    // shell:true on Windows resolves claude.cmd / gemini.cmd; args never contain user text
    // (the prompt goes through stdin), so no shell-injection surface.
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === 'win32',
      env: buildChildEnv({ FORCE_COLOR: '0', NO_COLOR: '1', ...(extraEnv ?? {}) }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    this.active = child;
    child.once('exit', () => {
      if (this.active === child) this.active = null;
    });
    return child;
  }

  private async runClaude(
    ctx: PreparedContext,
    model: string | undefined,
    reasoning: string | undefined,
    partial: boolean,
    messageId: string,
    append: (d: string) => void,
  ): Promise<void> {
    const store = this.deps.store;
    const cwd = store.getConfig().projectPath;
    const cleanReasoning = reasoning && REASONING_PATTERN.test(reasoning) ? reasoning.toLowerCase() : undefined;
    const mappedEffort =
      cleanReasoning === 'ultrathink' ? 'max' : cleanReasoning === 'xhigh' ? 'high' : cleanReasoning;
    const attempt = async (resume: boolean): Promise<{ code: number | null; stderr: string; gotOutput: boolean }> => {
      let sessionId = store.getChatSessionId();
      if (sessionId && !UUID_PATTERN.test(sessionId)) {
        sessionId = null;
        store.setChatSessionId(null);
      }
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits'];
      if (partial) args.push('--include-partial-messages');
      if (model) args.push('--model', model);
      if (resume && sessionId) args.push('--resume', sessionId);
      else {
        sessionId = randomUUID();
        args.push('--session-id', sessionId);
      }
      if (this.disposed) return { code: null, stderr: '', gotOutput: false };
      const child = this.spawnCli(
        'claude',
        args,
        cwd,
        mappedEffort ? { CLAUDE_CODE_EFFORT_LEVEL: mappedEffort } : undefined,
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(ctx.prompt);
      let stderr = '';
      let gotOutput = false;
      let sawPartialText = false;
      let emitted = false;
      let pendingSep = false;
      let buffer = '';
      const out = (d: string): void => {
        if (!d) return;
        if (pendingSep && emitted) append('\n\n');
        pendingSep = false;
        emitted = true;
        gotOutput = true;
        append(d);
      };
      const handle = (line: string): void => {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.session_id && typeof ev.session_id === 'string' && ev.session_id !== store.getChatSessionId()) store.setChatSessionId(ev.session_id);
        if (ev.type === 'stream_event') {
          const e = ev.event;
          if (e?.type === 'message_start') pendingSep = true;
          if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
            sawPartialText = true;
            out(e.delta.text ?? '');
          }
        } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          if (!sawPartialText) pendingSep = true;
          for (const block of ev.message.content) {
            if (block.type === 'text' && !sawPartialText) {
              out(block.text ?? '');
            } else if (block.type === 'tool_use') {
              gotOutput = true;
              this.status(messageId, `🔧 ${block.name}`);
            }
          }
        } else if (ev.type === 'result') {
          gotOutput = true;
          if (ev.is_error && ev.result) {
            pendingSep = true;
            out(`⚠️ ${ev.result}`);
          } else if (!emitted && typeof ev.result === 'string') out(ev.result);
        }
      };
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk;
        const parts = buffer.split(/\r?\n/);
        buffer = parts.pop() ?? '';
        for (const p of parts) if (p.trim()) handle(p);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (c: string) => {
        stderr = (stderr + c).slice(-8000);
      });
      const code = await new Promise<number | null>((resolve) => {
        child.once('close', (c) => resolve(c));
        child.once('error', (err) => {
          stderr += err.message;
          resolve(-1);
        });
      });
      if (buffer.trim()) handle(buffer);
      return { code, stderr, gotOutput };
    };

    const canResume = Boolean(store.getChatSessionId());
    let r = await attempt(canResume);
    if (r.code !== 0 && canResume && !r.gotOutput && /no conversation found|session/i.test(r.stderr)) {
      store.setChatSessionId(null);
      r = await attempt(false);
    }
    if (r.code !== 0 && !r.gotOutput) throw new Error(`claude beendet mit Code ${r.code}: ${r.stderr.trim().slice(-600) || 'keine Ausgabe'}`);
  }

  private async runGemini(ctx: PreparedContext, model: string | undefined, append: (d: string) => void): Promise<void> {
    const cwd = this.deps.store.getConfig().projectPath;
    const args: string[] = [];
    if (model && /^gemini/i.test(model)) args.push('-m', model);
    if (this.disposed) return;
    const child = this.spawnCli('gemini', args, cwd);
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(ctx.prompt);
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => append(c));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c: string) => {
      stderr = (stderr + c).slice(-8000);
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('close', (c) => resolve(c));
      child.once('error', (err) => {
        stderr += err.message;
        resolve(-1);
      });
    });
    if (code !== 0) throw new Error(`gemini beendet mit Code ${code}: ${stderr.trim().slice(-600) || 'keine Ausgabe'}`);
  }
}
