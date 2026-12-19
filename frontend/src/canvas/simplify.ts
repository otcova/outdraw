import type { StrokePoint } from '../types';

function perpendicularDistanceSq(
  p: StrokePoint,
  a: StrokePoint,
  b: StrokePoint,
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = p.x - a.x;
    const ey = p.y - a.y;
    return ex * ex + ey * ey;
  }
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  const tc = t < 0 ? 0 : t > 1 ? 1 : t;
  const projX = a.x + tc * dx;
  const projY = a.y + tc * dy;
  const ex = p.x - projX;
  const ey = p.y - projY;
  return ex * ex + ey * ey;
}

/** Ramer-Douglas-Peucker simplification. */
export function simplifyRDP(points: StrokePoint[], epsilon: number): StrokePoint[] {
  if (points.length <= 2) {
    return points.map((p) => ({ ...p }));
  }
  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    let maxDistSq = 0;
    let maxIndex = -1;
    const a = points[first];
    const b = points[last];
    for (let i = first + 1; i < last; i++) {
      const d = perpendicularDistanceSq(points[i], a, b);
      if (d > maxDistSq) {
        maxDistSq = d;
        maxIndex = i;
      }
    }
    if (maxIndex !== -1 && maxDistSq > epsSq) {
      keep[maxIndex] = 1;
      stack.push([first, maxIndex]);
      stack.push([maxIndex, last]);
    }
  }

  const out: StrokePoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push({ ...points[i] });
  }
  return out;
}

export function updateSmoothedSpeed(prev: number | null, instant: number): number {
  if (prev === null) return instant;
  return 0.7 * prev + 0.3 * instant;
}

/**
 * Maps smoothed pointer speed (px/ms) to width_scale in [64, 220].
 * Faster movement produces a thicker stroke, matching a brush that spreads
 * as it is dragged quickly.
 */
export function speedToWidthScale(smoothedSpeed: number): number {
  const t = Math.max(0, Math.min(1, smoothedSpeed / 2.5));
  return Math.round(64 + 156 * t);
}
