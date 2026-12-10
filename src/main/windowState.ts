/** Remembering where the HUD window was, and putting it back somewhere visible. Pure: no Electron imports. */

export interface Rect { x: number; y: number; width: number; height: number }

const intersectArea = (a: Rect, b: Rect) => {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};

export function isValidRect(v: unknown): v is Rect {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k] as number)) && (r.width as number) > 0 && (r.height as number) > 0;
}

/**
 * Restore `saved` if it still overlaps a connected display's work area enough to be
 * grabbed (monitor unplugged, resolution changed…); otherwise return null so the
 * caller uses the default position. Size is clamped to min/max and to the display.
 */
export function fitToDisplays(saved: unknown, workAreas: Rect[], min: { width: number; height: number }): Rect | null {
  if (!isValidRect(saved) || !workAreas.length) return null;
  let best: Rect | null = null, bestArea = 0;
  for (const wa of workAreas) {
    const a = intersectArea(saved, wa);
    if (a > bestArea) { bestArea = a; best = wa; }
  }
  // Need at least a 100×60 strip (title bar area) on screen to keep it.
  if (!best || bestArea < Math.min(100 * 60, saved.width * saved.height)) return null;
  const width = Math.round(Math.max(min.width, Math.min(saved.width, best.width)));
  const height = Math.round(Math.max(min.height, Math.min(saved.height, best.height)));
  const x = Math.round(Math.min(Math.max(saved.x, best.x), best.x + best.width - width));
  const y = Math.round(Math.min(Math.max(saved.y, best.y), best.y + best.height - height));
  return { x, y, width, height };
}
