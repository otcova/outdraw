import { strokeHalfWidth } from '../binary.ts';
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
  const halfAt = (ws: number) => strokeHalfWidth(stroke, ws);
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

/** Returns true when a stroke's centerline (or a single point's width) meets the rectangle. */
export function strokeIntersectsRect(
  stroke: Stroke,
  rect: [number, number, number, number],
): boolean {
  const [rx1, ry1, rx2, ry2] = rect;
  const [minX, minY, maxX, maxY] = stroke.bbox;
  if (maxX < rx1 || minX > rx2 || maxY < ry1 || minY > ry2) return false;
  const points = stroke.points;
  if (points.length === 0) return false;
  const inside = (x: number, y: number) =>
    x >= rx1 && x <= rx2 && y >= ry1 && y <= ry2;
  if (points.length === 1) {
    const p = points[0];
    const half = strokeHalfWidth(stroke, p.widthScale);
    return (
      p.x >= rx1 - half &&
      p.x <= rx2 + half &&
      p.y >= ry1 - half &&
      p.y <= ry2 + half
    );
  }
  const segmentIntersects = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
  ): boolean => {
    const dx = bx - ax;
    const dy = by - ay;
    let t0 = 0;
    let t1 = 1;
    const clip = (p: number, q: number): boolean => {
      if (p === 0) return q >= 0;
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
      return true;
    };
    return (
      clip(-dx, ax - rx1) &&
      clip(dx, rx2 - ax) &&
      clip(-dy, ay - ry1) &&
      clip(dy, ry2 - ay)
    );
  };
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (inside(p.x, p.y)) return true;
    if (i === 0) continue;
    const prev = points[i - 1];
    if (segmentIntersects(prev.x, prev.y, p.x, p.y)) return true;
  }
  return false;
}
