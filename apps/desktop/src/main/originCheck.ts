/** True only when both URLs share scheme, host and port (a prefix check would accept `http://127.0.0.1:37730` for port 3773). */
export function sameOrigin(url: string | null | undefined, origin: string | null | undefined): boolean {
  if (!url || !origin) return false;
  try {
    const a = new URL(url).origin;
    return a !== 'null' && a === new URL(origin).origin;
  } catch {
    return false;
  }
}

type Rect = { x: number; y: number; width: number; height: number };

/** Remembered window bounds, or undefined when too little of the title bar is on any connected monitor. */
export function visibleBounds(bounds: Rect | undefined, workAreas: Rect[]): Rect | undefined {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return undefined;
  if (bounds.width < 1 || bounds.height < 1) return undefined;
  const reachable = workAreas.some((a) => {
    const overlapX = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x);
    return overlapX >= 100 && bounds.y >= a.y - 20 && bounds.y <= a.y + a.height - 40;
  });
  return reachable ? bounds : undefined;
}
