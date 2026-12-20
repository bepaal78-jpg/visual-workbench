import type { ReactNode } from 'react';
import { BatteryFull, Delete, Signal, Wifi } from 'lucide-react';
import type { DeviceProfile } from '@visual-workbench/core';
import { cn } from '../lib/format';

export interface DeviceGeometry {
  screenW: number;
  screenH: number;
  frameW: number;
  frameH: number;
  bezelX: number;
  bezelTop: number;
  bezelBottom: number;
  outerRadius: number;
  screenRadius: number;
  classic: boolean;
  landscape: boolean;
}

/** iPhone SE style: thick top/bottom bezel and a round home button. */
function isClassicPhone(p: DeviceProfile): boolean {
  return p.platform === 'ios' && !p.hasDynamicIsland && !p.hasNotch && p.safeAreaBottom === 0;
}

export function computeDeviceGeometry(
  profile: DeviceProfile,
  orientation: 'portrait' | 'landscape',
  override?: { width: number; height: number },
): DeviceGeometry {
  const landscape = orientation === 'landscape';
  const baseW = override?.width ?? profile.width;
  const baseH = override?.height ?? profile.height;
  const screenW = landscape ? baseH : baseW;
  const screenH = landscape ? baseW : baseH;
  const classic = isClassicPhone(profile);
  const big = profile.platform === 'tablet' || profile.platform === 'foldable';
  const side = big ? 14 : classic ? 14 : 8;
  const thick = classic ? 60 : side;
  // in landscape the thick classic bezels move to the left/right
  const bezelX = landscape ? thick : side;
  const bezelTop = landscape ? side : thick;
  const bezelBottom = landscape ? side : thick;
  const outerRadius = classic ? 48 : big ? 30 : profile.platform === 'ios' ? 46 : 38;
  const screenRadius = classic ? 4 : Math.max(8, outerRadius - side);
  return {
    screenW,
    screenH,
    frameW: screenW + bezelX * 2,
    frameH: screenH + bezelTop + bezelBottom,
    bezelX,
    bezelTop,
    bezelBottom,
    outerRadius,
    screenRadius,
    classic,
    landscape,
  };
}

interface DeviceFrameProps {
  profile: DeviceProfile;
  geometry: DeviceGeometry;
  showSafeAreas: boolean;
  showKeyboard: boolean;
  dark: boolean;
  onKey?: (key: string) => void;
  children: ReactNode;
  /** Rendered on top of the screen (annotation overlay). */
  overlay?: ReactNode;
}

const KEY_ROWS = [
  ['q', 'w', 'e', 'r', 't', 'z', 'u', 'i', 'o', 'p', 'ü'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ö', 'ä'],
  ['⇧', 'y', 'x', 'c', 'v', 'b', 'n', 'm', '⌫'],
];

export function DeviceFrame({
  profile,
  geometry: g,
  showSafeAreas,
  showKeyboard,
  dark,
  onKey,
  children,
  overlay,
}: DeviceFrameProps) {
  const fg = dark ? '#ffffff' : '#0b0d10';
  // Same insets the page gets via env(safe-area-inset-*) (computeSafeArea in mobile-bridge).
  const isIos = profile.platform === 'ios';
  const hasCutout = Boolean(profile.hasNotch || profile.hasDynamicIsland);
  const safeTop = g.landscape ? (isIos ? 0 : Math.min(profile.safeAreaTop, 24)) : profile.safeAreaTop;
  const safeBottom = g.landscape
    ? profile.safeAreaBottom > 0
      ? isIos
        ? 21
        : Math.min(profile.safeAreaBottom, 16)
      : 0
    : profile.safeAreaBottom;
  const safeLeft = g.landscape && hasCutout ? profile.safeAreaTop : 0;
  const safeRight = g.landscape && hasCutout && isIos ? profile.safeAreaTop : 0;
  const keyboardH = Math.round(g.landscape ? g.screenH * 0.52 : Math.min(300, g.screenH * 0.36));

  return (
    <div
      className="relative shrink-0"
      style={{
        width: g.frameW,
        height: g.frameH,
        borderRadius: g.outerRadius,
        background: 'linear-gradient(145deg, #2a2f38 0%, #14171c 45%, #1d2128 100%)',
        boxShadow:
          '0 0 0 1px #3a414d, inset 0 0 0 2px #0a0c0f, inset 0 0 0 3px #2d333d, 0 24px 60px rgb(0 0 0 / 0.55)',
      }}
    >
      {/* side buttons */}
      {!g.landscape && (
        <>
          <span className="absolute rounded-l-sm bg-[#2d333d]" style={{ left: -3, top: g.frameH * 0.18, width: 3, height: 28 }} />
          <span className="absolute rounded-l-sm bg-[#2d333d]" style={{ left: -3, top: g.frameH * 0.25, width: 3, height: 52 }} />
          <span className="absolute rounded-r-sm bg-[#2d333d]" style={{ right: -3, top: g.frameH * 0.22, width: 3, height: 72 }} />
        </>
      )}

      {/* classic earpiece + home button */}
      {g.classic && !g.landscape && (
        <>
          <span
            className="absolute left-1/2 -translate-x-1/2 rounded-full bg-[#0b0d10]"
            style={{ top: g.bezelTop / 2 - 3, width: 54, height: 6 }}
          />
          <span
            className="absolute left-1/2 -translate-x-1/2 rounded-full border-2 border-[#3a414d]"
            style={{ bottom: g.bezelBottom / 2 - 22, width: 44, height: 44 }}
          />
        </>
      )}

      {/* screen */}
      <div
        className="absolute overflow-hidden"
        style={{
          left: g.bezelX,
          top: g.bezelTop,
          width: g.screenW,
          height: g.screenH,
          borderRadius: g.screenRadius,
          background: dark ? '#000' : '#fff',
        }}
      >
        {children}

        {showSafeAreas && (
          <div className="pointer-events-none absolute inset-0 z-[5]">
            {safeTop > 0 && <div className="wb-safe-area absolute inset-x-0 top-0" style={{ height: safeTop }} />}
            {safeBottom > 0 && (
              <div className="wb-safe-area absolute inset-x-0 bottom-0" style={{ height: safeBottom }} />
            )}
            {safeLeft > 0 && <div className="wb-safe-area absolute inset-y-0 left-0" style={{ width: safeLeft }} />}
            {safeRight > 0 && <div className="wb-safe-area absolute inset-y-0 right-0" style={{ width: safeRight }} />}

            {/* status bar (portrait only, like iOS/Android in landscape apps) */}
            {!g.landscape && safeTop > 0 && (
              <div
                className="absolute inset-x-0 top-0 flex items-center justify-between font-semibold"
                style={{ height: safeTop, color: fg, paddingInline: profile.hasDynamicIsland ? 32 : 20, fontSize: 13 }}
              >
                <span style={{ paddingTop: profile.hasDynamicIsland ? 6 : 0 }}>9:41</span>
                <span className="flex items-center gap-1" style={{ paddingTop: profile.hasDynamicIsland ? 6 : 0 }}>
                  <Signal size={13} strokeWidth={2.5} />
                  <Wifi size={13} strokeWidth={2.5} />
                  <BatteryFull size={16} strokeWidth={2} />
                </span>
              </div>
            )}

            {/* hardware cut-outs */}
            {profile.hasDynamicIsland && (
              <div
                className="absolute rounded-full bg-black"
                style={
                  g.landscape
                    ? { left: 11, top: '50%', width: 36, height: 124, transform: 'translateY(-50%)' }
                    : { top: 11, left: '50%', width: 124, height: 36, transform: 'translateX(-50%)' }
                }
              />
            )}
            {!profile.hasDynamicIsland && profile.hasNotch && (
              <div
                className="absolute rounded-full bg-black ring-2 ring-[#1a1d22]"
                style={
                  g.landscape
                    ? { left: 12, top: '50%', width: 13, height: 13, transform: 'translateY(-50%)' }
                    : { top: 11, left: '50%', width: 13, height: 13, transform: 'translateX(-50%)' }
                }
              />
            )}

            {/* home indicator */}
            {safeBottom > 0 && (
              <div
                className="absolute left-1/2 -translate-x-1/2 rounded-full"
                style={{ bottom: 8, width: Math.min(140, g.screenW * 0.34), height: 5, backgroundColor: fg, opacity: 0.85 }}
              />
            )}
          </div>
        )}

        {showKeyboard && (
          <VirtualKeyboard height={keyboardH} dark={dark} bottomInset={safeBottom} onKey={onKey} />
        )}

        {overlay}
      </div>
    </div>
  );
}

function VirtualKeyboard({
  height,
  dark,
  bottomInset,
  onKey,
}: {
  height: number;
  dark: boolean;
  bottomInset: number;
  onKey?: (key: string) => void;
}) {
  const bg = dark ? '#1c1f24' : '#d1d5db';
  const keyBg = dark ? '#3a3f47' : '#ffffff';
  const keyFg = dark ? '#f3f4f6' : '#111827';
  const special = dark ? '#2a2e35' : '#adb3bc';
  const press = (k: string) => {
    if (k === '⇧') return;
    onKey?.(k === '⌫' ? 'Backspace' : k === '⏎' ? 'Enter' : k === 'space' ? ' ' : k);
  };
  return (
    <div
      className="absolute inset-x-0 bottom-0 z-[6] flex flex-col gap-[7px] px-[3px] pt-2 select-none"
      style={{ height, background: bg, paddingBottom: Math.max(6, bottomInset) }}
      onPointerDown={(e) => e.preventDefault()}
    >
      {KEY_ROWS.map((row, i) => (
        <div key={i} className="flex flex-1 justify-center gap-[5px]">
          {row.map((k) => {
            const isSpecial = k === '⇧' || k === '⌫';
            return (
              <button
                key={k}
                type="button"
                onClick={() => press(k)}
                className={cn('flex items-center justify-center rounded-[5px] text-[15px] shadow-[0_1px_0_rgb(0_0_0/0.35)]')}
                style={{
                  flex: isSpecial ? 1.5 : 1,
                  maxWidth: isSpecial ? 48 : 34,
                  background: isSpecial ? special : keyBg,
                  color: keyFg,
                }}
              >
                {k === '⌫' ? <Delete size={16} /> : k}
              </button>
            );
          })}
        </div>
      ))}
      <div className="flex flex-1 justify-center gap-[5px]">
        {['123', ',', 'space', '.', '⏎'].map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => k !== '123' && press(k)}
            className="flex items-center justify-center rounded-[5px] text-[13px] shadow-[0_1px_0_rgb(0_0_0/0.35)]"
            style={{
              flex: k === 'space' ? 5 : k === '123' || k === '⏎' ? 1.5 : 1,
              background: k === 'space' || k === ',' || k === '.' ? keyBg : special,
              color: keyFg,
            }}
          >
            {k === 'space' ? 'Leerzeichen' : k}
          </button>
        ))}
      </div>
    </div>
  );
}
