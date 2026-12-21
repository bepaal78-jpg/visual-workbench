import { existsSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session, WebContents } from 'electron';
import type { T3EmbedState } from '../preload/api.js';
import type { T3Sync } from './t3Sync.js';
import { T3DirectTunnel } from './t3Direct.js';
import {
  type SshEnvironment,
  READ_WEB_CATALOG_JS,
  buildWebEntries,
  findSshTunnels,
  mergeWebCatalog,
  readDesktopCatalog,
  writeWebCatalogJs,
} from './t3Environments.js';

/*
 * Embeds the REAL, unmodified T3 Code UI as the left half of the Workbench window.
 *
 * The installed T3 Code desktop app runs a local server (HTTP + WebSocket) that also
 * serves its web UI. The Workbench is simply one more paired client of that server:
 *  - pairing uses the official `t3 pair` CLI (short-lived one-time token) and T3's own
 *    `POST /api/auth/browser-session` exchange; the resulting session cookie lives in the
 *    isolated `persist:wb-t3` partition, so pairing happens once, not on every start;
 *  - the renderer shows the UI in a `<webview partition="persist:wb-t3">`;
 *  - navigation inside T3 (thread URLs `/<environmentId>/<threadId>`) is reported to the
 *    main process so the Workbench can follow the open thread/project, and vice versa.
 */

export const T3_EMBED_PARTITION = 'persist:wb-t3';
const PAIR_LABEL = 'Visual Workbench';
const HEALTH_MS = 30_000;
/** Consecutive failed health checks before the embed is shown as offline (never reloads by itself). */
const HEALTH_FAILS_OFFLINE = 3;
const RETRY_MS = 4_000;
/** Avoid spawning PowerShell/WMI continuously: re-check waiting SSH tunnels gently. */
const ENV_RETRY_MS = 10_000;
const ENV_RETRY_MAX = 6;
const ENV_HEALTH_SYNC_MS = 120_000;
/**
 * Nur im eingebetteten T3 (nicht im globalen T3-Theme): die Sidebar ist in T3
 * leicht grau (#111) und hebt sich vom schwarzen Workbench ab – auf Schwarz
 * angleichen, Hover/Auswahl auf die Workbench-Töne.
 */
export const EMBED_BLACK_CSS =
  '.dark{--sidebar:#000!important;--sidebar-accent:#191a1d!important}' +
  '.dark [data-slot=sidebar],.dark [data-slot=sidebar-inner]{background-color:#000!important}' +
  /* Hard CSS backstop: never show T3's collapsed mobile composer row in the Workbench, even for a single frame. */
  '[data-chat-composer-mobile-collapsed="true"]>[data-chat-composer-body="true"]{display:block!important}' +
  '[data-chat-composer-mobile-collapsed="true"]>:has([data-chat-composer-transition-prompt="true"]){display:none!important}';
/**
 * T3 Code collapses its chat composer into a compact single-row mobile bar on blur whenever its
 * viewport matches `max-sm` (`(max-width: 639px)`). Because the Workbench embeds T3 in a narrow left
 * column, patch both `window.matchMedia` and `MediaQueryList.prototype.matches` so that query always
 * evaluates to `false` (even for pre-created/cached MediaQueryList objects), keeping T3's standard
 * desktop composer (attachments, model, mic, send arrow) permanently visible.
 */
export const EMBED_FULL_COMPOSER_JS = `(() => {
  const isCompactComposerQuery = (q) => {
    const s = String(q || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    return /^\\(\\s*max-width\\s*:\\s*639(\\.\\d+)?px\\s*\\)$/.test(s) || /^\\(\\s*width\\s*<\\s*40rem\\s*\\)$/.test(s);
  };
  if (!window.__wbFullComposerPatched) {
    window.__wbFullComposerPatched = true;
    if (typeof window.matchMedia === 'function') {
      const orig = window.matchMedia.bind(window);
      window.matchMedia = function (query) {
        if (!isCompactComposerQuery(query)) return orig(query);
        return {
          matches: false,
          media: String(query),
          onchange: null,
          addListener() {},
          removeListener() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() { return false; },
        };
      };
    }
    const mqlProto = typeof window.MediaQueryList === 'function' ? window.MediaQueryList.prototype : null;
    const desc = mqlProto ? Object.getOwnPropertyDescriptor(mqlProto, 'matches') : null;
    if (mqlProto && desc && desc.get && desc.configurable) {
      Object.defineProperty(mqlProto, 'matches', {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
          if (isCompactComposerQuery(this && this.media)) return false;
          return desc.get.call(this);
        },
      });
    }
  }
  const collapsed = typeof document !== 'undefined' && document.querySelector('[data-chat-composer-mobile-collapsed="true"]');
  const expand = collapsed && collapsed.querySelector('[data-chat-composer-transition-prompt="true"]');
  if (expand && typeof expand.click === 'function') {
    const prev = document.activeElement;
    expand.click();
    setTimeout(() => {
      if (prev && prev !== document.body && typeof prev.focus === 'function' && !collapsed.contains(prev)) {
        try { prev.focus({ preventScroll: true }); } catch {}
      } else {
        const active = document.activeElement;
        if (active && typeof active.blur === 'function' && active.closest && active.closest('[data-chat-composer-surface="true"]')) {
          try { active.blur(); } catch {}
        }
      }
    }, 30);
  }
})();`;

export interface T3EmbedDeps {
  sync: T3Sync;
  fromPartition(partition: string): Session;
  openExternal(url: string): void;
  userDataDir: string;
  onState(state: T3EmbedState): void;
  /** The embedded UI now shows this thread (null = home/draft/settings). `initial` is true for the first restored thread after startup. */
  onThreadShown(threadId: string | null, environmentId: string | null, initial?: boolean): void;
  /** A Workbench shortcut was pressed while the T3 UI had keyboard focus. */
  onShortcut(combo: string): void;
  log(...args: unknown[]): void;
  /**
   * SSH environments (servers with an always-running T3). When present, the chat connects straight to
   * that server over the Workbench's own tunnel – the local T3 Code app is then not needed at all.
   */
  listEnvironments?(): Promise<SshEnvironment[]>;
}

function t3Home(): string {
  return process.env['T3CODE_HOME']?.trim() || path.join(os.homedir(), '.t3');
}

/** Reads the running T3 server from `~/.t3/userdata/server-runtime.json`. */
function readRuntimeOrigin(): string | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(t3Home(), 'userdata', 'server-runtime.json'), 'utf8')) as {
      port?: unknown;
      origin?: unknown;
    };
    if (typeof raw.port === 'number' && raw.port > 0) return `http://127.0.0.1:${raw.port}`;
    if (typeof raw.origin === 'string' && /^https?:\/\//.test(raw.origin)) return new URL(raw.origin).origin;
  } catch {
    /* not running / not installed */
  }
  return null;
}

/** Extracts the environment id from a T3 thread URL (`/<environmentId>/<threadId>`). */
export function environmentIdFromT3Url(url: string, origin: string | null): string | null {
  if (!threadIdFromT3Url(url, origin)) return null;
  try {
    return new URL(url).pathname.split('/').filter(Boolean)[0] ?? null;
  } catch {
    return null;
  }
}

export interface ComposerImage {
  name: string;
  mime: string;
  base64: string;
}

export interface ComposerSendResult {
  ok: boolean;
  submitted: boolean;
  detail: string;
}

/** Extracts the thread id from a T3 web URL (`/<environmentId>/<threadId>`). */
export function threadIdFromT3Url(url: string, origin: string | null): string | null {
  try {
    const u = new URL(url);
    if (origin && u.origin !== origin) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) return null;
    const [first, second] = parts as [string, string];
    if (/^(settings|draft|projects|linked|pair|threads|new)$/i.test(first)) return null;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(second) ? second : null;
  } catch {
    return null;
  }
}

/** String literal safe to splice into injected script: no "<", ">", "&" or line separators survive raw. */
function jsString(value: string): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export class T3Embed {
  private state: T3EmbedState = {
    phase: 'connecting',
    detail: 'Verbinde mit dem Chat …',
    origin: null,
    url: null,
    partition: T3_EMBED_PARTITION,
    threadId: null,
  };
  private guest: WebContents | null = null;
  private configuredSession = false;
  private connecting: Promise<void> | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private readonly lastUrlFile: string;
  private environmentId = '';
  /** The guest failed to load (server down / restarted): reload once T3 is back. */
  private reloadPending = false;
  private healthFailures = 0;
  private authFailures = 0;
  private readonly envFile: string;
  private envSyncRunning = false;
  private lastEnvSyncAt = 0;
  private envRetryTimer: NodeJS.Timeout | null = null;
  private envRetryCount = 0;
  private runtimeWatcher: FSWatcher | null = null;
  private shownEnvironmentId: string | null = null;
  private hasSeenInitialThread = false;
  /** Own tunnel to the server's T3 (null = local T3 Code mode). */
  private direct: T3DirectTunnel | null = null;
  /** Origin currently served through `direct`. */
  private directOrigin: string | null = null;

  constructor(private readonly deps: T3EmbedDeps) {
    this.lastUrlFile = path.join(deps.userDataDir, 't3-embed.json');
    this.envFile = path.join(deps.userDataDir, 't3-embed-environments.json');
  }

  getState(): T3EmbedState {
    return { ...this.state };
  }

  start(): void {
    void this.connect();
    this.healthTimer = setInterval(() => void this.healthCheck(), HEALTH_MS);
    try {
      const userdata = path.join(t3Home(), 'userdata');
      this.runtimeWatcher = watch(userdata, { persistent: false }, (_ev, file) => {
        if (file && String(file) !== 'server-runtime.json') return;
        if (this.isDirect()) return; // local T3 Code coming or going doesn't matter for the direct chat
        // React immediately when T3 Code shuts down or comes back up on a new port.
        if (!readRuntimeOrigin() && this.state.phase === 'ready') {
          this.handleServerExited();
        } else if (readRuntimeOrigin() && this.state.phase !== 'ready') {
          this.scheduleRetry();
        }
      });
      this.runtimeWatcher.on('error', () => {
        this.runtimeWatcher?.close();
        this.runtimeWatcher = null;
      });
    } catch {
      this.runtimeWatcher = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.envRetryTimer) clearTimeout(this.envRetryTimer);
    this.runtimeWatcher?.close();
    this.direct?.dispose();
    this.direct = null;
    this.healthTimer = null;
    this.retryTimer = null;
    this.envRetryTimer = null;
    this.runtimeWatcher = null;
  }

  async retry(): Promise<T3EmbedState> {
    await this.connect(true);
    if (this.state.phase === 'ready' && this.guest && !this.guest.isDestroyed()) {
      const current = this.guest.getURL();
      if (this.reloadPending || !current || !current.startsWith(this.state.origin ?? '\0')) {
        this.reloadPending = false;
        void this.guest.loadURL(this.state.url ?? `${this.state.origin}/`);
      }
    }
    return this.getState();
  }

  /** True for the webContents of the embedded T3 `<webview>` (never a preview surface). */
  isEmbedGuest(wc: WebContents): boolean {
    try {
      const ses = this.deps.fromPartition(T3_EMBED_PARTITION);
      if (wc.session === ses) return true;
      const a = wc.session.storagePath;
      return Boolean(a) && a === ses.storagePath;
    } catch {
      return false;
    }
  }

  /** Call from `did-attach-webview` for the guest in the T3 partition. */
  registerGuest(wc: WebContents): void {
    this.guest = wc;
    const origin = (): string | null => this.state.origin;
    const isT3 = (url: string): boolean => {
      const o = origin();
      try {
        return Boolean(o) && new URL(url).origin === o;
      } catch {
        return false;
      }
    };

    wc.on('will-navigate', (event, url) => {
      if (isT3(url) || url.startsWith('about:')) return;
      event.preventDefault();
      if (/^https?:/i.test(url)) this.deps.openExternal(url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (isT3(url)) void wc.loadURL(url);
      else if (/^(https?|mailto):/i.test(url)) this.deps.openExternal(url);
      return { action: 'deny' };
    });
    const onNav = (url: string): void => {
      if (!isT3(url)) return;
      const threadId = threadIdFromT3Url(url, origin());
      const pathname = (() => {
        try {
          return new URL(url).pathname;
        } catch {
          return '/';
        }
      })();
      if (pathname !== '/pair' && !/^\/(settings|usage)(\/|$)/.test(pathname)) this.rememberUrl(url);
      const environmentId = environmentIdFromT3Url(url, origin());
      if (threadId !== this.state.threadId || environmentId !== this.shownEnvironmentId) {
        const initial = !this.hasSeenInitialThread && Boolean(threadId);
        if (threadId) this.hasSeenInitialThread = true;
        this.shownEnvironmentId = environmentId;
        this.update({ threadId });
        this.deps.onThreadShown(threadId, environmentId, initial);
      }
    };
    wc.on('did-navigate', (_e, url) => onNav(url));
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) onNav(url);
    });
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      this.deps.log(`t3 embed load failed (${code} ${desc}) for ${url}`);
      this.reloadPending = true;
      this.update({ phase: 'offline', detail: this.offlineDetail() });
      this.scheduleRetry();
    });
    wc.on('render-process-gone', (_e, details) => {
      this.deps.log(`t3 embed renderer gone: ${details.reason} (${details.exitCode})`);
      if (details.reason === 'clean-exit') return;
      this.reloadPending = true;
      this.scheduleRetry();
    });
    // Workbench-wide shortcuts keep working while T3 has keyboard focus.
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
      const key = input.key.toLowerCase();
      if (!input.shift && key === 'j') {
        event.preventDefault();
        this.deps.onShortcut('ctrl+j');
      }
    });
    // The desktop app feeds language/fonts/glass settings from `client-settings.json`; a plain web
    // client reads them from localStorage. Mirror that file into the key (when it differs) so the embedded UI looks identical.
    let seeded = false;
    let sidebarHandled = false;
    wc.on('dom-ready', () => {
      if (!isT3(wc.getURL())) return;
      void wc.insertCSS(EMBED_BLACK_CSS).catch(() => undefined);
      void wc.executeJavaScript(EMBED_FULL_COMPOSER_JS).catch(() => undefined);
      if (!seeded) {
        seeded = true;
        void this.seedClientSettings(wc).then((reloaded) => {
          if (!reloaded) void this.syncEnvironments(wc);
        });
      } else {
        void this.syncEnvironments(wc);
      }
      if (!sidebarHandled) {
        void this.openSidebar(wc).then((done) => {
          if (done) sidebarHandled = true;
        });
      }
    });
    wc.on('did-finish-load', () => {
      if (!isT3(wc.getURL())) return;
      void wc.insertCSS(EMBED_BLACK_CSS).catch(() => undefined);
      void wc.executeJavaScript(EMBED_FULL_COMPOSER_JS).catch(() => undefined);
    });
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (!isMainFrame || !isT3(url)) return;
      void wc.executeJavaScript(EMBED_FULL_COMPOSER_JS).catch(() => undefined);
    });
    // Late-loaded thread chunks may mount after dom-ready; verify once more shortly after navigation.
    wc.on('did-frame-finish-load', (_e, isMainFrame) => {
      if (!isMainFrame || !isT3(wc.getURL())) return;
      void wc.insertCSS(EMBED_BLACK_CSS).catch(() => undefined);
      void wc.executeJavaScript(EMBED_FULL_COMPOSER_JS).catch(() => undefined);
    });
    wc.once('destroyed', () => {
      if (this.guest === wc) this.guest = null;
    });
  }

  /** The island view (same session as the chat): stays on T3, opens other links outside, keeps Ctrl+J. */
  registerIslandGuest(wc: WebContents): void {
    const isT3 = (url: string): boolean => {
      try {
        return Boolean(this.state.origin) && new URL(url).origin === this.state.origin;
      } catch {
        return false;
      }
    };
    wc.on('will-navigate', (event, url) => {
      if (isT3(url) || url.startsWith('about:')) return;
      event.preventDefault();
      if (/^https?:/i.test(url)) this.deps.openExternal(url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (!isT3(url) && /^(https?|mailto):/i.test(url)) this.deps.openExternal(url);
      return { action: 'deny' };
    });
  }

  /** Shows a T3 thread in the embedded UI (no-op when it is already shown). */
  showThread(threadId: string, environmentId?: string): void {
    if (!this.guest || this.guest.isDestroyed() || this.state.phase !== 'ready' || !this.state.origin) return;
    const env = environmentId || this.envId();
    if (!env) return;
    if (this.state.threadId === threadId && (this.shownEnvironmentId ?? env) === env) return;
    void this.guest.loadURL(`${this.state.origin}/${env}/${threadId}`);
  }

  /** The id of the local T3 environment (this PC). */
  localEnvironmentId(): string {
    return this.envId();
  }

  /** Thread + environment currently shown in the embedded chat (null when none). */
  shownThread(): { threadId: string; environmentId: string } | null {
    if (!this.state.threadId) return null;
    return { threadId: this.state.threadId, environmentId: this.shownEnvironmentId || this.envId() };
  }

  /**
   * Puts text (and images as attachments) into the composer of the chat that is open in the embedded
   * T3 UI – exactly as if the user had pasted them – and optionally presses „Nachricht senden".
   * Works for local and remote (SSH) environments, because it uses T3's own UI.
   */
  async sendToComposer(input: { text: string; images?: ComposerImage[]; submit?: boolean }): Promise<ComposerSendResult> {
    const wc = this.guest;
    if (!wc || wc.isDestroyed() || this.state.phase !== 'ready') {
      return { ok: false, submitted: false, detail: 'Der Chat ist nicht verbunden.' };
    }
    if (!this.state.threadId) {
      return { ok: false, submitted: false, detail: 'Im Chat-Bereich ist gerade kein Chat geöffnet.' };
    }
    const payload = JSON.stringify({ text: input.text, images: input.images ?? [], submit: input.submit === true })
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    try {
      const res = (await Promise.race([
        wc.executeJavaScript(composerInjectJs(payload), true),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Der Chat hat beim Einfügen nicht rechtzeitig geantwortet.')), 15_000)),
      ])) as ComposerSendResult;
      return res && typeof res.ok === 'boolean' ? res : { ok: false, submitted: false, detail: 'Unerwartete Antwort.' };
    } catch (err) {
      this.deps.log('t3 embed sendToComposer failed:', (err as Error).message);
      return { ok: false, submitted: false, detail: (err as Error).message };
    }
  }

  /**
   * Is the AI of the chat open in the embedded T3 UI working right now? Reads T3's own composer
   * (the send button turns into „Unterbrechen"/„Interrupt" while a run is active) – a tiny DOM
   * query, no tokens, works for local and remote (SSH) chats. null = can't tell (UI not ready).
   */
  async isChatBusy(threadId?: string): Promise<boolean | null> {
    const wc = this.guest;
    if (!wc || wc.isDestroyed() || this.state.phase !== 'ready' || !this.state.threadId) return null;
    if (threadId && this.state.threadId !== threadId) return null;
    try {
      const res = await Promise.race([
        wc.executeJavaScript(CHAT_BUSY_JS, false),
        new Promise<null>((r) => setTimeout(() => r(null), 2000)),
      ]);
      return typeof res === 'boolean' ? res : null;
    } catch {
      return null;
    }
  }

  /** Shows T3's start page (new chat) – used for projects without threads. */
  showHome(): void {
    if (!this.guest || this.guest.isDestroyed() || this.state.phase !== 'ready' || !this.state.origin) return;
    if (this.state.threadId === null) return;
    void this.guest.loadURL(`${this.state.origin}/`);
  }

  // ------------------------------------------------------------ internals

  /**
   * T3 collapses its chat sidebar in a narrow panel. The embedded app should show the same chat list as
   * T3 Code itself, so open it once per session (the user can still close it afterwards).
   */
  private async openSidebar(wc: WebContents): Promise<boolean> {
    try {
      const res = await wc.executeJavaScript(`new Promise((resolve) => {
        const started = Date.now();
        const isOpen = () => [...document.querySelectorAll('button, div, span')].some((e) => /^(Suchen|Search)$/.test((e.textContent || '').trim()) && e.offsetParent !== null);
        const tick = () => {
          if (isOpen()) return resolve('open');
          const btn = document.querySelector('button[aria-label*="eitenleiste"], button[aria-label*="idebar"]');
          if (btn) { btn.click(); return setTimeout(() => resolve(isOpen() ? 'opened' : 'unknown'), 600); }
          if (Date.now() - started > 10000) return resolve('none');
          setTimeout(tick, 250);
        };
        tick();
      })`);
      return res === 'open' || res === 'opened';
    } catch {
      return false;
    }
  }

  /**
   * Mirrors T3 desktop's remote environments (e.g. SSH servers) into the embedded web UI so both
   * show the same chats. Reloads the UI when the catalog changed.
   */
  private async syncEnvironments(wc: WebContents): Promise<void> {
    if (this.isDirect()) return; // the server's own UI already shows its chats
    if (this.envSyncRunning || wc.isDestroyed() || !this.state.origin || !wc.getURL().startsWith(this.state.origin)) return;
    this.envSyncRunning = true;
    this.lastEnvSyncAt = Date.now();
    try {
      const catalog = await readDesktopCatalog();
      if (!catalog) return;
      const tunnels = catalog.profiles.some((p) => p['_tag'] === 'SshConnectionProfile') ? await findSshTunnels() : [];
      const entries = buildWebEntries(catalog, tunnels);
      let previous: string[] = [];
      try {
        const saved = JSON.parse(readFileSync(this.envFile, 'utf8')) as { managed?: unknown };
        if (Array.isArray(saved.managed)) previous = saved.managed.filter((v): v is string => typeof v === 'string');
      } catch {
        /* first run */
      }
      if (wc.isDestroyed()) return;
      const stored = (await wc.executeJavaScript(READ_WEB_CATALOG_JS)) as { ok: boolean; raw?: string | null; error?: string };
      if (!stored?.ok) return; // T3 has not created its database yet – next health check
      const next = mergeWebCatalog(stored.raw ?? null, entries, previous);
      const managed = [...new Set([...entries.managedIds])];
      if (JSON.stringify(managed) !== JSON.stringify(previous)) {
        try {
          writeFileSync(this.envFile, JSON.stringify({ managed }));
        } catch {
          /* ignore */
        }
      }
      if (entries.waiting.length > 0) {
        this.scheduleEnvRetry(wc);
      } else {
        this.envRetryCount = 0;
        if (this.envRetryTimer) {
          clearTimeout(this.envRetryTimer);
          this.envRetryTimer = null;
        }
      }
      if (!next || wc.isDestroyed()) return;
      // Applying the catalog needs a page reload: never while the AI is working – next health check.
      if (this.deps.sync.getState().busy) return;
      const written = (await wc.executeJavaScript(writeWebCatalogJs(next))) === true;
      if (written && !wc.isDestroyed()) {
        this.deps.log(`t3 embed environments synced (${entries.targets.length} remote${entries.waiting.length ? `, waiting for: ${entries.waiting.join(', ')}` : ''})`);
        wc.reload();
      }
    } catch (err) {
      this.deps.log('t3 embed environment sync failed:', (err as Error).message);
    } finally {
      this.envSyncRunning = false;
    }
  }

  private scheduleEnvRetry(wc: WebContents): void {
    if (this.disposed || this.envRetryTimer || this.envRetryCount >= ENV_RETRY_MAX) return;
    this.envRetryCount += 1;
    this.envRetryTimer = setTimeout(() => {
      this.envRetryTimer = null;
      if (!this.disposed && !wc.isDestroyed()) void this.syncEnvironments(wc);
    }, ENV_RETRY_MS);
  }

  private async seedClientSettings(wc: WebContents): Promise<boolean> {
    try {
      const file = path.join(t3Home(), 'userdata', 'client-settings.json');
      if (!existsSync(file)) return false;
      const settings = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!settings || typeof settings !== 'object') return false;
      const key = 't3code:client-settings:v1';
      const seeded = await wc.executeJavaScript(
        `(() => { try { const next = ${jsString(JSON.stringify(settings))}; if (localStorage.getItem(${jsString(key)}) === next) return false; localStorage.setItem(${jsString(key)}, next); return true; } catch { return false; } })()`,
      );
      if (seeded === true && !wc.isDestroyed()) {
        wc.reload();
        return true;
      }
    } catch (err) {
      this.deps.log('t3 embed settings seed failed:', (err as Error).message);
    }
    return false;
  }

  private envId(): string {
    if (this.environmentId) return this.environmentId;
    try {
      this.environmentId = readFileSync(path.join(t3Home(), 'userdata', 'environment-id'), 'utf8').trim();
    } catch {
      this.environmentId = '';
    }
    return this.environmentId;
  }

  private isDirect(): boolean {
    return Boolean(this.directOrigin) && this.state.origin === this.directOrigin;
  }

  private offlineDetail(): string {
    return this.direct ? `Keine Verbindung zu ${this.direct.env.label} – verbinde neu …` : 'T3 Code antwortet nicht. Läuft die T3-Code-App?';
  }

  /** Local T3 Code went away (only relevant without a server tunnel): wait for it, never relaunch it. */
  private handleServerExited(): void {
    this.reloadPending = true;
    this.healthFailures = 0;
    this.authFailures = 0;
    this.update({ phase: 'offline', detail: 'T3 Code läuft nicht. Starte die T3-Code-App.' });
    this.scheduleRetry();
  }

  /** The server tunnel dropped (network hiccup, sleep): reopen it silently, same local port. */
  private handleTunnelDown(): void {
    if (this.disposed) return;
    this.directOrigin = null;
    setTimeout(() => void this.retry(), 500);
  }

  /** Picks the server to talk to: the one of the last shown chat, else the first SSH environment. */
  private async pickEnvironment(): Promise<SshEnvironment | null> {
    if (!this.deps.listEnvironments) return null;
    const envs = await this.deps.listEnvironments().catch(() => [] as SshEnvironment[]);
    if (!envs.length) return null;
    let wanted = this.shownEnvironmentId;
    if (!wanted) {
      try {
        const saved = JSON.parse(readFileSync(this.lastUrlFile, 'utf8')) as { url?: unknown };
        if (typeof saved.url === 'string') wanted = new URL(saved.url).pathname.split('/').filter(Boolean)[0] ?? null;
      } catch {
        /* none */
      }
    }
    return envs.find((e) => e.environmentId === wanted) ?? envs[0]!;
  }

  /**
   * Where the chat UI comes from: the server's T3 over our own tunnel (preferred – independent of
   * T3 Code on this PC), else the local T3 Code app when that happens to run.
   */
  private async resolveOrigin(): Promise<{ origin: string | null; direct: boolean; error?: string }> {
    if (!this.direct) {
      const env = await this.pickEnvironment();
      if (env) this.direct = new T3DirectTunnel(env, this.deps.log, () => this.handleTunnelDown());
    }
    if (this.direct) {
      try {
        const origin = await this.direct.ensure();
        this.directOrigin = origin;
        return { origin, direct: true };
      } catch (err) {
        this.directOrigin = null;
        const msg = (err as Error).message;
        this.deps.log('t3 direct tunnel failed:', msg);
        return { origin: null, direct: true, error: msg };
      }
    }
    return { origin: readRuntimeOrigin(), direct: false };
  }

  private update(patch: Partial<T3EmbedState>): void {
    const next = { ...this.state, ...patch };
    const changed = (Object.keys(next) as (keyof T3EmbedState)[]).some((k) => next[k] !== this.state[k]);
    this.state = next;
    if (changed) this.deps.onState(this.getState());
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retry();
    }, RETRY_MS);
  }

  private session(): Session {
    const ses = this.deps.fromPartition(T3_EMBED_PARTITION);
    if (!this.configuredSession) {
      this.configuredSession = true;
      const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'media', 'fullscreen']);
      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        const url = details.requestingUrl || wc.getURL();
        callback(allowed.has(permission) && Boolean(this.state.origin) && url.startsWith(this.state.origin!));
      });
      ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
        allowed.has(permission) && Boolean(this.state.origin) && requestingOrigin.startsWith(this.state.origin!),
      );
    }
    return ses;
  }

  private async authStatus(origin: string): Promise<boolean> {
    const res = await this.session().fetch(`${origin}/api/auth/session`, {
      credentials: 'include',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { authenticated?: unknown };
    return body.authenticated === true;
  }

  private connect(force = false): Promise<void> {
    if (this.connecting) return this.connecting;
    if (!force && this.state.phase === 'ready') return Promise.resolve();
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    if (this.disposed) return;
    const resolved = await this.resolveOrigin();
    if (this.disposed) return;
    const origin = resolved.origin;
    if (!origin) {
      if (!resolved.direct && !this.deps.sync.isAvailable()) {
        this.update({ phase: 'unavailable', detail: 'T3 Code ist auf diesem Rechner nicht installiert.', url: null });
        return;
      }
      this.update({
        phase: 'offline',
        detail: resolved.direct ? `Keine Verbindung zum Server (${resolved.error ?? 'SSH'}) – versuche erneut …` : 'T3 Code läuft nicht. Starte die T3-Code-App.',
      });
      this.scheduleRetry();
      return;
    }
    const where = resolved.direct ? this.direct!.env.label : 'T3 Code';
    if (this.state.phase !== 'ready') this.update({ phase: 'connecting', detail: `Verbinde mit ${where} …`, origin });
    else this.update({ origin });

    try {
      let authenticated = await this.authStatus(origin);
      if (!authenticated) {
        this.update({ phase: 'pairing', detail: `Koppele die Workbench mit ${where} (t3 pair) …` });
        authenticated = await this.pair(origin, resolved.direct);
      }
      if (!authenticated) throw new Error(`Kopplung mit ${where} fehlgeschlagen.`);
      const url = this.initialUrl(origin);
      this.update({ phase: 'ready', detail: `Mit ${where} verbunden.`, url });
    } catch (err) {
      const msg = (err as Error).message || String(err);
      // T3 returns HTTP 503 while booting; treat 502/503/504 as transient offline so retry continues!
      const offline = /fetch failed|ECONNREFUSED|ERR_CONNECTION|timeout|aborted|HTTP 50[234]/i.test(msg);
      this.deps.log('t3 embed connect failed:', msg);
      this.update(
        offline
          ? { phase: 'offline', detail: this.offlineDetail() }
          : { phase: 'error', detail: msg },
      );
      if (offline) this.scheduleRetry();
    }
  }

  /** One-time token from `t3 pair` → T3's browser-session cookie in our partition. */
  private async pair(origin: string, direct = false): Promise<boolean> {
    const token = direct && this.direct ? await this.direct.mintPairingToken(PAIR_LABEL) : await this.deps.sync.mintPairingToken(PAIR_LABEL);
    const res = await this.session().fetch(`${origin}/api/auth/browser-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential: token }),
      credentials: 'include',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`T3 Code lehnte die Kopplung ab (HTTP ${res.status}) ${text.slice(0, 160)}`.trim());
    }
    await this.session().cookies.flushStore().catch(() => undefined);
    this.deps.log('t3 embed paired with', origin);
    return this.authStatus(origin);
  }

  private initialUrl(origin: string): string {
    if (this.guest && !this.guest.isDestroyed()) {
      const current = this.guest.getURL();
      if (current.startsWith(origin) && !current.includes('/pair')) return current;
    }
    try {
      if (existsSync(this.lastUrlFile)) {
        const saved = JSON.parse(readFileSync(this.lastUrlFile, 'utf8')) as { url?: unknown };
        if (typeof saved.url === 'string') {
          const u = new URL(saved.url);
          return `${origin}${u.pathname}${u.search}${u.hash}`;
        }
      }
    } catch {
      /* ignore */
    }
    return `${origin}/`;
  }

  private rememberUrl(url: string): void {
    try {
      writeFileSync(this.lastUrlFile, JSON.stringify({ url }));
    } catch {
      /* ignore */
    }
  }

  private async healthCheck(): Promise<void> {
    if (this.disposed || this.connecting) return;
    if (this.direct) {
      // Direct mode: the tunnel restarts itself on exit; here only check the session is still valid.
      const origin = this.direct.currentOrigin();
      if (!origin || origin !== this.state.origin) {
        await this.retry();
        return;
      }
      try {
        const ok = await this.authStatus(origin);
        this.healthFailures = 0;
        if (ok) {
          this.authFailures = 0;
          if (this.state.phase !== 'ready') await this.retry();
          return;
        }
        if (++this.authFailures < HEALTH_FAILS_OFFLINE) return;
        this.authFailures = 0;
        this.reloadPending = true;
        await this.retry();
      } catch {
        if (++this.healthFailures >= HEALTH_FAILS_OFFLINE) {
          this.healthFailures = 0;
          this.direct.dispose();
          this.direct = null; // fresh tunnel (and server re-pick) on the next connect
          this.directOrigin = null;
          await this.retry();
        }
      }
      return;
    }
    const origin = readRuntimeOrigin();
    if (!origin) {
      if (this.state.phase === 'ready') {
        this.handleServerExited();
      } else {
        this.scheduleRetry();
      }
      return;
    }
    try {
      const ok = await this.authStatus(origin);
      if (ok && origin === this.state.origin) {
        this.healthFailures = 0;
        this.authFailures = 0;
        if (this.state.phase !== 'ready') await this.retry();
        else if (this.guest && !this.guest.isDestroyed() && Date.now() - this.lastEnvSyncAt >= ENV_HEALTH_SYNC_MS) {
          void this.syncEnvironments(this.guest);
        }
        return;
      }
      if (origin === this.state.origin && ++this.authFailures < HEALTH_FAILS_OFFLINE) return;
      // Session expired, revoked in T3's connection list, or the server moved ports.
      this.authFailures = 0;
      this.healthFailures = 0;
      this.reloadPending = true;
      await this.retry();
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      const causeCode = (err as { cause?: { code?: string } })?.cause?.code ?? '';
      const refused = /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(`${msg} ${causeCode}`);
      if (refused && this.state.phase === 'ready') {
        // Server socket closed (user closed T3 Code window) – relaunch hidden immediately instead of waiting 45 s.
        this.handleServerExited();
        return;
      }
      this.healthFailures += 1;
      if (this.state.phase === 'ready' && this.healthFailures >= HEALTH_FAILS_OFFLINE) {
        this.handleServerExited();
        return;
      }
      if (this.state.phase !== 'ready') this.scheduleRetry();
    }
  }
}

/**
 * Runs inside the T3 web UI. Expands a resting composer, pastes images through T3's own paste handler
 * (so they become regular attachments), appends the text via the TipTap editor and optionally submits.
 */
/** True while the open chat's composer shows T3's stop control („Unterbrechen" / „Interrupt" / „Wird gestoppt…"). */
const CHAT_BUSY_JS = `(() => {
  const re = /^(unterbrechen|interrupt|stop generation|stoppen|wird gestoppt|stopping)/i;
  const scopes = [...document.querySelectorAll('[data-chat-composer-surface="true"], [data-chat-composer-footer="true"]')];
  const buttons = (scopes.length ? scopes : [document]).flatMap((sc) => [...sc.querySelectorAll('button[aria-label]')]);
  for (const b of buttons) {
    const l = (b.getAttribute('aria-label') || '').trim();
    if (!re.test(l)) continue;
    const r = b.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
  }
  return false;
})()`;

function composerInjectJs(payloadJson: string): string {
  return `(async () => {
  try {
  const p = ${payloadJson};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const editorEl = () => document.querySelector('.composer-tiptap');
  const visible = (el) => !!el && el.getBoundingClientRect().height > 8;
  const expand = document.querySelector('[data-chat-composer-transition-prompt="true"]');
  if (expand && !visible(editorEl())) { expand.click(); }
  for (let i = 0; i < 30 && !visible(editorEl()); i++) await sleep(50);
  const el = editorEl();
  if (!el) return { ok: false, submitted: false, detail: 'Eingabefeld des Chats nicht gefunden.' };
  el.focus();
  let attached = 0;
  if (p.images.length) {
    const dt = new DataTransfer();
    for (const img of p.images) {
      const bin = atob(img.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], img.name, { type: img.mime }));
    }
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    for (let i = 0; i < 40; i++) {
      const labels = new Set([...document.querySelectorAll('[aria-label^="Vorschau von "], [aria-label^="Preview "]')].map((b) => b.getAttribute('aria-label')));
      attached = p.images.filter((img) => labels.has('Vorschau von ' + img.name) || labels.has('Preview ' + img.name)).length;
      if (attached >= p.images.length) break;
      await sleep(25);
    }
  }
  const ed = editorEl() && editorEl().editor;
  if (p.text) {
    if (ed && ed.commands) {
      const empty = ed.isEmpty;
      // Blank lines separate paragraphs; single line breaks stay hard breaks inside a paragraph.
      const hasBreak = Boolean(ed.schema && ed.schema.nodes && ed.schema.nodes.hardBreak);
      const blocks = hasBreak ? p.text.split(/\\n{2,}/) : p.text.split('\\n');
      const paras = blocks.map((block) => ({
        type: 'paragraph',
        content: block.split('\\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
      }));
      if (empty) ed.commands.setContent({ type: 'doc', content: paras }, true);
      else ed.chain().focus('end').insertContent(paras).run();
      ed.commands.focus('end');
    } else {
      const dt = new DataTransfer();
      dt.setData('text/plain', p.text);
      const fallbackEl = editorEl();
      if (fallbackEl) fallbackEl.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }
  }
  await sleep(60);
  let submitted = false;
  if (p.submit) {
    const sendSelectors = [
      'button[aria-label="Nachricht senden"]',
      'button[aria-label="Nachricht einreihen"]',
      'button[aria-label="Nachricht zum Umlenken senden"]',
      'button[aria-label="Komprimieren und senden"]',
      'button[aria-label="Send message"]',
      'button[aria-label="Submit message"]',
      'button[aria-label="Queue message"]',
      'button[aria-label="Steer message"]',
      'button[aria-label="Compact and send"]',
      '[data-chat-composer-footer="true"] button[type="submit"]',
      '[data-chat-composer-surface="true"] button[type="submit"]',
    ].join(', ');
    let btn = null;
    for (let i = 0; i < 40; i++) {
      btn = document.querySelector(sendSelectors);
      if (btn && !btn.disabled) break;
      await sleep(25);
    }
    if (btn && !btn.disabled) { btn.click(); submitted = true; }
  }
  const detail = (p.images.length ? attached + '/' + p.images.length + ' Bilder angehängt. ' : '') +
    (submitted ? 'Nachricht gesendet.' : p.submit ? 'Text eingefügt – Senden war nicht möglich (läuft der Chat noch?).' : 'Text eingefügt – zum Senden Enter drücken.');
  return { ok: true, submitted, detail };
  } catch (err) {
    return { ok: false, submitted: false, detail: 'Chat-Einfügen fehlgeschlagen: ' + (err && err.message ? err.message : String(err)) };
  }
})()`;
}
