import { applyWhiteboardOps, emptyWhiteboard, mergeWhiteboards, normalizeWhiteboard } from '@visual-workbench/core';
/**
 * In-memory browser-preview fallback for `window.workbench`.
 *
 * Used only when the renderer is opened outside Electron. It simulates a dev
 * server, annotations, chat round-trips and log streaming so every panel can
 * be designed and clicked through without the main process.
 */
import type {
  BuildToolsStatus,
  AdbDeviceInfo,
  CaptureResult,
  ChatMessage,
  DevServerLogEntry,
  InspectResult,
  InteractPayload,
  SurfaceType,
  UIAnnotation,
  WorkbenchConfig,
  WorkbenchStateSnapshot,
} from '@visual-workbench/core';
import type {
  AdbCommandAction,
  NewAnnotationInput,
  SendChatPayload,
  T3ConnectionStatus,
  WorkbenchApi,
} from '../types/workbenchApi';

const DEMO_PAGE = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Demo Shop</title><style>
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#111827;--card:#fff;--line:#e5e7eb;--acc:#4f46e5}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e5e7eb;--card:#171a21;--line:#2a2f3a}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
nav{display:flex;align-items:center;justify-content:space-between;padding:14px 24px;border-bottom:1px solid var(--line);background:var(--card)}
nav b{font-size:17px}nav a{margin-left:18px;color:inherit;text-decoration:none;opacity:.75}
.hero{padding:56px 24px 32px;max-width:1080px;margin:auto}.hero h1{font-size:clamp(28px,5vw,48px);margin:0 0 12px;line-height:1.1}
.hero p{max-width:560px;opacity:.75}.btn{display:inline-block;margin-top:16px;padding:10px 18px;border-radius:10px;background:var(--acc);color:#fff;border:0;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px;max-width:1080px;margin:0 auto;padding:0 24px 48px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px}.card .img{height:110px;border-radius:10px;background:linear-gradient(135deg,#6366f1,#22d3ee);margin-bottom:12px}
.price{font-weight:700;margin-top:6px}@media (max-width:600px){nav a{display:none}.hero{padding-top:32px}}
</style></head><body><nav><b>Demo Shop</b><div><a href="#">Produkte</a><a href="#">Angebote</a><a href="#">Konto</a></div></nav>
<section class="hero"><h1>Visuelles Feedback, direkt am UI.</h1><p>Browser-Vorschau der Visual Workbench. In Electron wird hier dein echter Dev-Server angezeigt.</p><button class="btn">Jetzt entdecken</button></section>
<section class="grid"><div class="card"><div class="img"></div><b>Produkt Alpha</b><div class="price">49,00 €</div></div><div class="card"><div class="img" style="background:linear-gradient(135deg,#f59e0b,#ef4444)"></div><b>Produkt Beta</b><div class="price">79,00 €</div></div><div class="card"><div class="img" style="background:linear-gradient(135deg,#10b981,#3b82f6)"></div><b>Produkt Gamma</b><div class="price">129,00 €</div></div></section>
</body></html>`;

export const MOCK_DEMO_URL = `data:text/html;charset=utf-8,${encodeURIComponent(DEMO_PAGE)}`;

const nowIso = () => new Date().toISOString();
let seq = 0;
const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

function createDefaultConfig(): WorkbenchConfig {
  return {
    projectPath: 'C:/Projekte/demo-shop',
    framework: 'web-vite',
    devCommand: 'npm run dev',
    layoutMode: 'auto',
    standardViewportTab: 'desktop',
    activeDesktopPresetId: 'fit',
    activeMobileProfileId: 'pixel-9',
    mobileOrientation: 'portrait',
    mobileBridgeMode: 'simulator',
    routeSync: true,
    showSafeAreas: true,
    showVirtualKeyboard: false,
    darkModePreview: false,
    t3Code: {
      projectTitle: 'demo-shop',
      projectId: null,
      threadPrefix: '[WB]',
      serverUrl: 'http://127.0.0.1:3773',
      autoVerifyAfterEdit: true,
      mcpPort: 45910,
    },
  };
}

function nextAnnotationId(existing: UIAnnotation[], input: NewAnnotationInput): string {
  const prefix = input.author === 'ai' ? 'AI-' : input.surface === 'desktop' ? 'D' : 'M';
  let max = 0;
  for (const a of existing) {
    if (!a.id.startsWith(prefix)) continue;
    const n = Number.parseInt(a.id.slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${max + 1}`;
}

function placeholderCapture(surface: SurfaceType, label: string): CaptureResult {
  const width = surface === 'desktop' ? 1280 : 412;
  const height = surface === 'desktop' ? 800 : 915;
  let pngBase64 = '';
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const g = ctx.createLinearGradient(0, 0, width, height);
      g.addColorStop(0, '#1e293b');
      g.addColorStop(1, '#312e81');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      for (let y = 0; y < height; y += 48) ctx.fillRect(24, y + 12, width - 48, 24);
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '600 28px system-ui';
      ctx.fillText(`${surface === 'desktop' ? 'Desktop' : 'Mobile'} · Mock-Capture`, 32, 60);
    }
    pngBase64 = canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  } catch {
    pngBase64 = '';
  }
  return { surface, pngBase64, width, height, deviceLabel: label, urlOrActivity: '/', capturedAt: nowIso() };
}

export function createMockWorkbenchApi(): WorkbenchApi {
  let mockSeq = 0;
  let whiteboard = applyWhiteboardOps(emptyWhiteboard(), {
    title: 'Checkout-Ablauf',
    mermaid: 'flowchart TD\n  A([Warenkorb]) --> B{Eingeloggt?}\n  B -->|ja| C[Adresse]\n  B -->|nein| D[Login]\n  D --> C\n  C --> E[(Bestellung speichern)]\n  E --> F([Danke-Seite])',
  }, { now: Date.now(), by: 'ai', newId: () => `m${++mockSeq}` }).board;
  whiteboard = applyWhiteboardOps(whiteboard, {
    title: 'App-Übersicht',
    sections: [
      { title: 'Ziel & Status', color: 'green', items: ['# Demo-Shop\nOnline-Shop für Sneaker', '- [x] Katalog\n- [x] Warenkorb\n- [ ] Bezahlung'] },
      { title: 'Architektur', color: 'blue', mermaid: 'graph LR\n  web[Web-App] --> api[API]\n  api --> db[(Postgres)]\n  api --> pay[Stripe]' },
      { title: 'Offene Punkte', color: 'yellow', items: [{ text: '**Checkout** testen', ref: 'todo1' }, 'Bilder komprimieren', 'SEO-Texte', 'Mobile Menü'] },
    ],
    edges: [{ from: 'todo1', to: 'pay', label: 'hängt ab', style: 'dashed' }],
  }, { now: Date.now(), by: 'ai', newId: () => `m${++mockSeq}` }).board;
  let state: WorkbenchStateSnapshot = {
    config: createDefaultConfig(),
    devServer: {
      status: 'idle',
      framework: 'web-vite',
      projectPath: 'C:/Projekte/demo-shop',
      command: 'npm run dev',
      desktopUrl: null,
      mobileUrl: null,
      detectedUrls: [],
      lastReloadAt: null,
      lastReloadDurationMs: null,
      errorMessage: null,
    },
    annotations: [],
    adbDevices: [],
    activeAdbSerial: null,
    desktopCurrentUrl: '',
    mobileCurrentUrl: '',
    mcpConnected: false,
    knownProjects: [
      {
        id: 't3:demo-shop',
        title: '[WB] demo-shop',
        path: 'C:/Projekte/demo-shop',
        source: 't3-code',
        framework: 'web-vite',
      },
    ],
    detectedTargets: [
      {
        id: 'root',
        name: 'Demo Shop (Web)',
        relativePath: '.',
        cwd: 'C:/Projekte/demo-shop',
        framework: 'web-vite',
        devCommand: 'npm run dev',
        defaultUrl: MOCK_DEMO_URL,
        kind: 'web',
      },
    ],
    activeTargetId: 'root',
  };
  const logs: DevServerLogEntry[] = [];
  const chat: ChatMessage[] = [
    {
      id: uid('msg'),
      role: 'system',
      content:
        'Browser-Vorschau: Kein Electron-Backend verbunden. Chat, Dev-Server und Captures werden simuliert.',
      createdAt: nowIso(),
    },
  ];

  const stateListeners = new Set<(s: WorkbenchStateSnapshot) => void>();
  const logListeners = new Set<(e: DevServerLogEntry) => void>();
  const chatListeners = new Set<(m: ChatMessage) => void>();

  const snapshot = (): WorkbenchStateSnapshot => structuredClone(state);
  const emitState = () => {
    const s = snapshot();
    stateListeners.forEach((cb) => cb(s));
    return s;
  };
  const setState = (patch: Partial<WorkbenchStateSnapshot>) => {
    state = { ...state, ...patch };
    return emitState();
  };
  const log = (text: string, stream: DevServerLogEntry['stream'] = 'stdout', isError = false) => {
    const entry: DevServerLogEntry = { id: uid('log'), timestamp: nowIso(), stream, text, isError };
    logs.push(entry);
    if (logs.length > 2000) logs.splice(0, logs.length - 2000);
    logListeners.forEach((cb) => cb(entry));
  };
  const pushChat = (msg: ChatMessage) => {
    chat.push(msg);
    chatListeners.forEach((cb) => cb(msg));
  };
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const startDev = async () => {
    setState({ devServer: { ...state.devServer, status: 'starting', errorMessage: null } });
    log(`> ${state.devServer.command}`, 'system');
    await delay(450);
    log('  VITE v6.3.2  ready in 312 ms');
    log('  ➜  Local:   http://localhost:5174/');
    log('  ➜  Network: use --host to expose');
    return setState({
      devServer: {
        ...state.devServer,
        status: 'running',
        desktopUrl: MOCK_DEMO_URL,
        mobileUrl: MOCK_DEMO_URL,
        lastReloadAt: nowIso(),
        lastReloadDurationMs: 312,
      },
      desktopCurrentUrl: MOCK_DEMO_URL,
      mobileCurrentUrl: MOCK_DEMO_URL,
    });
  };

  // `?tools=1`: a PC without any build tools (installs in a few seconds).
  const mockTools: BuildToolsStatus = {
    supported: new URLSearchParams(window.location.search).has('tools'),
    running: false,
    tools: [
      { id: 'jdk', label: 'Java (OpenJDK 21)', mb: 193, ok: false },
      { id: 'sdk', label: 'Android SDK', mb: 340, ok: false },
      { id: 'rust', label: 'Rust', mb: 390, ok: false },
      { id: 'node', label: 'Node.js', mb: 36, ok: true },
    ],
    missing: ['jdk', 'sdk', 'rust'],
    missingMb: 923,
  };
  const toolListeners = new Set<(s: BuildToolsStatus) => void>();
  const setTools = (patch: Partial<BuildToolsStatus>): void => {
    Object.assign(mockTools, patch);
    toolListeners.forEach((cb) => cb({ ...mockTools }));
  };
  let toolTimer: number | undefined;

  const api: WorkbenchApi = {
    async buildTools(action) {
      if (action === 'cancel') {
        window.clearInterval(toolTimer);
        setTools({ running: false, detail: undefined, progress: undefined });
      } else if (action === 'install' && !mockTools.running) {
        let p = 0;
        setTools({ running: true, detail: 'Java (OpenJDK 21) (1/3): wird geladen (0 %)', progress: 0 });
        toolTimer = window.setInterval(() => {
          p += 0.1;
          if (p < 1) return setTools({ detail: `Java (OpenJDK 21) (1/3): wird geladen (${Math.round(p * 100)} %)`, progress: p });
          window.clearInterval(toolTimer);
          setTools({ running: false, detail: undefined, progress: undefined, missing: [], missingMb: 0, tools: mockTools.tools.map((t) => ({ ...t, ok: true })) });
        }, 200);
      }
      return { ...mockTools };
    },
    async phoneInstall() {
      return { running: false, step: 'idle', detail: '' };
    },
    onBuildTools(cb) {
      toolListeners.add(cb);
      return () => toolListeners.delete(cb);
    },
    async getState() {
      return snapshot();
    },
    onStateChanged(cb) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    async updateConfig(patch: Partial<WorkbenchConfig>) {
      return setState({ config: { ...state.config, ...patch } });
    },
    async pickProjectFolder() {
      const value = window.prompt('Projektordner (Browser-Vorschau):', state.config.projectPath);
      return value && value.trim() ? value.trim() : null;
    },
    async openProject(projectPath: string) {
      const name = projectPath.split(/[\\/]/).filter(Boolean).pop() ?? projectPath;
      log(`Projekt geöffnet: ${projectPath}`, 'system');
      return setState({
        config: { ...state.config, projectPath, t3Code: { ...state.config.t3Code, projectTitle: name } },
        devServer: {
          ...state.devServer,
          projectPath,
          status: 'idle',
          desktopUrl: null,
          mobileUrl: null,
          detectedUrls: [],
        },
        desktopCurrentUrl: '',
        mobileCurrentUrl: '',
      });
    },
    async createProject(input) {
      const p = `C:/Projekte/${input.name.trim() || 'neues-projekt'}`;
      setState({
        knownProjects: [
          { id: `t3:${input.name}`, title: `[WB] ${input.name}`, path: p, source: 't3-code', framework: 'web-generic' },
          ...state.knownProjects,
        ],
      });
      return api.openProject(p);
    },
    async refreshProjectCatalog() {
      return state.knownProjects;
    },
    async selectTarget(targetId) {
      return setState({ activeTargetId: targetId });
    },
    startDev,
    async stopDev() {
      log('Dev-Server gestoppt.', 'system');
      return setState({ devServer: { ...state.devServer, status: 'stopped' } });
    },
    async restartDev() {
      setState({ devServer: { ...state.devServer, status: 'reloading' } });
      log('Dev-Server wird neu gestartet…', 'system');
      await delay(300);
      return startDev();
    },
    async getLogs() {
      return logs.slice();
    },
    onLogEvent(cb) {
      logListeners.add(cb);
      return () => logListeners.delete(cb);
    },
    async capturePreview(surface: SurfaceType) {
      return placeholderCapture(surface, surface === 'desktop' ? 'Desktop' : state.config.activeMobileProfileId);
    },
    async inspectPreview(surface: SurfaceType): Promise<InspectResult> {
      return { surface, urlOrActivity: '/', elements: [], consoleErrors: [] };
    },
    async interactPreview(payload: InteractPayload) {
      return { ok: true, detail: `mock:${payload.action}` };
    },
    async navigatePreview(surface: SurfaceType, url: string) {
      setState(surface === 'desktop' ? { desktopCurrentUrl: url } : { mobileCurrentUrl: url });
    },
    async addAnnotation(input: NewAnnotationInput) {
      const ts = nowIso();
      const annotation: UIAnnotation = { ...input, id: nextAnnotationId(state.annotations, input), createdAt: ts, updatedAt: ts };
      setState({ annotations: [...state.annotations, annotation] });
      return structuredClone(annotation);
    },
    async updateAnnotation(id: string, patch: Partial<UIAnnotation>) {
      let updated: UIAnnotation | null = null;
      const annotations = state.annotations.map((a) => {
        if (a.id !== id) return a;
        updated = { ...a, ...patch, id: a.id, updatedAt: nowIso() };
        return updated;
      });
      setState({ annotations });
      return updated;
    },
    async deleteAnnotation(id: string) {
      setState({ annotations: state.annotations.filter((a) => a.id !== id) });
    },
    async clearResolvedAnnotations() {
      setState({ annotations: state.annotations.filter((a) => a.status !== 'resolved') });
    },
    async refreshAdb(): Promise<AdbDeviceInfo[]> {
      await delay(250);
      setState({ adbDevices: [] });
      return [];
    },
    async selectAdbDevice(serial: string | null) {
      return setState({ activeAdbSerial: serial });
    },
    async sendAdbCommand(_action: AdbCommandAction) {
      return { ok: false };
    },
    async getChatHistory() {
      return chat.slice();
    },
    async newChatThread() {
      chat.length = 0;
      return [];
    },
    async sendChatMessage(payload: SendChatPayload) {
      const idsList = payload.annotationIds ?? payload.attachAnnotationIds ?? [];
      const msg: ChatMessage = {
        id: uid('msg'),
        role: 'user',
        content: payload.content,
        model: payload.model,
        attachedAnnotationIds: idsList,
        createdAt: nowIso(),
      };
      pushChat(msg);
      if (idsList.length) {
        setState({
          annotations: state.annotations.map((a) =>
            idsList.includes(a.id) && a.status === 'open' ? { ...a, status: 'queued', updatedAt: nowIso() } : a,
          ),
        });
      }
      setTimeout(() => {
        const ids = idsList.map((id) => `[${id}]`).join(', ');
        pushChat({
          id: uid('msg'),
          role: 'assistant',
          model: payload.model,
          content: ids
            ? `(Mock) Ich habe ${ids} mit Snapshot erhalten. In Electron würde der Agent jetzt die Dateien anpassen und per Auto-Verify Desktop & Handy prüfen.`
            : '(Mock) Nachricht erhalten. Verbinde die Workbench in Electron mit dem Chat, um echte Antworten zu bekommen.',
          verifySummary: ids
            ? { desktopChecked: true, mobileChecked: true, passed: true, notes: 'Simulierter Verify-Lauf' }
            : undefined,
          createdAt: nowIso(),
        });
      }, 900);
      return msg;
    },
    onChatEvent(cb) {
      chatListeners.add(cb);
      return () => chatListeners.delete(cb);
    },
    async getWhiteboard(slot = 'collab') {
      // Dev hook for visual tests: window.__WB_MOCK_BOARD__ replaces the demo board.
      const injected = (globalThis as { __WB_MOCK_BOARD__?: unknown }).__WB_MOCK_BOARD__;
      if (injected) whiteboard = normalizeWhiteboard(injected);
      return { key: slot === 'ai' ? 'mock__ai' : 'mock', slot, project: state.devServer.projectPath, name: 'demo-shop', board: whiteboard };
    },
    async saveWhiteboard(_key, incoming) {
      const { merged } = mergeWhiteboards(whiteboard, normalizeWhiteboard(incoming));
      whiteboard = merged;
      return merged;
    },
    onWhiteboard(cb) {
      // Dev hook for visual tests: dispatch `wb-mock-whiteboard` with the event as detail.
      const on = (e: Event): void => cb((e as CustomEvent).detail);
      window.addEventListener('wb-mock-whiteboard', on);
      return () => window.removeEventListener('wb-mock-whiteboard', on);
    },
    async checkT3Connection(): Promise<T3ConnectionStatus> {
      return { connected: false, projectTitle: state.config.t3Code.projectTitle, mcpPort: state.config.t3Code.mcpPort };
    },
  };

  return api;
}
