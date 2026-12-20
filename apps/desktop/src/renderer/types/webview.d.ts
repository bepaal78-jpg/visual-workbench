/**
 * Minimal typing for Electron's `<webview>` tag so the renderer compiles
 * without pulling Electron's Node typings into the browser bundle.
 * Requires `webPreferences.webviewTag = true` in the main process.
 */
import 'react';

export interface WebviewNavigateEvent extends Event {
  url: string;
  isMainFrame?: boolean;
}

export interface WebviewElement extends HTMLElement {
  src: string;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  reload(): void;
  reloadIgnoringCache(): void;
  stop(): void;
  canGoBack(): boolean;
  goBack(): void;
  executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
  setUserAgent(userAgent: string): void;
  getWebContentsId(): number;
  setZoomFactor(factor: number): void;
  capturePage(): Promise<{ toDataURL(): string; isEmpty(): boolean }>;
}

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<React.HTMLAttributes<WebviewElement>, WebviewElement> & {
        src?: string;
        useragent?: string;
        partition?: string;
        allowpopups?: string;
        preload?: string;
        webpreferences?: string;
        disablewebsecurity?: string;
      };
    }
  }
}
