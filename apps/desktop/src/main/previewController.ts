import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrowserWindow, nativeImage, session as electronSession, shell, webContents as allWebContents, type Session, type WebContents } from 'electron';
import type { CaptureResult, DomInspectContext, InspectResult, InteractPayload, NormalizedRect, SurfaceType, UIAnnotation } from '@visual-workbench/core';
import { BUILTIN_DESKTOP_PRESETS, BUILTIN_MOBILE_PRESETS } from '@visual-workbench/core';
import { computeSafeArea } from '@visual-workbench/mobile-bridge';
import type { ActionResult } from '../preload/api.js';
import { FIND_TARGET_FN, findPhoneTarget, type TargetLookup } from './pageTarget.js';
import { parseUiAutomatorXml, pngSize, type AdbClientContract } from './adbCli.js';
import type { StateStore } from './stateStore.js';
import { AI_DRAW_FN, AI_HIDE_SCRIPT, AI_POINTER_FN, AI_SHOW_SCRIPT, AI_WATCH_FN, type AiDrawPayload, type AiPointerPayload } from './aiOverlay.js';
import { BLANK_CHECK_DELAY_MS, failLoadRetryDelayMs, isLocalPreviewUrl, shouldRecoverBlankPage } from './previewRecovery.js';
import { ReloadGuard } from './crashGuard.js';

const MOBILE_UA = /\b(Mobile|iPhone|iPad|Android)\b/;
const MAX_CONSOLE_ERRORS = 60;

interface TrackedWebview {
  wc: WebContents;
  /** Role derived from the <webview> attributes (partition / useragent). */
  hintedRole: SurfaceType | null;
  consoleErrors: string[];
  failedLoad: boolean;
  /** URL of the last failed main-frame load (the webview then shows chrome-error://). */
  failedUrl?: string;
  retries?: number;
  blankRetries?: number;
  blankTimer?: NodeJS.Timeout;
  lastNavUrl?: string;
  touchReloaded: boolean;
}

interface PendingAttach {
  partition: string;
  src: string;
  userAgent: string;
  role: SurfaceType | null;
}

export interface NativeWindowHint {
  processName?: string;
  windowTitle?: string;
  /** Exact window (the app docked into the desktop panel) – preferred over name/title. */
  hwnd?: number;
  label?: string;
}

export interface PreviewControllerDeps {
  getMainWindow(): BrowserWindow | null;
  store: StateStore;
  adb: AdbClientContract;
  /** Native window to capture for native-windows / flutter-windows projects. */
  getNativeWindowHint(): NativeWindowHint | null;
  /** Webviews that are not preview surfaces (e.g. the embedded T3 Code UI). */
  isExcludedWebview?(wc: WebContents): boolean;
  /** Workbench windows (main + detached panel windows) whose webviews are preview surfaces. */
  isWorkbenchHost?(wc: WebContents): boolean;
  /** A console error of a preview page (live view). */
  onConsoleError?(message: string): void;
  /** Seamless reload: still frame of the old page (dataUrl) until the new page painted (null). */
  onFreeze?(surface: SurfaceType, dataUrl: string | null): void;
  /** A live preview page finished loading and painted (e.g. after a hot full reload). */
  onPageShown?(surface: SurfaceType): void;
  /** The renderer process of a preview page is gone; `gaveUp` = reloading did not help, recreate the webview. */
  onGuestGone?(surface: SurfaceType | null, reason: string, exitCode: number, gaveUp: boolean): void;
}

function roleFromHints(partition: string, userAgent: string): SurfaceType | null {
  if (/mobile|phone|handy/i.test(partition)) return 'mobile';
  if (/desktop/i.test(partition)) return 'desktop';
  if (userAgent && MOBILE_UA.test(userAgent)) return 'mobile';
  return null;
}

function isNormalized(n: number | undefined): boolean {
  return typeof n === 'number' && n >= 0 && n <= 1 && !Number.isInteger(n);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} (${ms} ms)`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Finds the preview <webview>s hosted by the main window and drives them:
 * screenshots (capturePage), DOM inspection (executeJavaScript), input events,
 * navigation + route sync, plus ADB and native-window fallbacks.
 *
 * Renderer convention (most reliable role detection): give the webviews
 * `partition="persist:wb-desktop"` / `partition="persist:wb-mobile"`.
 * Without it, a mobile user agent or the configured URLs are used.
 */
export class PreviewController {
  private tracked = new Map<number, TrackedWebview>();
  private pending: PendingAttach[] = [];

  constructor(private readonly deps: PreviewControllerDeps) {}

  // ----------------------------------------------------- webview tracking

  /** Call from `will-attach-webview` (after hardening webPreferences). */
  noteWillAttach(params: Record<string, string>): void {
    const partition = params['partition'] ?? '';
    const userAgent = params['useragent'] ?? '';
    this.pending.push({ partition, src: params['src'] ?? '', userAgent, role: roleFromHints(partition, userAgent) });
    if (this.pending.length > 10) this.pending.shift();
  }

  /** Call from `did-attach-webview`. */
  registerWebview(wc: WebContents): void {
    if (this.tracked.has(wc.id)) return;
    if (this.deps.isExcludedWebview?.(wc)) return;
    let match = -1;
    for (let i = 0; i < this.pending.length; i++) {
      const p = this.pending[i]!;
      try {
        if (electronSession.fromPartition(p.partition) === wc.session) {
          match = i;
          break;
        }
      } catch {
        /* invalid partition string */
      }
    }
    const hint = match >= 0 ? this.pending.splice(match, 1)[0]! : this.pending.shift();
    const entry: TrackedWebview = { wc, hintedRole: hint?.role ?? null, consoleErrors: [], failedLoad: false, touchReloaded: false };
    this.tracked.set(wc.id, entry);

    const pushError = (msg: string): void => {
      entry.consoleErrors.push(`${new Date().toISOString()} ${msg}`);
      if (entry.consoleErrors.length > MAX_CONSOLE_ERRORS) entry.consoleErrors.shift();
    };
    // Electron 35 passes an event object with details; older versions positional args.
    wc.on('console-message', (...args: unknown[]) => {
      const first = args[0] as { level?: unknown; message?: unknown; sourceId?: unknown; lineNumber?: unknown } | undefined;
      const level = typeof first?.level !== 'undefined' ? first.level : args[1];
      const message = typeof first?.message === 'string' ? first.message : (args[2] as string | undefined);
      const source = (typeof first?.sourceId === 'string' ? first.sourceId : (args[4] as string | undefined)) ?? '';
      const line = (typeof first?.lineNumber === 'number' ? first.lineNumber : (args[3] as number | undefined)) ?? 0;
      if (level === 'error' || level === 3) {
        const text = `${message ?? ''}${source ? ` (${source}:${line})` : ''}`;
        pushError(text);
        this.deps.onConsoleError?.(text);
      }
    });
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (code !== -3 && isMainFrame) {
        entry.failedLoad = true;
        if (url && !url.startsWith('chrome-error:')) entry.failedUrl = url;
        pushError(`Load failed ${code} ${desc}: ${url}`);
        // The dev server is up but the page was requested a moment too early (restart, version
        // switch back to live): try again a few times instead of leaving an error page.
        const retries = entry.retries ?? 0;
        // While the server is starting/running keep trying (backoff up to 5 s, ~3 min) – a page that
        // answers later shows up by itself instead of staying white.
        const st = this.deps.store.getSnapshot().devServer.status;
        if ((st === 'running' || st === 'starting' || st === 'reloading') && retries < 60 && entry.failedUrl) {
          entry.retries = retries + 1;
          setTimeout(() => {
            if (!wc.isDestroyed() && entry.failedLoad && entry.failedUrl) void wc.loadURL(entry.failedUrl).catch(() => undefined);
          }, failLoadRetryDelayMs(retries));
        }
      }
    });
    const guestReloadGuard = new ReloadGuard({ windowMs: 60_000, maxReloads: 3, baseDelayMs: 600, maxDelayMs: 8_000 });
    wc.on('render-process-gone', (_e, details) => {
      pushError(`Renderer gone: ${details.reason}`);
      if (details.reason === 'clean-exit') return;
      const decision = guestReloadGuard.record(`guest:${wc.id}`);
      // Without a renderer the webview only shows a grey area: reload a few times, then let the
      // panel create a completely new webview (fresh guest + process) and tell the user why.
      this.deps.onGuestGone?.(this.roleOf(wc), details.reason, details.exitCode, !decision.allow);
      if (!decision.allow) return;
      setTimeout(() => {
        if (!wc.isDestroyed()) wc.reload();
      }, decision.delayMs);
    });
    wc.on('preload-error', (_e, p, err) => pushError(`Preload error ${p}: ${err.message}`));
    // A hung page renderer also leaves a frozen/grey preview: after 15 s let the panel recreate it.
    let hungTimer: ReturnType<typeof setTimeout> | undefined;
    wc.on('unresponsive', () => {
      if (hungTimer) return;
      hungTimer = setTimeout(() => {
        hungTimer = undefined;
        if (!wc.isDestroyed()) this.deps.onGuestGone?.(this.roleOf(wc), 'unresponsive', 0, true);
      }, 15_000);
    });
    wc.on('responsive', () => {
      if (hungTimer) clearTimeout(hungTimer);
      hungTimer = undefined;
    });
    wc.once('destroyed', () => {
      if (hungTimer) clearTimeout(hungTimer);
    });

    const clearBlankTimer = (): void => {
      if (entry.blankTimer) {
        clearTimeout(entry.blankTimer);
        entry.blankTimer = undefined;
      }
    };
    wc.on('did-start-loading', () => clearBlankTimer());
    // ---- Seamless reload: a full reload of the same local page (Vite full-reload after an HTML
    // edit, manual reload) would show the dark stage for a moment. A still frame of the old page
    // covers the webview until the new page has painted, so the change simply appears.
    let navSeq = 0;
    let frozenSeq = 0;
    let lastFrame: string | null = null;
    let lastFrameAt = 0;
    let freezeGuard: NodeJS.Timeout | null = null;
    const unfreeze = (): void => {
      if (freezeGuard) clearTimeout(freezeGuard);
      freezeGuard = null;
      if (!frozenSeq) return;
      frozenSeq = 0;
      const role = this.roleOf(wc);
      if (role) this.deps.onFreeze?.(role, null);
    };
    const sameOrigin = (a: string, b: string): boolean => {
      try {
        return new URL(a).origin === new URL(b).origin;
      } catch {
        return false;
      }
    };
    wc.on('did-start-navigation', (_e, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      clearBlankTimer();
      void this.syncEmulationFor(wc);
      const seq = ++navSeq;
      const cur = wc.getURL();
      const role = this.roleOf(wc);
      if (!role || !this.deps.onFreeze || !isLocalPreviewUrl(cur) || !sameOrigin(cur, url) || cur.startsWith('chrome-error:')) return;
      const encodeStill = (img: Electron.NativeImage | null, role: SurfaceType): string | null => {
        if (!img || img.isEmpty()) return null;
        const maxW = role === 'mobile' ? 960 : 1280;
        const sized = img.getSize().width > maxW ? img.resize({ width: maxW, quality: 'good' }) : img;
        return `data:image/jpeg;base64,${sized.toJPEG(65).toString('base64')}`;
      };
      // Reuse a very recent frame instead of forcing an expensive GPU capturePage readback.
      const reuseFresh = lastFrame && Date.now() - lastFrameAt < 4000;
      const framePromise = reuseFresh
        ? Promise.resolve(lastFrame)
        : withTimeout(this.captureHostWebviewRect(wc, role), 300, 'freeze frame')
            .then((img) => encodeStill(img, role))
            .catch(() => null);
      void framePromise.then((frame) => {
        const still = frame ?? lastFrame;
        // Page already loaded again (fast reload) or a newer navigation started: nothing to cover.
        if (!still || seq !== navSeq || wc.isDestroyed() || !wc.isLoading()) return;
        if (frame && !reuseFresh) {
          lastFrame = frame;
          lastFrameAt = Date.now();
        }
        frozenSeq = seq;
        this.deps.onFreeze?.(role, still);
        if (freezeGuard) clearTimeout(freezeGuard);
        freezeGuard = setTimeout(unfreeze, 6000);
      });
    });
    wc.on('did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
      if (isMainFrame) unfreeze();
    });
    wc.on('destroyed', () => {
      if (freezeGuard) clearTimeout(freezeGuard);
      lastFrame = null;
    });

    const onNav = (url: string): void => {
      const role = this.roleOf(wc);
      if (!role) return;
      if (entry.lastNavUrl && entry.lastNavUrl !== url) entry.blankRetries = 0;
      entry.lastNavUrl = url;
      this.deps.store.setCurrentUrl(role, url);
      if (role === 'desktop') void this.syncRouteToMobile(url);
    };
    wc.on('did-navigate', (_e, url) => onNav(url));
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) onNav(url);
    });
    // Remembers which elements hot reload changes, so the AI pointer can find an edit (aiOverlay.ts).
    wc.on('dom-ready', () => {
      if (!wc.getURL().startsWith('chrome-error:')) void wc.executeJavaScript(`(${AI_WATCH_FN.toString()})()`, false).catch(() => undefined);
    });
    wc.on('did-finish-load', () => {
      // Wait until the new page actually painted (two frames), then drop the still frame.
      const seq = navSeq;
      void withTimeout(
        wc.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))', false),
        800,
        'first paint',
      )
        .catch(() => undefined)
        .then(() => {
          if (seq !== navSeq || wc.isDestroyed()) return;
          unfreeze();
          const role = this.roleOf(wc);
          if (role && !wc.getURL().startsWith('chrome-error:')) this.deps.onPageShown?.(role);
          // Keep one recent frame as fallback cover for the next reload (low priority, low JPEG quality).
          setTimeout(() => {
            if (seq !== navSeq || wc.isDestroyed() || wc.isLoading() || !isLocalPreviewUrl(wc.getURL())) return;
            if (Date.now() - lastFrameAt < 5000) return;
            const r = this.roleOf(wc);
            if (!r) return;
            void withTimeout(this.captureHostWebviewRect(wc, r), 800, 'cover frame')
              .then((img) => {
                if (img && !img.isEmpty() && seq === navSeq) {
                  const maxW = r === 'mobile' ? 960 : 1280;
                  const sized = img.getSize().width > maxW ? img.resize({ width: maxW, quality: 'good' }) : img;
                  lastFrame = `data:image/jpeg;base64,${sized.toJPEG(65).toString('base64')}`;
                  lastFrameAt = Date.now();
                }
              })
              .catch(() => undefined);
          }, 3000);
        });
      // The error page also "finishes loading" – only a real page clears the failure.
      if (wc.getURL().startsWith('chrome-error:')) return;
      entry.failedLoad = false;
      entry.failedUrl = undefined;
      entry.retries = 0;
      const curUrl = wc.getURL();
      clearBlankTimer();
      // Conservative single-shot blank-page recovery (never abort slow Vite/SPA cold starts or loops).
      if (isLocalPreviewUrl(curUrl)) {
        entry.blankTimer = setTimeout(() => {
          entry.blankTimer = undefined;
          if (wc.isDestroyed() || wc.getURL() !== curUrl || wc.isLoading()) return;
          void wc
            .executeJavaScript(
              `(() => {
                if (!document.body) return { readyState: document.readyState || '', textLength: 0, hasMediaOrControls: false, innerHtmlLength: 0 };
                const txt = (document.body.innerText || '').trim();
                const hasMediaOrControls = Boolean(document.body.querySelector('canvas, img, svg, video, iframe, input, textarea, button'));
                return {
                  readyState: document.readyState || '',
                  textLength: txt.length,
                  hasMediaOrControls,
                  innerHtmlLength: (document.body.innerHTML || '').trim().length,
                };
              })()`,
              false,
            )
            .then((probe: { readyState?: string; textLength?: number; hasMediaOrControls?: boolean; innerHtmlLength?: number } | null) => {
              if (wc.isDestroyed() || wc.getURL() !== curUrl || !probe) return;
              const recover = shouldRecoverBlankPage({
                isLocalUrl: isLocalPreviewUrl(curUrl),
                isLoading: wc.isLoading(),
                devStatus: this.deps.store.getSnapshot().devServer.status,
                readyState: String(probe.readyState ?? ''),
                textLength: Number(probe.textLength ?? 0),
                hasMediaOrControls: Boolean(probe.hasMediaOrControls),
                innerHtmlLength: Number(probe.innerHtmlLength ?? 0),
                blankRetries: entry.blankRetries ?? 0,
              });
              if (recover) {
                entry.blankRetries = (entry.blankRetries ?? 0) + 1;
                wc.reload();
              } else if (Number(probe.textLength ?? 0) > 0 || probe.hasMediaOrControls || Number(probe.innerHtmlLength ?? 0) >= 120) {
                entry.blankRetries = 0;
              }
            })
            .catch(() => undefined);
        }, BLANK_CHECK_DELAY_MS);
        entry.blankTimer.unref?.();
      }
      void this.syncEmulationFor(wc).then(async () => {
        if (wc.isDestroyed() || wc.isLoading() || entry.touchReloaded || this.roleOf(wc) !== 'mobile') return;
        const url = wc.getURL();
        if (!url || url.startsWith('about:')) return;
        const hasTouch = await wc.executeJavaScript("'ontouchstart' in window", false).catch(() => true);
        if (hasTouch === false && !wc.isDestroyed() && !wc.isLoading()) {
          entry.touchReloaded = true;
          wc.reload();
        }
      });
    });
    // Behave like a standalone browser: clean Chrome UA (Google sign-in refuses "Electron"),
    // real popups for OAuth (window.opener + postMessage stay intact), external apps for mailto: & co.
    applyBrowserIdentity(wc);
    installBrowserBehaviour(wc, (url) => void wc.loadURL(url));
    wc.once('destroyed', () => {
      clearBlankTimer();
      this.tracked.delete(wc.id);
    });
    void this.syncEmulationFor(wc);
  }

  /** Applies dark/light media emulation and mobile touch emulation to active preview webviews. */
  async syncEmulation(): Promise<void> {
    for (const t of this.aliveWebviews()) {
      await this.syncEmulationFor(t.wc);
    }
  }

  /** Which preview a page belongs to (null = none). */
  surfaceOf(wc: WebContents): SurfaceType | null {
    return this.tracked.has(wc.id) ? this.roleOf(wc) : null;
  }

  private async syncEmulationFor(wc: WebContents): Promise<void> {
    if (wc.isDestroyed()) return;
    const role = this.roleOf(wc);
    const config = this.deps.store.getConfig();
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
      if (role === 'mobile') {
        await wc.debugger.sendCommand('Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: 5,
        });
        await this.applyDeviceMetrics(wc, config.activeMobileProfileId, config.mobileOrientation);
      }
      await wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
        media: 'screen',
        features: [{ name: 'prefers-color-scheme', value: config.darkModePreview ? 'dark' : 'light' }],
      });
      // Webviews are transparent: a page without its own background would show black text on our black
      // stage. Same canvas as Chrome instead: white, or near-black for pages in a dark color-scheme.
      const dark = await withTimeout(wc.executeJavaScript(DARK_CANVAS_SCRIPT, false), 1000, 'color-scheme').catch(() => false);
      const c = dark === true ? 18 : 255;
      await wc.debugger.sendCommand('Emulation.setDefaultBackgroundColorOverride', { color: { r: c, g: c, b: c, a: 1 } });
    } catch {
      /* debugger attach can fail during navigation or about:blank; non-fatal */
    }
  }

  /**
   * Makes the page see the real phone: env(safe-area-inset-*) of the device (status bar /
   * cut-out / gesture bar – the simulator draws its content edge-to-edge underneath them),
   * devicePixelRatio and screen size. Rendering at the higher pixel ratio only costs this machine.
   */
  private async applyDeviceMetrics(wc: WebContents, profileId: string, orientation: 'portrait' | 'landscape'): Promise<void> {
    const profile = BUILTIN_MOBILE_PRESETS.find((p) => p.id === profileId);
    const insets = profile ? computeSafeArea(profile, orientation) : { top: 0, right: 0, bottom: 0, left: 0 };
    await wc.debugger
      .sendCommand('Emulation.setSafeAreaInsetsOverride', { insets })
      .catch(() => undefined); // older Chromium without the command: insets stay 0
    if (!profile) {
      await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      return;
    }
    const landscape = orientation === 'landscape';
    await wc.debugger
      .sendCommand('Emulation.setDeviceMetricsOverride', {
        width: 0,
        height: 0,
        deviceScaleFactor: profile.dpr,
        mobile: true,
        screenWidth: landscape ? profile.height : profile.width,
        screenHeight: landscape ? profile.width : profile.height,
        screenOrientation: landscape ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
      })
      .catch(() => undefined);
  }

  private aliveWebviews(): TrackedWebview[] {
    const host = this.deps.getMainWindow()?.webContents;
    const isHost = (h: WebContents | undefined): boolean => (this.deps.isWorkbenchHost && h ? this.deps.isWorkbenchHost(h) : !host || h === host);
    // Pick up webviews that attached before tracking started.
    for (const wc of allWebContents.getAllWebContents()) {
      if (wc.getType() === 'webview' && !wc.isDestroyed() && !this.tracked.has(wc.id) && isHost(wc.hostWebContents ?? undefined) && !this.deps.isExcludedWebview?.(wc)) {
        this.registerWebview(wc);
      }
    }
    return [...this.tracked.values()].filter((t) => !t.wc.isDestroyed());
  }

  private roleOf(wc: WebContents): SurfaceType | null {
    const t = this.tracked.get(wc.id);
    if (t?.hintedRole) return t.hintedRole;
    const all = this.aliveWebviews();
    const ua = wc.getUserAgent();
    if (MOBILE_UA.test(ua)) return 'mobile';
    if (all.length === 1) return 'desktop';
    // Two webviews without hints: one with a mobile UA is mobile, the other desktop.
    const others = all.filter((x) => x.wc.id !== wc.id);
    if (others.some((o) => o.hintedRole === 'mobile' || MOBILE_UA.test(o.wc.getUserAgent()))) return 'desktop';
    if (others.some((o) => o.hintedRole === 'desktop')) return 'mobile';
    return null;
  }

  /** Returns the webContents for a surface, or null. */
  findWebContents(surface: SurfaceType): WebContents | null {
    const all = this.aliveWebviews();
    if (all.length === 0) return null;
    const explicit = all.find((t) => this.roleOf(t.wc) === surface);
    if (explicit) return explicit.wc;
    // Fallback: match by configured/current URL.
    const s = this.deps.store.getSnapshot();
    const want = surface === 'desktop' ? s.desktopCurrentUrl || s.config.desktopUrl || s.devServer.desktopUrl : s.mobileCurrentUrl || s.config.mobileUrl || s.devServer.mobileUrl;
    if (want) {
      const byUrl = all.find((t) => sameOrigin(t.wc.getURL(), want));
      if (byUrl && this.roleOf(byUrl.wc) !== (surface === 'desktop' ? 'mobile' : 'desktop')) return byUrl.wc;
    }
    if (surface === 'desktop' && all.length >= 1) return all[0]!.wc;
    if (surface === 'mobile' && all.length >= 2) return all[1]!.wc;
    return null;
  }

  private consoleErrorsFor(wc: WebContents): string[] {
    return [...(this.tracked.get(wc.id)?.consoleErrors ?? [])];
  }

  private useAdb(surface: SurfaceType): string | null {
    const s = this.deps.store.getSnapshot();
    if (surface !== 'mobile' || s.config.mobileBridgeMode !== 'adb') return null;
    return s.activeAdbSerial;
  }

  private deviceLabel(surface: SurfaceType): string {
    const s = this.deps.store.getSnapshot();
    if (surface === 'desktop') {
      return BUILTIN_DESKTOP_PRESETS.find((p) => p.id === s.config.activeDesktopPresetId)?.name ?? `Desktop (${s.config.activeDesktopPresetId})`;
    }
    const adbSerial = this.useAdb('mobile');
    if (adbSerial) return s.adbDevices.find((d) => d.serial === adbSerial)?.model ?? adbSerial;
    const profile = BUILTIN_MOBILE_PRESETS.find((p) => p.id === s.config.activeMobileProfileId);
    return `${profile?.name ?? s.config.activeMobileProfileId} (${s.config.mobileOrientation})`;
  }

  // ------------------------------------------------------------- capture

  /** Screenshot; with maxWidth it is scaled down (fewer image tokens for the AI) and reports `scale`. */
  async capture(surface: SurfaceType, includeAnnotations = false, maxWidth?: number, keepAiOverlay = false): Promise<CaptureResult> {
    const result = await this.captureFull(surface, includeAnnotations, keepAiOverlay);
    if (!maxWidth || result.width <= maxWidth) return result;
    const img = nativeImage.createFromBuffer(Buffer.from(result.pngBase64, 'base64'));
    if (img.isEmpty()) return result;
    const height = Math.max(1, Math.round((result.height * maxWidth) / result.width));
    const small = img.resize({ width: maxWidth, height, quality: 'good' });
    return { ...result, pngBase64: small.toPNG().toString('base64'), width: maxWidth, height, scale: Math.round((maxWidth / result.width) * 1000) / 1000 };
  }

  /** Shows the AI pointer + frame in a live preview page (null when that preview is no webview). */
  async drawAiActivity(surface: SurfaceType, payload: AiDrawPayload): Promise<{ found: boolean; how: string } | null> {
    if (this.useAdb(surface)) return null;
    const wc = this.findWebContents(surface);
    if (!wc || wc.isDestroyed() || !wc.getURL() || wc.getURL().startsWith('about:')) return null;
    return (await wc.executeJavaScript(`(${AI_DRAW_FN.toString()})(${JSON.stringify(payload)})`, false).catch(() => null)) as {
      found: boolean;
      how: string;
    } | null;
  }

  /**
   * The AI's visible pointer ("KI steuert die Vorschau"): glides to the point and resolves when it
   * arrived, so the real input event lands right under it. Never blocks an action for long.
   */
  async showAiPointer(surface: SurfaceType, payload: AiPointerPayload): Promise<string | null> {
    if (this.useAdb(surface)) return null;
    const wc = this.findWebContents(surface);
    if (!wc || wc.isDestroyed() || !wc.getURL() || /^(about:|chrome-error:)/.test(wc.getURL())) return null;
    const res = (await withTimeout(wc.executeJavaScript(`(${AI_POINTER_FN.toString()})(${JSON.stringify(payload)})`, true), 1500, 'ai-pointer').catch(
      () => null,
    )) as { target?: string | null } | null;
    return res?.target ?? null;
  }

  async clearAiActivity(script: string): Promise<void> {
    for (const surface of ['desktop', 'mobile'] as const) {
      const wc = this.findWebContents(surface);
      if (wc && !wc.isDestroyed()) await wc.executeJavaScript(script, false).catch(() => undefined);
    }
  }

  private async captureFull(surface: SurfaceType, includeAnnotations: boolean, keepAiOverlay = false): Promise<CaptureResult> {
    const capturedAt = new Date().toISOString();
    const serial = this.useAdb(surface);
    if (serial) {
      const png = await this.deps.adb.captureScreenPng(serial);
      const { width, height } = pngSize(png);
      return { surface, pngBase64: png.toString('base64'), width, height, deviceLabel: this.deviceLabel(surface), urlOrActivity: 'adb://' + serial, capturedAt };
    }
    // A native app docked into the desktop panel IS the desktop preview.
    if (surface === 'desktop' && process.platform === 'win32') {
      const docked = this.deps.getNativeWindowHint();
      if (docked?.hwnd) {
        const native = await captureNativeWindow(docked);
        if (native) return { surface, ...native, deviceLabel: `${this.deviceLabel(surface)} – native App`, capturedAt };
      }
    }

    const wc = this.findWebContents(surface);
    if (wc && !wc.isDestroyed() && wc.getURL() && !wc.getURL().startsWith('about:')) {
      const annotations = includeAnnotations ? this.deps.store.getAnnotations('all').filter((a) => a.surface === surface && a.status !== 'resolved') : [];
      if (annotations.length) await withTimeout(this.injectAnnotationOverlay(wc, annotations), 1500, 'overlay').catch(() => undefined);
      // The AI pointer/frame is for the user – the AI's own screenshots show the page without it.
      const aiShown = keepAiOverlay ? false : ((await withTimeout(wc.executeJavaScript(AI_HIDE_SCRIPT, false), 1000, 'ai-hide').catch(() => false)) as boolean);
      let image: Electron.NativeImage | null = null;
      try {
        image = await this.captureWebviewImage(wc, surface, includeAnnotations);
      } finally {
        if (!wc.isDestroyed()) {
          if (annotations.length) void withTimeout(wc.executeJavaScript(REMOVE_OVERLAY_SCRIPT, false), 1000, 'overlay-rm').catch(() => undefined);
          if (aiShown) void withTimeout(wc.executeJavaScript(AI_SHOW_SCRIPT, false), 1000, 'ai-show').catch(() => undefined);
        }
      }
      // Scale to CSS pixels so screenshot coordinates == interact() coordinates.
      const viewport = !wc.isDestroyed()
        ? ((await withTimeout(wc.executeJavaScript('[window.innerWidth, window.innerHeight]', false), 1000, 'viewport').catch(() => null)) as
            | [number, number]
            | null)
        : null;
      const size = image.getSize();
      if (viewport && viewport[0] > 0 && size.width > viewport[0] * 1.05) {
        const w = Math.max(1, Math.round(viewport[0]));
        const h = Math.max(1, Math.round((size.height * w) / size.width));
        image = image.resize({ width: w, height: h, quality: 'good' });
      }
      const png = image.toPNG();
      const final = image.getSize();
      return { surface, pngBase64: png.toString('base64'), width: final.width, height: final.height, deviceLabel: this.deviceLabel(surface), urlOrActivity: wc.isDestroyed() ? '' : wc.getURL(), capturedAt };
    }

    // No webview URL → native window capture (Windows) or the workbench window itself.
    const hint = this.deps.getNativeWindowHint();
    if (process.platform === 'win32' && hint && (hint.hwnd || hint.processName || hint.windowTitle)) {
      const native = await captureNativeWindow(hint);
      if (native) return { surface, ...native, deviceLabel: this.deviceLabel(surface), capturedAt };
    }
    const win = this.deps.getMainWindow();
    if (!win) throw new Error(`Keine ${surface === 'desktop' ? 'Desktop' : 'Handy'}-Vorschau aktiv`);
    const image = await win.webContents.capturePage();
    const { width, height } = image.getSize();
    return {
      surface,
      pngBase64: image.toPNG().toString('base64'),
      width,
      height,
      deviceLabel: `${this.deviceLabel(surface)} – Workbench-Fenster (keine Vorschau-URL)`,
      urlOrActivity: 'workbench://window',
      capturedAt,
    };
  }

  /** Captures a surface and returns the normalized rect as a small PNG data URL (annotation thumbnail). */
  async captureCrop(surface: SurfaceType, rect: NormalizedRect): Promise<string | null> {
    const cap = await this.capture(surface, false);
    const img = nativeImage.createFromBuffer(Buffer.from(cap.pngBase64, 'base64'));
    const { width, height } = img.getSize();
    const clamp = (n: number): number => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
    const x = Math.round(clamp(rect.x) * width);
    const y = Math.round(clamp(rect.y) * height);
    const w = Math.min(width - x, Math.round(clamp(rect.width) * width));
    const h = Math.min(height - y, Math.round(clamp(rect.height) * height));
    if (w < 2 || h < 2) return null;
    let crop = img.crop({ x, y, width: w, height: h });
    if (crop.getSize().width > 480) crop = crop.resize({ width: 480, quality: 'good' });
    return crop.toDataURL();
  }

  private async captureHostWebviewRect(wc: WebContents, surface: SurfaceType): Promise<Electron.NativeImage | null> {
    const hostWc = wc.isDestroyed() ? null : wc.hostWebContents;
    const hostWin = (hostWc && !hostWc.isDestroyed() ? BrowserWindow.fromWebContents(hostWc) : null) ?? this.deps.getMainWindow();
    if (!hostWin || hostWin.isDestroyed() || hostWin.isMinimized() || !hostWin.isVisible()) return null;
    const rect = (await withTimeout(
      hostWin.webContents.executeJavaScript(
        `(()=>{const el=document.querySelector('webview[data-surface="${surface}"]');if(!el)return null;const r=el.getBoundingClientRect();const vw=window.innerWidth||0,vh=window.innerHeight||0;const left=Math.max(0,Math.round(r.left)),top=Math.max(0,Math.round(r.top)),right=Math.min(vw,Math.round(r.right)),bottom=Math.min(vh,Math.round(r.bottom));const width=right-left,height=bottom-top;return width>=4&&height>=4?{x:left,y:top,width,height}:null})()`,
        false,
      ),
      1000,
      'webview rect',
    ).catch(() => null)) as Electron.Rectangle | null;
    if (!rect) return null;
    const img = await withTimeout(hostWin.webContents.capturePage(rect), 2000, 'host capturePage').catch(() => null);
    return img && !img.isEmpty() ? img : null;
  }

  private async captureWebviewImage(wc: WebContents, surface: SurfaceType, preferHost = false): Promise<Electron.NativeImage> {
    // When sending annotated screenshots from a visible panel, capturing the composited webview rect
    // from the host window avoids Electron OOPIF guest capture stalls/crashes and finishes in ~20 ms.
    if (preferHost) {
      const hostImg = await this.captureHostWebviewRect(wc, surface);
      if (hostImg) return hostImg;
    }
    if (!wc.isDestroyed()) {
      try {
        const img = await withTimeout(wc.capturePage(), 1500, 'webview capturePage');
        if (!img.isEmpty()) return img;
      } catch {
        /* fall through to host window capture */
      }
    }
    if (!preferHost) {
      const hostImg = await this.captureHostWebviewRect(wc, surface);
      if (hostImg) return hostImg;
    }
    throw new Error(`Screenshot für ${surface} nicht verfügbar`);
  }

  private async injectAnnotationOverlay(wc: WebContents, annotations: UIAnnotation[]): Promise<void> {
    const data = annotations.map((a) => ({ id: a.id, rect: a.rect, ai: a.author === 'ai' }));
    await wc.executeJavaScript(`(${ANNOTATION_OVERLAY_FN.toString()})(${JSON.stringify(data)})`, false).catch(() => undefined);
  }

  // ------------------------------------------------------------- inspect

  async inspect(surface: SurfaceType): Promise<InspectResult> {
    const serial = this.useAdb(surface);
    if (serial) {
      const xml = await this.deps.adb.dumpUiTree(serial);
      return { surface, urlOrActivity: 'adb://' + serial, elements: parseUiAutomatorXml(xml), consoleErrors: [] };
    }
    const wc = this.findWebContents(surface);
    if (!wc) throw new Error(`Keine ${surface === 'desktop' ? 'Desktop' : 'Handy'}-Vorschau (Webview) aktiv`);
    const result = (await wc.executeJavaScript(`(${INSPECT_FN.toString()})(300)`, false)) as { elements: DomInspectContext[]; pageErrors: string[] };
    return {
      surface,
      urlOrActivity: wc.getURL(),
      elements: Array.isArray(result?.elements) ? result.elements : [],
      consoleErrors: [...this.consoleErrorsFor(wc), ...(result?.pageErrors ?? [])],
    };
  }

  // ------------------------------------------------------------ interact

  /** `ai`: the action comes from the AI (MCP) – shown with the AI pointer like Claude's desktop control. */
  async interact(payload: InteractPayload, opts: { ai?: boolean } = {}): Promise<ActionResult> {
    const { surface, action } = payload;
    const store = this.deps.store;

    // Config-only actions (renderer re-lays out the simulator).
    if (action === 'switch_device') {
      if (surface === 'mobile' && payload.deviceProfileId) {
        if (!BUILTIN_MOBILE_PRESETS.some((p) => p.id === payload.deviceProfileId) && !/^custom/i.test(payload.deviceProfileId)) {
          return { ok: false, detail: `Unbekanntes Geräte-Preset: ${payload.deviceProfileId}` };
        }
        store.updateConfig({ activeMobileProfileId: payload.deviceProfileId });
        return { ok: true, detail: `Handy-Preset: ${payload.deviceProfileId}` };
      }
      const presetId = payload.desktopPresetId ?? payload.deviceProfileId;
      if (presetId) {
        if (!BUILTIN_DESKTOP_PRESETS.some((p) => p.id === presetId)) return { ok: false, detail: `Unbekanntes Desktop-Preset: ${presetId}` };
        store.updateConfig({ activeDesktopPresetId: presetId });
        return { ok: true, detail: `Desktop-Preset: ${presetId}` };
      }
      return { ok: false, detail: 'deviceProfileId oder desktopPresetId fehlt' };
    }

    const serial = this.useAdb(surface);
    if (serial) {
      return this.interactAdb(serial, payload).catch((err: unknown) => ({ ok: false, detail: err instanceof Error ? err.message : String(err) }));
    }

    if (action === 'rotate') {
      const next = store.getConfig().mobileOrientation === 'portrait' ? 'landscape' : 'portrait';
      store.updateConfig({ mobileOrientation: next });
      void this.syncEmulation();
      return { ok: true, detail: `Ausrichtung: ${next}` };
    }
    if (action === 'navigate') {
      if (!payload.url) return { ok: false, detail: 'url fehlt' };
      const res = await this.navigate(surface, payload.url);
      if (opts.ai) setTimeout(() => void this.showAiPointer(surface, { action: 'navigate', label: `Öffnet ${payload.url}` }), 900);
      return res;
    }

    const wc = this.findWebContents(surface);
    if (!wc) return { ok: false, detail: `Keine ${surface}-Vorschau aktiv` };
    let point = await this.toCssPoint(wc, payload.x, payload.y);
    let found = '';
    if (payload.target) {
      const hit = await this.findInPage(wc, payload.target);
      if ('error' in hit) return { ok: false, detail: hit.error };
      point = { x: hit.x, y: hit.y };
      found = hit.label;
    }
    if (opts.ai) {
      const end = action === 'swipe' ? await this.toCssPoint(wc, payload.endX, payload.endY) : null;
      const text = payload.text ?? '';
      const label =
        action === 'click'
          ? 'Klickt auf'
          : action === 'type'
            ? `Tippt „${text.length > 40 ? text.slice(0, 39) + '…' : text}“`
            : action === 'scroll'
              ? (payload.deltaY ?? 400) < 0
                ? 'Scrollt nach oben'
                : 'Scrollt nach unten'
              : action === 'swipe'
                ? 'Wischt'
                : action === 'keyevent'
                  ? `Drückt ${payload.keyCode ?? 'Taste'}`
                  : action;
      const kind: AiPointerPayload['action'] =
        action === 'keyevent' ? 'key' : action === 'click' || action === 'type' || action === 'scroll' || action === 'swipe' ? action : 'look';
      await this.showAiPointer(surface, {
        action: kind,
        label,
        ...(point ? { x: point.x, y: point.y } : {}),
        ...(end ? { endX: end.x, endY: end.y } : {}),
      });
    }

    switch (action) {
      case 'click': {
        if (!point) return { ok: false, detail: 'target oder x/y fehlen' };
        wc.focus();
        await this.clickAt(wc, point);
        const target = await wc
          .executeJavaScript(`(()=>{const e=document.elementFromPoint(${point.x},${point.y});return e?e.tagName.toLowerCase()+(e.id?'#'+e.id:''):null})()`, false)
          .catch(() => null);
        return { ok: true, detail: `Klick bei ${point.x},${point.y}${found ? ` auf ${found}` : target ? ` auf ${target}` : ''}` };
      }
      case 'type': {
        if (payload.text == null) return { ok: false, detail: 'text fehlt' };
        if (point) {
          await this.clickAt(wc, point);
        }
        wc.focus();
        await wc.insertText(payload.text);
        return { ok: true, detail: `Text eingegeben (${payload.text.length} Zeichen)` };
      }
      case 'keyevent': {
        if (!payload.keyCode) return { ok: false, detail: 'keyCode fehlt' };
        const key = normalizeKey(payload.keyCode);
        wc.focus();
        wc.sendInputEvent({ type: 'keyDown', keyCode: key });
        if (key.length === 1) wc.sendInputEvent({ type: 'char', keyCode: key });
        wc.sendInputEvent({ type: 'keyUp', keyCode: key });
        return { ok: true, detail: `Taste ${key}` };
      }
      case 'scroll': {
        const dy = payload.deltaY ?? 400;
        const x = point?.x ?? -1;
        const y = point?.y ?? -1;
        const res = await wc.executeJavaScript(`(${SCROLL_FN.toString()})(${x},${y},0,${Number(dy)})`, false);
        return { ok: true, detail: String(res) };
      }
      case 'swipe': {
        const end = await this.toCssPoint(wc, payload.endX, payload.endY);
        if (!point || !end) return { ok: false, detail: 'x/y/endX/endY fehlen' };
        // Swipe in a web preview == scroll by the opposite finger delta.
        const res = await wc.executeJavaScript(`(${SCROLL_FN.toString()})(${point.x},${point.y},${point.x - end.x},${point.y - end.y})`, false);
        return { ok: true, detail: `Swipe → ${String(res)}` };
      }
      default:
        return { ok: false, detail: `Aktion ${action} wird für ${surface} nicht unterstützt` };
    }
  }

  private async interactAdb(serial: string, payload: InteractPayload): Promise<ActionResult> {
    const adb = this.deps.adb;
    const device = this.deps.store.getSnapshot().adbDevices.find((d) => d.serial === serial);
    const toPx = (v: number | undefined, axis: 'x' | 'y'): number | null => {
      if (typeof v !== 'number') return null;
      if (isNormalized(v)) return Math.round(v * ((axis === 'x' ? device?.screenWidth : device?.screenHeight) ?? 1080));
      return Math.round(v);
    };
    let x = toPx(payload.x, 'x');
    let y = toPx(payload.y, 'y');
    if (payload.target) {
      const hit = await this.findOnPhone(serial, payload.target);
      if ('error' in hit) return { ok: false, detail: hit.error };
      ({ x, y } = hit);
    }
    switch (payload.action) {
      case 'click':
        if (x == null || y == null) return { ok: false, detail: 'x/y fehlen' };
        await adb.sendTap(serial, x, y);
        return { ok: true, detail: `Tap ${x},${y}` };
      case 'swipe': {
        const ex = toPx(payload.endX, 'x');
        const ey = toPx(payload.endY, 'y');
        if (x == null || y == null || ex == null || ey == null) return { ok: false, detail: 'x/y/endX/endY fehlen' };
        await adb.sendSwipe(serial, x, y, ex, ey);
        return { ok: true, detail: `Swipe ${x},${y} → ${ex},${ey}` };
      }
      case 'scroll': {
        const h = device?.screenHeight ?? 2000;
        const w = device?.screenWidth ?? 1080;
        const dy = Math.max(-h * 0.6, Math.min(h * 0.6, payload.deltaY ?? h * 0.4));
        const cx = x ?? Math.round(w / 2);
        const cy = y ?? Math.round(h / 2);
        await adb.sendSwipe(serial, cx, cy + dy / 2, cx, cy - dy / 2);
        return { ok: true, detail: `Scroll ${dy}px` };
      }
      case 'type':
        if (x != null && y != null) await adb.sendTap(serial, x, y);
        await adb.sendText(serial, payload.text ?? '');
        return { ok: true, detail: 'Text gesendet' };
      case 'keyevent':
        if (!payload.keyCode) return { ok: false, detail: 'keyCode fehlt' };
        await adb.sendKeyEvent(serial, payload.keyCode);
        return { ok: true, detail: `Keyevent ${payload.keyCode}` };
      case 'rotate': {
        const next = this.deps.store.getConfig().mobileOrientation === 'portrait' ? 'landscape' : 'portrait';
        await adb.setOrientation(serial, next);
        this.deps.store.updateConfig({ mobileOrientation: next });
        return { ok: true, detail: `Ausrichtung: ${next}` };
      }
      case 'navigate': {
        if (!payload.url) return { ok: false, detail: 'url fehlt' };
        return { ok: false, detail: 'Navigation per URL auf echtem Gerät nicht unterstützt (Deep-Links folgen)' };
      }
      default:
        return { ok: false, detail: `Aktion ${payload.action} nicht unterstützt` };
    }
  }

  /** Accepts CSS pixels, or normalized 0..1 fractions of the viewport. */
  /** Real mouse click at page coordinates. A phone page without (or wider than) its viewport is shown zoomed out: input needs view pixels. */
  private async clickAt(wc: WebContents, point: { x: number; y: number }): Promise<void> {
    const vv = (await withTimeout(wc.executeJavaScript('(()=>{const v=window.visualViewport;return v?[v.scale,v.offsetLeft,v.offsetTop]:[1,0,0]})()', false), 1000, 'viewport scale').catch(
      () => [1, 0, 0],
    )) as [number, number, number];
    const scale = Number.isFinite(vv[0]) && vv[0] > 0 ? vv[0] : 1;
    const x = Math.round((point.x - vv[1]) * scale);
    const y = Math.round((point.y - vv[2]) * scale);
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  /** Until the shown pages finished loading and painted the last change (the dev server reports earlier than that). */
  async settled(timeoutMs = 3000): Promise<void> {
    const until = Date.now() + timeoutMs;
    await new Promise((r) => setTimeout(r, 150));
    while (Date.now() < until && this.aliveWebviews().some((t) => t.wc.isLoading())) await new Promise((r) => setTimeout(r, 50));
  }

  private async findInPage(wc: WebContents, target: string): Promise<TargetLookup> {
    return (await withTimeout(wc.executeJavaScript(`(${FIND_TARGET_FN.toString()})(${JSON.stringify(target)})`, false), 3000, 'find target').catch((err: unknown) => ({
      error: `Element nicht auffindbar: ${err instanceof Error ? err.message : String(err)}`,
    }))) as TargetLookup;
  }

  private async findOnPhone(serial: string, target: string): Promise<TargetLookup> {
    const elements = parseUiAutomatorXml(await this.deps.adb.dumpUiTree(serial));
    // The root node spans the screen in its current rotation, unlike the stored device size.
    const width = Math.max(1, ...elements.map((e) => (e.boundingBox ? e.boundingBox.x + e.boundingBox.width : 0)));
    const height = Math.max(1, ...elements.map((e) => (e.boundingBox ? e.boundingBox.y + e.boundingBox.height : 0)));
    return findPhoneTarget(elements, target, { width, height });
  }

  /** Region of an element (CSS selector or visible text), normalized to the view. */
  async locate(surface: SurfaceType, target: string): Promise<NormalizedRect> {
    const serial = this.useAdb(surface);
    const wc = serial ? null : this.findWebContents(surface);
    if (!serial && !wc) throw new Error(`Keine ${surface === 'desktop' ? 'Desktop' : 'Handy'}-Vorschau aktiv`);
    const hit = serial ? await this.findOnPhone(serial, target) : await this.findInPage(wc!, target);
    if ('error' in hit) throw new Error(hit.error);
    return hit.rect;
  }

  private async toCssPoint(wc: WebContents, x?: number, y?: number): Promise<{ x: number; y: number } | null> {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (isNormalized(x) || isNormalized(y)) {
      const vp = (await wc.executeJavaScript('[window.innerWidth, window.innerHeight]', false).catch(() => [0, 0])) as [number, number];
      const frac = (n: number): boolean => n >= 0 && n <= 1;
      return { x: Math.round(frac(x) ? x * vp[0] : x), y: Math.round(frac(y) ? y * vp[1] : y) };
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  // ------------------------------------------------------------ navigate

  async navigate(surface: SurfaceType, rawUrl: string): Promise<ActionResult> {
    const wc = this.findWebContents(surface);
    const s = this.deps.store.getSnapshot();
    const base = wc?.getURL() || (surface === 'desktop' ? s.config.desktopUrl || s.devServer.desktopUrl : s.config.mobileUrl || s.devServer.mobileUrl) || undefined;
    let url: URL;
    try {
      url = new URL(rawUrl, base);
    } catch {
      return { ok: false, detail: `Ungültige URL: ${rawUrl}` };
    }
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return { ok: false, detail: `Protokoll nicht erlaubt: ${url.protocol}` };
    this.deps.store.setCurrentUrl(surface, url.toString());
    if (!wc) return { ok: true, detail: `Keine Webview aktiv – URL für ${surface} gespeichert: ${url}` };
    try {
      await wc.loadURL(url.toString());
    } catch (err) {
      // ERR_ABORTED happens on HMR-triggered redirects; not a real failure.
      if (!/ERR_ABORTED/.test((err as Error).message)) return { ok: false, detail: (err as Error).message };
    }
    return { ok: true, detail: `Navigiert zu ${url}` };
  }

  private async syncRouteToMobile(desktopUrl: string): Promise<void> {
    const s = this.deps.store.getSnapshot();
    if (!s.config.routeSync || this.useAdb('mobile')) return;
    const mobile = this.findWebContents('mobile');
    if (!mobile) return;
    try {
      const d = new URL(desktopUrl);
      const m = new URL(mobile.getURL());
      if (`${d.pathname}${d.search}${d.hash}` === `${m.pathname}${m.search}${m.hash}`) return;
      const target = new URL(`${d.pathname}${d.search}${d.hash}`, m.origin);
      await mobile.loadURL(target.toString()).catch(() => undefined);
    } catch {
      /* about:blank etc. */
    }
  }

  /** Reloads all preview webviews (manual reload for HMR frameworks). */
  reloadAll(): void {
    for (const t of this.aliveWebviews()) {
      if (t.wc.getURL() && !t.wc.getURL().startsWith('about:')) t.wc.reload();
    }
  }

  /** Reloads a single live preview surface (local URL only) to pick up edits immediately. */
  reloadLive(surface: SurfaceType): void {
    if (this.useAdb(surface)) return;
    const wc = this.findWebContents(surface);
    if (!wc || wc.isDestroyed()) return;
    const url = wc.getURL();
    if (!url || !isLocalPreviewUrl(url)) return;
    wc.reload();
  }

  /** Reloads webviews whose previous load failed (e.g. dev server wasn't listening yet). */
  reloadFailed(): void {
    for (const t of this.aliveWebviews()) {
      if (!t.failedLoad) continue;
      if (t.blankTimer) {
        clearTimeout(t.blankTimer);
        t.blankTimer = undefined;
      }
      t.retries = 0;
      if (t.failedUrl) void t.wc.loadURL(t.failedUrl).catch(() => undefined);
      else if (t.wc.getURL() && !t.wc.getURL().startsWith('about:')) t.wc.reload();
    }
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function normalizeKey(code: string): string {
  const map: Record<string, string> = {
    ENTER: 'Enter',
    RETURN: 'Enter',
    TAB: 'Tab',
    ESC: 'Escape',
    ESCAPE: 'Escape',
    BACK: 'Backspace',
    BACKSPACE: 'Backspace',
    DEL: 'Delete',
    DELETE: 'Delete',
    SPACE: 'Space',
    UP: 'Up',
    DOWN: 'Down',
    LEFT: 'Left',
    RIGHT: 'Right',
    DPAD_UP: 'Up',
    DPAD_DOWN: 'Down',
    DPAD_LEFT: 'Left',
    DPAD_RIGHT: 'Right',
    HOME: 'Home',
    END: 'End',
    PAGE_UP: 'PageUp',
    PAGE_DOWN: 'PageDown',
  };
  const up = code.trim().replace(/^KEYCODE_/i, '').toUpperCase();
  return map[up] ?? code.trim();
}

// ---------------------------------------------------------------------------
// Scripts executed inside the preview page (serialized via Function#toString).
// They must be self-contained (no closures over module scope).
// ---------------------------------------------------------------------------

function ANNOTATION_OVERLAY_FN(items: Array<{ id: string; rect: { x: number; y: number; width: number; height: number }; ai: boolean }>): Promise<boolean> {
  const old = document.getElementById('__t3wb_overlay');
  if (old) old.remove();
  const root = document.createElement('div');
  root.id = '__t3wb_overlay';
  root.setAttribute('style', 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;');
  for (const it of items) {
    const color = it.ai ? '#a855f7' : '#f59e0b';
    const box = document.createElement('div');
    box.setAttribute(
      'style',
      `position:absolute;left:${it.rect.x * 100}%;top:${it.rect.y * 100}%;width:${it.rect.width * 100}%;height:${it.rect.height * 100}%;border:2px solid ${color};border-radius:4px;background:${color}1a;`,
    );
    const label = document.createElement('div');
    label.textContent = `[${it.id}]`;
    label.setAttribute(
      'style',
      `position:absolute;left:-2px;top:-20px;background:${color};color:#0b0d10;font:600 11px/16px ui-monospace,Consolas,monospace;padding:1px 5px;border-radius:3px;white-space:nowrap;`,
    );
    box.appendChild(label);
    root.appendChild(box);
  }
  document.documentElement.appendChild(root);
  // Two frames so the overlay is painted before capturePage().
  return new Promise<boolean>((r) => {
    requestAnimationFrame(() => requestAnimationFrame(() => r(true)));
    setTimeout(() => r(true), 150); // background-throttled pages may not fire rAF
  });
}

const REMOVE_OVERLAY_SCRIPT = `(()=>{const o=document.getElementById('__t3wb_overlay');if(o)o.remove();return true})()`;

const DARK_CANVAS_SCRIPT =
  "(()=>{const s=getComputedStyle(document.documentElement).colorScheme;return /dark/.test(s)&&(!/light/.test(s)||matchMedia('(prefers-color-scheme: dark)').matches)})()";

function SCROLL_FN(x: number, y: number, dx: number, dy: number): string {
  let el: Element | null = x >= 0 && y >= 0 ? document.elementFromPoint(x, y) : null;
  while (el && el !== document.body && el !== document.documentElement) {
    const cs = getComputedStyle(el);
    const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight;
    const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth;
    if ((dy && canY) || (dx && canX)) {
      el.scrollBy({ left: dx, top: dy, behavior: 'instant' as ScrollBehavior });
      return `scrolled ${el.tagName.toLowerCase()} by ${dx},${dy}`;
    }
    el = el.parentElement;
  }
  window.scrollBy({ left: dx, top: dy, behavior: 'instant' as ScrollBehavior });
  return `scrolled window to ${Math.round(window.scrollX)},${Math.round(window.scrollY)}`;
}

function INSPECT_FN(limit: number): { elements: unknown[]; pageErrors: string[] } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const out: any[] = [];
  const pageErrors: string[] = [];
  const cssEscape = (s: string): string => ((window as any).CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^\w-]/g, '\\$&'));
  const selectorOf = (el: Element): string => {
    if (el.id) return `#${cssEscape(el.id)}`;
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test');
    if (testId) return `[data-testid="${testId}"]`;
    const parts: string[] = [];
    let cur: Element | null = el;
    for (let depth = 0; cur && cur !== document.documentElement && depth < 4; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        break;
      }
      const cls = Array.from(cur.classList).filter((c) => !/[:[\]/]/.test(c)).slice(0, 2);
      if (cls.length) part += '.' + cls.map(cssEscape).join('.');
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const componentOf = (el: Element): { name?: string; file?: string } => {
    const anyEl = el as any;
    const fiberKey = Object.keys(anyEl).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (fiberKey) {
      let f = anyEl[fiberKey];
      for (let i = 0; f && i < 30; i++) {
        const t = f.type;
        if (typeof t === 'function' || (t && typeof t === 'object' && (t.render || t.type))) {
          const name = t.displayName || t.name || t.render?.name || t.type?.name;
          if (name) {
            const src = f._debugSource || f._debugOwner?._debugSource;
            return { name, file: src ? `${src.fileName}:${src.lineNumber}` : undefined };
          }
        }
        f = f.return;
      }
    }
    const vue = anyEl.__vueParentComponent;
    if (vue) return { name: vue.type?.name || vue.type?.__name, file: vue.type?.__file };
    const svelte = anyEl.__svelte_meta;
    if (svelte?.loc) return { file: `${svelte.loc.file}:${svelte.loc.line}` };
    return {};
  };
  const interesting = 'a,button,input,select,textarea,label,img,svg,video,h1,h2,h3,h4,h5,h6,p,li,nav,header,footer,main,section,form,table,[role],[data-testid],[onclick],[tabindex]';
  const seen = new Set<Element>();
  const consider = (el: Element, flag?: string): void => {
    if (seen.has(el) || out.length >= limit) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.right < 0 || r.top > vh * 3 || r.left > vw * 2) return;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return;
    seen.add(el);
    const comp = componentOf(el);
    const text = ((el as HTMLElement).innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim();
    const styles: Record<string, string> = {
      display: cs.display,
      position: cs.position,
      color: cs.color,
      'background-color': cs.backgroundColor,
      'font-size': cs.fontSize,
      'font-weight': cs.fontWeight,
      padding: cs.padding,
      margin: cs.margin,
      overflow: `${cs.overflowX}/${cs.overflowY}`,
    };
    const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className.trim() : '';
    if (cls) styles['class'] = cls.slice(0, 300);
    if (flag) styles['wb-issue'] = flag;
    out.push({
      selector: selectorOf(el),
      tagName: el.tagName.toLowerCase(),
      textPreview: text ? text.slice(0, 120) : undefined,
      componentName: comp.name,
      sourceFileHint: comp.file,
      computedStyles: styles,
      boundingBox: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    });
  };
  // 1) Layout problems first (most useful for the AI).
  const docW = document.documentElement.scrollWidth;
  if (docW > vw + 1) pageErrors.push(`Horizontaler Overflow: Dokument ${docW}px breit bei Viewport ${vw}px`);
  for (const el of Array.from(document.body ? document.body.querySelectorAll('*') : [])) {
    if (out.length >= Math.floor(limit / 3)) break;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (r.right > vw + 1 && r.left < vw && getComputedStyle(el).position !== 'fixed') consider(el, `ragt ${Math.round(r.right - vw)}px über den Viewport hinaus`);
    else if (el.scrollWidth > el.clientWidth + 1 && /(visible)/.test(getComputedStyle(el).overflowX) && el.clientWidth > 0) consider(el, 'Inhalt überläuft (overflow-x)');
  }
  // 2) Interactive / semantic elements.
  for (const el of Array.from(document.querySelectorAll(interesting))) {
    if (out.length >= limit) break;
    consider(el);
  }
  for (const img of Array.from(document.images)) {
    if (img.complete && img.naturalWidth === 0 && img.src) pageErrors.push(`Bild lädt nicht: ${img.src}`);
  }
  return { elements: out, pageErrors };
}

// ---------------------------------------------------------------------------
// Windows native window capture (PowerShell + PrintWindow, no extra deps).
// Parameters are passed via environment variables – never interpolated.
// ---------------------------------------------------------------------------

const NATIVE_CAPTURE_PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WbWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[WbWin]::SetProcessDPIAware() | Out-Null
$name = $env:WB_PROC
$title = $env:WB_TITLE
if ($env:WB_HWND) {
  $hwnd = [IntPtr][Int64]$env:WB_HWND
  $label = $env:WB_LABEL
} else {
  $p = Get-Process | Where-Object {
    $_.MainWindowHandle -ne 0 -and (
      ($name -and $_.ProcessName -like $name) -or
      ($title -and $_.MainWindowTitle -like ('*' + $title + '*'))
    )
  } | Select-Object -First 1
  if (-not $p) { exit 2 }
  $hwnd = $p.MainWindowHandle
  $label = $p.ProcessName + '|' + $p.MainWindowTitle
}
$r = New-Object WbWin+RECT
[WbWin]::GetWindowRect($hwnd, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top
if ($w -le 0 -or $h -le 0) { exit 3 }
$bmp = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [WbWin]::PrintWindow($hwnd, $hdc, 2)
$g.ReleaseHdc($hdc)
if (-not $ok) { $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size) }
$bmp.Save($env:WB_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output $label
`;

export async function captureNativeWindow(
  hint: NativeWindowHint,
): Promise<{ pngBase64: string; width: number; height: number; urlOrActivity: string } | null> {
  const out = path.join(os.tmpdir(), `t3wb-native-${process.pid}-${Date.now()}.png`);
  const encoded = Buffer.from(NATIVE_CAPTURE_PS, 'utf16le').toString('base64');
  const stdout = await new Promise<string | null>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, WB_PROC: hint.processName ?? '', WB_TITLE: hint.windowTitle ?? '', WB_HWND: hint.hwnd ? String(hint.hwnd) : '', WB_LABEL: hint.label ?? '', WB_OUT: out },
      },
      (err, so) => resolve(err ? null : so.toString()),
    );
  });
  try {
    if (stdout == null) return null;
    const png = await fs.readFile(out);
    const img = nativeImage.createFromBuffer(png);
    const { width, height } = img.getSize();
    return { pngBase64: png.toString('base64'), width, height, urlOrActivity: `native://${stdout.trim()}` };
  } catch {
    return null;
  } finally {
    await fs.rm(out, { force: true }).catch(() => undefined);
  }
}

// ------------------------------------------------------------ standalone-browser behaviour

const cleanedSessions = new WeakSet<Session>();

/** Electron's UA (`… Visual Workbench/x Chrome/y Electron/z …`) → the UA a normal Chrome sends. */
export function cleanUserAgent(ua: string): string {
  if (!ua) return ua;
  const chrome = /Chrome\/([\d.]+)/.exec(ua);
  const khtml = ua.indexOf('(KHTML, like Gecko)');
  if (chrome && khtml >= 0) {
    const mobile = /\bMobile\b/.test(ua.slice(khtml)) ? ' Mobile' : '';
    return `${ua.slice(0, khtml)}(KHTML, like Gecko) Chrome/${chrome[1]}${mobile} Safari/537.36`;
  }
  return ua.replace(/\s+Electron\/\S+/g, '').replace(/\s+T3[ -]Visual[ -]Workbench\/\S+/gi, '');
}

function applyBrowserIdentity(wc: WebContents): void {
  const ses = wc.session;
  if (!cleanedSessions.has(ses)) {
    cleanedSessions.add(ses);
    const clean = cleanUserAgent(ses.getUserAgent());
    if (clean !== ses.getUserAgent()) ses.setUserAgent(clean);
  }
  const own = wc.getUserAgent();
  const clean = cleanUserAgent(own);
  if (clean !== own) wc.setUserAgent(clean);
}

const WEB_SCHEMES = /^(https?:|about:|data:|blob:|file:|chrome-error:|devtools:|javascript:)/i;

/** Popups (OAuth, payment) as real windows; non-web links (mailto:, tel:, zoommtg: …) to the system. */
export function makeBrowserLike(wc: WebContents, openInPlace: ((url: string) => void) | null): void {
  applyBrowserIdentity(wc);
  installBrowserBehaviour(wc, openInPlace);
}

function installBrowserBehaviour(wc: WebContents, openInPlace: ((url: string) => void) | null): void {
  wc.setWindowOpenHandler(({ url, disposition, features }) => {
    if (url && !WEB_SCHEMES.test(url)) {
      void shell.openExternal(url).catch(() => undefined);
      return { action: 'deny' };
    }
    const isPopup = disposition === 'new-window' || !!features || !url || url.startsWith('about:blank');
    if (!isPopup && openInPlace && /^https?:/i.test(url)) {
      openInPlace(url);
      return { action: 'deny' };
    }
    const host = wc.hostWebContents ?? wc;
    const parent = BrowserWindow.fromWebContents(host) ?? undefined;
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 520,
        height: 720,
        ...(parent ? { parent } : {}),
        autoHideMenuBar: true,
        backgroundColor: '#ffffff',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      },
    };
  });
  wc.on('did-create-window', (child) => {
    child.setMenuBarVisibility(false);
    applyBrowserIdentity(child.webContents);
    installBrowserBehaviour(child.webContents, null);
  });
  wc.on('will-navigate', (event, url) => {
    if (url && !WEB_SCHEMES.test(url)) {
      event.preventDefault();
      void shell.openExternal(url).catch(() => undefined);
    }
  });
}
