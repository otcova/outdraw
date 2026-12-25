import { computeStrokeBBox, strokeHalfWidth } from '../binary.ts';
import { strokeIntersectsRect } from '../canvas/hitTest.ts';
import { STROKE_SIZE_MAX, STROKE_SIZE_MIN, type Stroke } from '../types.ts';

export interface SelectionTransform {
  kind: 'move' | 'scale' | 'turn';
  center: { x: number; y: number };
  deltaX: number;
  deltaY: number;
  factor: number;
  angle: number;
}

export function cloneStroke(stroke: Stroke): Stroke {
  return {
    ...stroke,
    color: [...stroke.color] as Stroke['color'],
    points: stroke.points.map((p) => ({ ...p })),
    bbox: [...stroke.bbox] as Stroke['bbox'],
  };
}

export function boundsOfStrokes(
  strokes: Stroke[],
): [number, number, number, number] | null {
  if (strokes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const stroke of strokes) {
    const [a, b, c, d] = stroke.bbox;
    if (a < minX) minX = a;
    if (b < minY) minY = b;
    if (c > maxX) maxX = c;
    if (d > maxY) maxY = d;
  }
  if (!Number.isFinite(minX)) return null;
  return [minX, minY, maxX, maxY];
}

export function transformSelectionStroke(
  stroke: Stroke,
  transform: SelectionTransform,
): Stroke {
  const { center, kind, deltaX, deltaY, factor, angle } = transform;
  const cx = center.x;
  const cy = center.y;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const points = stroke.points.map((p) => {
    if (kind === 'move') {
      return { ...p, x: p.x + deltaX, y: p.y + deltaY };
    }
    const dx = p.x - cx;
    const dy = p.y - cy;
    if (kind === 'scale') {
      return { ...p, x: cx + dx * factor, y: cy + dy * factor };
    }
    return {
      ...p,
      x: cx + dx * cos - dy * sin,
      y: cy + dx * sin + dy * cos,
    };
  });
  const next: Stroke = {
    ...stroke,
    color: [...stroke.color] as Stroke['color'],
    points,
    baseWidth:
      kind === 'scale'
        ? Math.max(STROKE_SIZE_MIN, Math.min(STROKE_SIZE_MAX, stroke.baseWidth * factor))
        : stroke.baseWidth,
  };
  next.bbox = computeStrokeBBox(next);
  return next;
}

export function selectStrokesInMarquee(
  strokes: Stroke[],
  rect: [number, number, number, number],
): Set<number> {
  const selected = new Set<number>();
  for (const stroke of strokes) {
    if (stroke.seq !== undefined && strokeIntersectsRect(stroke, rect)) {
      selected.add(stroke.seq);
    }
  }
  return selected;
}

export { strokeHalfWidth };
