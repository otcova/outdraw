import type { Stroke } from '../types';

export function pointSegmentDistanceSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

export function hitTestStroke(
  stroke: Stroke,
  wx: number,
  wy: number,
  radius: number,
): boolean {
  const [minX, minY, maxX, maxY] = stroke.bbox;
  if (
    wx < minX - radius ||
    wx > maxX + radius ||
    wy < minY - radius ||
    wy > maxY + radius
  ) {
    return false;
  }
  const pts = stroke.points;
  if (pts.length === 0) return false;
  const halfAt = (ws: number) => (stroke.baseWidth * ws) / 128 / 2;
  if (pts.length === 1) {
    const dx = wx - pts[0].x;
    const dy = wy - pts[0].y;
    const r = radius + halfAt(pts[0].widthScale);
    return dx * dx + dy * dy <= r * r;
  }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const r = radius + Math.max(halfAt(a.widthScale), halfAt(b.widthScale));
    const dSq = pointSegmentDistanceSq(wx, wy, a.x, a.y, b.x, b.y);
    if (dSq <= r * r) return true;
  }
  return false;
}

/** Iterates strokes top-to-bottom (last drawn first) and returns the first hit. */
export function findTopHit(
  strokes: readonly Stroke[],
  wx: number,
  wy: number,
  radius: number,
): Stroke | null {
  for (let i = strokes.length - 1; i >= 0; i--) {
    const s = strokes[i];
    if (hitTestStroke(s, wx, wy, radius)) return s;
  }
  return null;
}
