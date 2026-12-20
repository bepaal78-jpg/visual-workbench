import type { FrameworkKind, WaitForReloadResult } from '@visual-workbench/core';
import { detectProject, detectProjectFramework } from './detect.js';
import { DevServerManager, type DevServerManagerOptions } from './devServerManager.js';
import { getFrameworkDefinition } from './frameworks.js';
import type { AppAdapter, DevSession, MobileTarget, PreviewTarget, ReloadEvent, StartDevOptions } from './types.js';

export const SUPPORTED_FRAMEWORKS: Exclude<FrameworkKind, 'unknown'>[] = [
  'web-vite',
  'web-nextjs',
  'web-generic',
  'electron',
  'tauri',
  'expo-react-native',
  'flutter',
  'native-windows',
];

/** Generic AppAdapter driven by the framework definition table + DevServerManager. */
export class FrameworkAppAdapter implements AppAdapter {
  readonly framework: FrameworkKind;
  readonly manager: DevServerManager;

  constructor(framework: FrameworkKind, manager: DevServerManager = new DevServerManager()) {
    this.framework = framework;
    this.manager = manager;
  }

  get id(): string {
    return getFrameworkDefinition(this.framework).adapterId;
  }

  async detect(projectPath: string): Promise<boolean> {
    return (await detectProjectFramework(projectPath)) === this.framework;
  }

  async startDev(projectPath: string, options: Omit<StartDevOptions, 'projectPath'> = {}): Promise<DevSession> {
    const state = await this.manager.start({ ...options, projectPath, framework: this.framework });
    return {
      pid: this.manager.getPid(),
      command: state.command,
      cwd: state.projectPath,
      framework: this.framework,
      stop: async () => {
        await this.manager.stop();
      },
    };
  }

  onReloadComplete(cb: (info: ReloadEvent) => void): () => void {
    this.manager.on('reload', cb);
    return () => this.manager.off('reload', cb);
  }

  getDesktopTarget(): PreviewTarget | null {
    const state = this.manager.getState();
    if (state.desktopUrl) return { kind: 'url', url: state.desktopUrl };
    const native = this.manager.getDetection()?.nativeWindow;
    if (native && (this.framework === 'native-windows' || this.framework === 'flutter')) {
      return { kind: 'native-window', ...native };
    }
    return null;
  }

  getMobileTarget(): MobileTarget | null {
    const detection = this.manager.getDetection();
    if ((this.framework === 'expo-react-native' || this.framework === 'flutter') && detection?.androidPackage) {
      // Real device / emulator via ADB is the primary mobile target for native mobile stacks.
      return { kind: 'adb', packageName: detection.androidPackage };
    }
    const state = this.manager.getState();
    const url = state.mobileUrl ?? state.desktopUrl;
    return url ? { kind: 'url', url } : null;
  }

  triggerManualReload(): Promise<void> {
    return this.manager.triggerManualReload();
  }

  waitForReload(timeoutMs?: number): Promise<WaitForReloadResult> {
    return this.manager.waitForReload(timeoutMs);
  }

  async stopDev(): Promise<void> {
    await this.manager.stop();
  }
}

export function createAppAdapter(framework: FrameworkKind, managerOptions?: DevServerManagerOptions): FrameworkAppAdapter {
  return new FrameworkAppAdapter(framework, new DevServerManager(managerOptions));
}

/** Detects the project and returns a matching adapter (falls back to the generic web adapter). */
export async function resolveAppAdapter(projectPath: string, managerOptions?: DevServerManagerOptions): Promise<FrameworkAppAdapter> {
  const detection = await detectProject(projectPath);
  const framework = detection.framework === 'unknown' ? 'web-generic' : detection.framework;
  return createAppAdapter(framework, managerOptions);
}
