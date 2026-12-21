import { BUILTIN_MOBILE_PRESETS } from '@visual-workbench/core';
import type { DevicePlatform, DeviceProfile } from '@visual-workbench/core';

export type DeviceOrientation = 'portrait' | 'landscape';
export type ColorScheme = 'light' | 'dark';

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Fully computed viewport for one device in one orientation (no Android Studio required). */
export interface ComputedViewport {
  profileId: string;
  profileName: string;
  platform: DevicePlatform;
  orientation: DeviceOrientation;
  /** CSS pixel viewport width (swapped in landscape). */
  width: number;
  /** CSS pixel viewport height (swapped in landscape). */
  height: number;
  dpr: number;
  /** Physical pixel size = CSS size * dpr, rounded. */
  pixelWidth: number;
  pixelHeight: number;
  userAgent: string;
  safeArea: SafeAreaInsets;
  colorScheme: ColorScheme;
  hasTouch: true;
  isMobile: true;
  hasNotch: boolean;
  hasDynamicIsland: boolean;
}

export interface ComputeViewportOptions {
  orientation?: DeviceOrientation;
  colorScheme?: ColorScheme;
}

export interface CustomPresetInput {
  name: string;
  width: number;
  height: number;
  dpr?: number;
  platform?: DevicePlatform;
  userAgent?: string;
  safeAreaTop?: number;
  safeAreaBottom?: number;
  id?: string;
}

const MAX_CSS_DIMENSION = 10000;

const DEFAULT_USER_AGENTS: Record<DevicePlatform, string> = {
  android:
    'Mozilla/5.0 (Linux; Android 15; Custom Device) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
  foldable:
    'Mozilla/5.0 (Linux; Android 14; Custom Foldable) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
  ios: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  tablet:
    'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
};

/** Default User-Agent string for a platform (used for custom presets). */
export function defaultUserAgentFor(platform: DevicePlatform): string {
  return DEFAULT_USER_AGENTS[platform];
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .split('-')
      .filter(Boolean)
      .join('-') || 'device'
  );
}

function assertPositiveFinite(value: number, label: string, max: number): void {
  if (!Number.isFinite(value) || value <= 0 || value > max) {
    throw new RangeError(`${label} must be a positive number <= ${max} (got ${value})`);
  }
}

/**
 * Compute the safe-area insets of a profile for an orientation.
 * Portrait uses the profile values. Landscape moves the cut-out inset to the sides.
 */
export function computeSafeArea(profile: DeviceProfile, orientation: DeviceOrientation): SafeAreaInsets {
  if (orientation === 'portrait') {
    return { top: profile.safeAreaTop, right: 0, bottom: profile.safeAreaBottom, left: 0 };
  }
  const hasCutout = Boolean(profile.hasNotch || profile.hasDynamicIsland);
  const isIos = profile.platform === 'ios';
  // iOS hides the status bar in landscape; Android keeps a (smaller) one.
  const top = isIos ? 0 : Math.min(profile.safeAreaTop, 24);
  // iOS devices with a home indicator keep a 21px bottom inset in landscape.
  const bottom = profile.safeAreaBottom > 0 ? (isIos ? 21 : Math.min(profile.safeAreaBottom, 16)) : 0;
  const left = hasCutout ? profile.safeAreaTop : 0;
  const right = hasCutout && isIos ? profile.safeAreaTop : 0;
  return { top, right, bottom, left };
}

/** Pure TypeScript device simulator service: presets, custom presets, viewport math. */
export class DeviceSimulatorService {
  private readonly builtin: DeviceProfile[];
  private readonly custom = new Map<string, DeviceProfile>();

  constructor(customPresets: DeviceProfile[] = [], builtin: DeviceProfile[] = BUILTIN_MOBILE_PRESETS) {
    this.builtin = builtin.map((p) => ({ ...p }));
    for (const preset of customPresets) {
      this.custom.set(preset.id, { ...preset, isCustom: true });
    }
  }

  listPresets(): DeviceProfile[] {
    return [...this.builtin, ...this.custom.values()].map((p) => ({ ...p }));
  }

  listCustomPresets(): DeviceProfile[] {
    return [...this.custom.values()].map((p) => ({ ...p }));
  }

  getPreset(id: string): DeviceProfile | undefined {
    const found = this.custom.get(id) ?? this.builtin.find((p) => p.id === id);
    return found ? { ...found } : undefined;
  }

  /** Default profile (first builtin). */
  getDefaultPreset(): DeviceProfile {
    const first = this.builtin[0] ?? [...this.custom.values()][0];
    if (!first) {
      throw new Error('No device presets available');
    }
    return { ...first };
  }

  /** Add (or replace) a custom preset. Throws RangeError on invalid sizes. */
  addCustomPreset(input: CustomPresetInput): DeviceProfile {
    const name = input.name.trim();
    if (!name) {
      throw new RangeError('Preset name must not be empty');
    }
    assertPositiveFinite(input.width, 'width', MAX_CSS_DIMENSION);
    assertPositiveFinite(input.height, 'height', MAX_CSS_DIMENSION);
    const dpr = input.dpr ?? 2;
    assertPositiveFinite(dpr, 'dpr', 10);
    const platform = input.platform ?? 'android';
    const id = input.id ?? `custom-${slugify(name)}`;
    if (this.builtin.some((p) => p.id === id)) {
      throw new RangeError(`Preset id "${id}" collides with a built-in preset`);
    }
    const profile: DeviceProfile = {
      id,
      name,
      platform,
      width: Math.round(input.width),
      height: Math.round(input.height),
      dpr,
      userAgent: input.userAgent ?? defaultUserAgentFor(platform),
      safeAreaTop: input.safeAreaTop ?? 0,
      safeAreaBottom: input.safeAreaBottom ?? 0,
      isCustom: true,
    };
    this.custom.set(id, profile);
    return { ...profile };
  }

  removeCustomPreset(id: string): boolean {
    return this.custom.delete(id);
  }

  /** Compute the viewport for a profile id or profile object. Unknown ids throw. */
  computeViewport(profileOrId: DeviceProfile | string, options: ComputeViewportOptions = {}): ComputedViewport {
    const profile = typeof profileOrId === 'string' ? this.getPreset(profileOrId) : profileOrId;
    if (!profile) {
      throw new Error(`Unknown device preset: ${String(profileOrId)}`);
    }
    const orientation = options.orientation ?? 'portrait';
    const landscape = orientation === 'landscape';
    const width = landscape ? profile.height : profile.width;
    const height = landscape ? profile.width : profile.height;
    return {
      profileId: profile.id,
      profileName: profile.name,
      platform: profile.platform,
      orientation,
      width,
      height,
      dpr: profile.dpr,
      pixelWidth: Math.round(width * profile.dpr),
      pixelHeight: Math.round(height * profile.dpr),
      userAgent: profile.userAgent,
      safeArea: computeSafeArea(profile, orientation),
      colorScheme: options.colorScheme ?? 'light',
      hasTouch: true,
      isMobile: true,
      hasNotch: Boolean(profile.hasNotch),
      hasDynamicIsland: Boolean(profile.hasDynamicIsland),
    };
  }

  /** Human-readable label, e.g. "Pixel 9 (412×915, portrait)". */
  describe(viewport: ComputedViewport): string {
    return `${viewport.profileName} (${viewport.width}×${viewport.height}, ${viewport.orientation})`;
  }
}
