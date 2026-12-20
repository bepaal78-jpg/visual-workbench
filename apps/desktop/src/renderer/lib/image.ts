import type { CaptureResult, NormalizedRect } from '@visual-workbench/core';

export function captureToDataUrl(capture: Pick<CaptureResult, 'pngBase64'>): string | null {
  if (!capture.pngBase64) return null;
  return capture.pngBase64.startsWith('data:') ? capture.pngBase64 : `data:image/png;base64,${capture.pngBase64}`;
}

/**
 * Cuts the marked region out of a full-surface capture and returns a small
 * JPEG data URL for queue thumbnails. Adds a little padding for context.
 */
export async function cropCaptureToThumbnail(
  capture: CaptureResult,
  rect: NormalizedRect,
  maxWidth = 320,
): Promise<string | undefined> {
  const src = captureToDataUrl(capture);
  if (!src) return undefined;
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch {
    return undefined;
  }
  const W = img.naturalWidth;
  const H = img.naturalHeight;
  if (!W || !H) return undefined;

  const pad = 0.015;
  const x = Math.max(0, (rect.x - pad) * W);
  const y = Math.max(0, (rect.y - pad) * H);
  const w = Math.min(W - x, (rect.width + pad * 2) * W);
  const h = Math.min(H - y, (rect.height + pad * 2) * H);
  if (w < 2 || h < 2) return undefined;

  const scale = Math.min(1, maxWidth / w);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
  try {
    return canvas.toDataURL('image/jpeg', 0.82);
  } catch {
    return undefined;
  }
}
