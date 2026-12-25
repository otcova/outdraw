import type { Camera, RGBA, Stroke, StrokePoint } from '../types';

function rgbaString(color: [number, number, number, number]): string {
  return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${(color[3] / 255).toFixed(3)})`;
}

/**
 * Points with a turn sharper than ~70° are treated as intentional corners.
 * Smoothing still runs along the spans between corners, so shaky freehand
 * curves stay soft without rounding deliberate right-angle corners.
 */
const CORNER_COS_THRESHOLD = 0.35;

/** Broad zoom range limited only to keep transforms stable. */
export const ZOOM_MIN = 0.000001;
export const ZOOM_MAX = 1000000;

function isCornerPoint(pts: StrokePoint[], index: number): boolean {
  if (index <= 0 || index >= pts.length - 1) return false;
  const a = pts[index - 1];
  const b = pts[index];
  const c = pts[index + 1];
  const ax = b.x - a.x;
  const ay = b.y - a.y;
  const bx = c.x - b.x;
  const by = c.y - b.y;
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 0.001 || lb < 0.001) return false;
  const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
  return cos < CORNER_COS_THRESHOLD;
}

function buildSmoothRuns(pts: StrokePoint[]): Array<[number, number]> {
  if (pts.length < 2) return [];
  const runs: Array<[number, number]> = [];
  let start = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    if (isCornerPoint(pts, i)) {
      runs.push([start, i]);
      start = i;
    }
  }
  runs.push([start, pts.length - 1]);
  return runs.filter(([from, to]) => to > from);
}

interface PathTarget {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): void;
}

function traceSmoothRun(
  ctx: PathTarget,
  pts: StrokePoint[],
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    if (end - start === 1) {
      ctx.lineTo(p2.x, p2.y);
      continue;
    }
    const p0 = i - 1 >= start ? pts[i - 1] : p1;
    const p3 = i + 2 <= end ? pts[i + 2] : p2;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
  }
}

/**
 * Trace a Catmull-Rom-derived path through each smooth span. The curve is
 * emitted as cubic Béziers and resets at intentional corner points.
 */
function traceSmoothPath(
  ctx: PathTarget,
  pts: StrokePoint[],
): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0].x, pts[0].y);
  const runs = buildSmoothRuns(pts);
  for (const [start, end] of runs) {
    traceSmoothRun(ctx, pts, start, end);
  }
}

function sampleSmoothStroke(pts: StrokePoint[]): StrokePoint[] {
  if (pts.length < 2) return pts.map((p) => ({ ...p }));
  const runs = buildSmoothRuns(pts);
  const out: StrokePoint[] = [];
  let started = false;
  for (const [start, end] of runs) {
    if (!started) {
      out.push({ ...pts[start] });
      started = true;
    }
    for (let i = start; i < end; i++) {
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p0 = i - 1 >= start ? pts[i - 1] : p1;
      const p3 = i + 2 <= end ? pts[i + 2] : p2;
      const segmentLength = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const steps = Math.max(3, Math.min(12, Math.ceil(segmentLength / 4)));
      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        const t2 = t * t;
        const t3 = t2 * t;
        const x =
          0.5 *
          (2 * p1.x +
            (-p0.x + p2.x) * t +
            (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
            (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
        const y =
          0.5 *
          (2 * p1.y +
            (-p0.y + p2.y) * t +
            (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
            (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
        const eased = t * t * (3 - 2 * t);
        out.push({
          x,
          y,
          widthScale:
            p1.widthScale + (p2.widthScale - p1.widthScale) * eased,
        });
      }
    }
  }
  return out;
}

interface CapsuleSegment {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  width: number;
}

const strokePathCache = new WeakMap<Stroke, Path2D>();
const strokeCapsuleCache = new WeakMap<Stroke, CapsuleSegment[]>();

function buildCapsuleSegments(stroke: Stroke): CapsuleSegment[] {
  const sampled = sampleSmoothStroke(stroke.points);
  const segments: CapsuleSegment[] = [];
  if (sampled.length === 1) {
    const s = sampled[0];
    segments.push({
      ax: s.x,
      ay: s.y,
      bx: s.x,
      by: s.y,
      width: Math.max(0.4, (stroke.baseWidth * s.widthScale) / 64),
    });
  }
  for (let i = 1; i < sampled.length; i++) {
    const a = sampled[i - 1];
    const b = sampled[i];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 0.0001) continue;
    const wa = (stroke.baseWidth * a.widthScale) / 128;
    const wb = (stroke.baseWidth * b.widthScale) / 128;
    segments.push({
      ax: a.x,
      ay: a.y,
      bx: b.x,
      by: b.y,
      width: Math.max(0.25, (wa + wb) / 2),
    });
  }
  return segments;
}

function drawVariableStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  useCache: boolean,
): void {
  let segments: CapsuleSegment[] | undefined;
  if (useCache) {
    segments = strokeCapsuleCache.get(stroke);
    if (!segments) {
      segments = buildCapsuleSegments(stroke);
      strokeCapsuleCache.set(stroke, segments);
    }
  } else {
    segments = buildCapsuleSegments(stroke);
  }
  if (segments.length === 0) return;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const seg of segments) {
    ctx.lineWidth = seg.width;
    ctx.beginPath();
    if (seg.ax === seg.bx && seg.ay === seg.by) {
      ctx.arc(seg.ax, seg.ay, seg.width / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(seg.ax, seg.ay);
      ctx.lineTo(seg.bx, seg.by);
      ctx.stroke();
    }
  }
}

export function drawStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  useCache = true,
): void {
  const pts = stroke.points;
  if (pts.length === 0) return;
  const color = rgbaString(stroke.color);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;

  if (stroke.penType === 0) {
    ctx.lineWidth = Math.max(0.25, stroke.baseWidth);
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, Math.max(0.2, stroke.baseWidth / 2), 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    let path: Path2D | undefined;
    if (useCache) {
      path = strokePathCache.get(stroke);
      if (!path) {
        path = new Path2D();
        traceSmoothPath(path, pts);
        strokePathCache.set(stroke, path);
      }
    } else {
      path = new Path2D();
      traceSmoothPath(path, pts);
    }
    ctx.stroke(path);
    return;
  }

  drawVariableStroke(ctx, stroke, useCache);
}

export class CanvasEngine {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  camera: Camera = { x: 0, y: 0, zoom: 1 };
  width = 1;
  height = 1;
  dpr = 1;
  onCameraChange?: () => void;

  private staticCanvas: HTMLCanvasElement;
  private staticCtx: CanvasRenderingContext2D;
  private staticDirty = true;
  private strokes: Stroke[] = [];
  private preview: Stroke | null = null;
  private selectionBounds: [number, number, number, number] | null = null;
  private marqueeBounds: [number, number, number, number] | null = null;
  private hoverCursor: {
    x: number;
    y: number;
    radius: number;
    erase: boolean;
    color?: RGBA;
  } | null = null;
  private pickerCursor: { x: number; y: number } | null = null;
  private rafId = 0;
  private resizeObserver: ResizeObserver;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
    this.staticCanvas = document.createElement('canvas');
    const staticCtx = this.staticCanvas.getContext('2d');
    if (!staticCtx) throw new Error('2D canvas context unavailable');
    this.staticCtx = staticCtx;
    this.resizeObserver = new ResizeObserver(() => {
      this.resize();
      this.invalidate();
    });
    this.resizeObserver.observe(canvas);
    window.addEventListener('resize', this.handleResize);
    this.resize();
  }

  private handleResize = () => {
    this.resize();
    this.invalidate();
  };

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.dpr = window.devicePixelRatio || 1;
    const bw = Math.max(1, Math.floor(this.width * this.dpr));
    const bh = Math.max(1, Math.floor(this.height * this.dpr));
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
    if (this.staticCanvas.width !== bw) this.staticCanvas.width = bw;
    if (this.staticCanvas.height !== bh) this.staticCanvas.height = bh;
    this.staticDirty = true;
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    window.removeEventListener('resize', this.handleResize);
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }

  setCamera(camera: Camera): void {
    this.camera = { ...camera };
    this.staticDirty = true;
    this.onCameraChange?.();
    this.invalidate();
  }

  setStrokes(strokes: Stroke[]): void {
    this.strokes = strokes;
    this.staticDirty = true;
    this.invalidate();
  }

  getStrokes(): Stroke[] {
    return this.strokes;
  }

  setPreview(stroke: Stroke | null): void {
    this.preview = stroke;
    this.invalidate();
  }

  getPreview(): Stroke | null {
    return this.preview;
  }

  setSelectionBounds(bounds: [number, number, number, number] | null): void {
    this.selectionBounds = bounds;
    this.invalidate();
  }

  setMarqueeBounds(bounds: [number, number, number, number] | null): void {
    this.marqueeBounds = bounds;
    this.invalidate();
  }

  setHoverCursor(
    cursor: {
      x: number;
      y: number;
      radius: number;
      erase: boolean;
      color?: RGBA;
    } | null,
  ): void {
    this.hoverCursor = cursor;
    this.invalidate();
  }

  setPickerCursor(cursor: { x: number; y: number } | null): void {
    this.pickerCursor = cursor;
    this.invalidate();
  }

  /** Sample the rendered artwork near a screen point for the eyedropper fallback. */
  sampleColor(sx: number, sy: number): RGBA | null {
    if (this.staticDirty) {
      this.renderStatic();
      this.staticDirty = false;
    }
    const cx = Math.round(sx * this.dpr);
    const cy = Math.round(sy * this.dpr);
    if (
      cx < 0 ||
      cy < 0 ||
      cx >= this.staticCanvas.width ||
      cy >= this.staticCanvas.height
    ) {
      return null;
    }
    const radius = Math.max(2, Math.round(2 * this.dpr));
    const x0 = Math.max(0, cx - radius);
    const y0 = Math.max(0, cy - radius);
    const x1 = Math.min(this.staticCanvas.width, cx + radius + 1);
    const y1 = Math.min(this.staticCanvas.height, cy + radius + 1);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return null;
    let data: Uint8ClampedArray;
    try {
      // Read back through a fresh scratch canvas so repeated picks do not
      // trigger accelerated-canvas readback warnings on the shared context.
      const scratch = document.createElement('canvas');
      scratch.width = w;
      scratch.height = h;
      const scratchCtx = scratch.getContext('2d');
      if (!scratchCtx) return null;
      scratchCtx.drawImage(this.staticCanvas, x0, y0, w, h, 0, 0, w, h);
      data = scratchCtx.getImageData(0, 0, w, h).data;
    } catch {
      return null;
    }
    const bg = [251, 250, 246];
    let best: RGBA | null = null;
    let bestDistance = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 16) continue;
      const distance =
        Math.abs(data[i] - bg[0]) +
        Math.abs(data[i + 1] - bg[1]) +
        Math.abs(data[i + 2] - bg[2]);
      if (distance > bestDistance) {
        bestDistance = distance;
        best = [data[i], data[i + 1], data[i + 2], 255];
      }
    }
    return bestDistance >= 36 ? best : null;
  }

  screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: this.camera.x + (sx - this.width / 2) / this.camera.zoom,
      y: this.camera.y + (sy - this.height / 2) / this.camera.zoom,
    };
  }

  worldToScreen(wx: number, wy: number): { x: number; y: number } {
    return {
      x: (wx - this.camera.x) * this.camera.zoom + this.width / 2,
      y: (wy - this.camera.y) * this.camera.zoom + this.height / 2,
    };
  }

  invalidate(): void {
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.render();
    });
  }

  private drawDotGrid(): void {
    const ctx = this.staticCtx;
    const zoom = this.camera.zoom;
    const targetStep = 26 / zoom;
    const pow = Math.pow(10, Math.floor(Math.log10(targetStep)));
    let step = pow * 10;
    for (const mult of [1, 2, 5, 10]) {
      if (pow * mult >= targetStep) {
        step = pow * mult;
        break;
      }
    }
    const halfW = this.width / 2 / zoom;
    const halfH = this.height / 2 / zoom;
    const left = this.camera.x - halfW;
    const top = this.camera.y - halfH;
    const dpr = this.dpr;
    const spacing = Math.max(2, Math.round(step * zoom * dpr));
    const dot = Math.max(1, Math.round(dpr));
    const tile = document.createElement('canvas');
    tile.width = spacing;
    tile.height = spacing;
    const tileCtx = tile.getContext('2d');
    if (tileCtx) {
      tileCtx.fillStyle = 'rgba(110, 103, 88, 0.16)';
      tileCtx.fillRect(
        (spacing - dot) / 2,
        (spacing - dot) / 2,
        dot,
        dot,
      );
      const pattern = ctx.createPattern(tile, 'repeat');
      if (pattern) {
        const startXWorld = Math.floor(left / step) * step;
        const startYWorld = Math.floor(top / step) * step;
        const firstSX =
          ((startXWorld - this.camera.x) * zoom + this.width / 2) * dpr;
        const firstSY =
          ((startYWorld - this.camera.y) * zoom + this.height / 2) * dpr;
        const ox = ((firstSX - spacing / 2) % spacing + spacing) % spacing;
        const oy = ((firstSY - spacing / 2) % spacing + spacing) % spacing;
        try {
          pattern.setTransform(new DOMMatrix([1, 0, 0, 1, ox, oy]));
        } catch {
          // Older browsers: leave unaligned tile.
        }
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, this.staticCanvas.width, this.staticCanvas.height);
        return;
      }
    }
    // Fallback: one path for all dots.
    const path = new Path2D();
    const startX = Math.floor(left / step) * step;
    const startY = Math.floor(top / step) * step;
    const right = this.camera.x + halfW;
    const bottom = this.camera.y + halfH;
    for (let wx = startX; wx <= right; wx += step) {
      const sx = ((wx - this.camera.x) * zoom + this.width / 2) * dpr;
      for (let wy = startY; wy <= bottom; wy += step) {
        const sy = ((wy - this.camera.y) * zoom + this.height / 2) * dpr;
        path.rect(sx - dot / 2, sy - dot / 2, dot, dot);
      }
    }
    ctx.fillStyle = 'rgba(110, 103, 88, 0.16)';
    ctx.fill(path);
  }

  private renderStatic(): void {
    const ctx = this.staticCtx;
    const dpr = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, this.staticCanvas.width, this.staticCanvas.height);
    this.drawDotGrid();

    const zoom = this.camera.zoom;
    ctx.setTransform(
      zoom * dpr,
      0,
      0,
      zoom * dpr,
      (-this.camera.x * zoom + this.width / 2) * dpr,
      (-this.camera.y * zoom + this.height / 2) * dpr,
    );
    const left = this.camera.x - this.width / 2 / zoom;
    const right = this.camera.x + this.width / 2 / zoom;
    const top = this.camera.y - this.height / 2 / zoom;
    const bottom = this.camera.y + this.height / 2 / zoom;
    for (const stroke of this.strokes) {
      const [minX, minY, maxX, maxY] = stroke.bbox;
      if (maxX < left || minX > right || maxY < top || minY > bottom) {
        continue;
      }
      drawStroke(ctx, stroke);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private drawMarqueeOverlay(): void {
    const bounds = this.marqueeBounds;
    if (!bounds) return;
    const ctx = this.ctx;
    const inv = 1 / this.camera.zoom;
    const [minX, minY, maxX, maxY] = bounds;
    const w = Math.max(0, maxX - minX);
    const h = Math.max(0, maxY - minY);
    ctx.save();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.09)';
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 1.25 * inv;
    ctx.setLineDash([5 * inv, 3 * inv]);
    ctx.fillRect(minX, minY, w, h);
    ctx.strokeRect(minX, minY, w, h);
    ctx.restore();
  }

  private drawSelectionOverlay(): void {
    const bounds = this.selectionBounds;
    if (!bounds) return;
    const ctx = this.ctx;
    const zoom = this.camera.zoom;
    const [minX, minY, maxX, maxY] = bounds;
    const w = Math.max(1 / zoom, maxX - minX);
    const h = Math.max(1 / zoom, maxY - minY);
    const inv = 1 / zoom;
    const stroke = '#2563eb';
    ctx.save();
    ctx.lineWidth = 1.5 * inv;
    ctx.strokeStyle = stroke;
    ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
    ctx.setLineDash([6 * inv, 4 * inv]);
    ctx.fillRect(minX, minY, w, h);
    ctx.strokeRect(minX, minY, w, h);
    ctx.setLineDash([]);

    const hs = 4.5 * inv;
    const corners: Array<[number, number]> = [
      [minX, minY],
      [minX + w, minY],
      [minX + w, minY + h],
      [minX, minY + h],
    ];
    for (const [cx, cy] of corners) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(cx - hs, cy - hs, hs * 2, hs * 2);
      ctx.strokeRect(cx - hs, cy - hs, hs * 2, hs * 2);
    }

    const rx = minX + w / 2;
    const ry = minY - 28 * inv;
    ctx.beginPath();
    ctx.moveTo(minX + w / 2, minY);
    ctx.lineTo(rx, ry);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(rx, ry, 5.5 * inv, 0, Math.PI * 2);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(rx, ry, 2.6 * inv, -Math.PI * 0.85, Math.PI * 0.95);
    ctx.stroke();
    ctx.restore();
  }

  private drawHoverOverlay(): void {
    const cursor = this.hoverCursor;
    if (!cursor) return;
    const ctx = this.ctx;
    const dpr = this.dpr;
    const sx = (cursor.x - this.camera.x) * this.camera.zoom + this.width / 2;
    const sy = (cursor.y - this.camera.y) * this.camera.zoom + this.height / 2;
    const radius = Math.min(
      160,
      Math.max(3, cursor.radius * this.camera.zoom),
    );
    const ink = cursor.erase ? '#dc2626' : '#111827';
    const fill = cursor.erase
      ? 'rgba(220, 38, 38, 0.08)'
      : cursor.color
        ? `rgba(${cursor.color[0]}, ${cursor.color[1]}, ${cursor.color[2]}, 0.12)`
        : 'rgba(37, 99, 235, 0.06)';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    // White outer halo plus a dark inner ring stays visible on paper and dark ink.
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.6)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = ink;
    ctx.stroke();
    ctx.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private drawPickerOverlay(): void {
    const cursor = this.pickerCursor;
    if (!cursor) return;
    const ctx = this.ctx;
    const dpr = this.dpr;
    const x = cursor.x;
    const y = cursor.y;
    const dirs: Array<[number, number]> = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.save();
    ctx.lineCap = 'round';
    const trace = () => {
      ctx.beginPath();
      ctx.arc(x, y, 10, 0, Math.PI * 2);
      for (const [dx, dy] of dirs) {
        ctx.moveTo(x + dx * 6.5, y + dy * 6.5);
        ctx.lineTo(x + dx * 15, y + dy * 15);
      }
      ctx.stroke();
    };
    ctx.lineWidth = 3.8;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    trace();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#111827';
    trace();
    ctx.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  render(): void {
    if (this.staticDirty) {
      this.renderStatic();
      this.staticDirty = false;
    }
    const ctx = this.ctx;
    const dpr = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.drawImage(this.staticCanvas, 0, 0);

    const zoom = this.camera.zoom;
    ctx.setTransform(
      zoom * dpr,
      0,
      0,
      zoom * dpr,
      (-this.camera.x * zoom + this.width / 2) * dpr,
      (-this.camera.y * zoom + this.height / 2) * dpr,
    );
    if (this.preview) {
      ctx.globalAlpha = 0.92;
      drawStroke(ctx, this.preview, false);
      ctx.globalAlpha = 1;
    }
    this.drawMarqueeOverlay();
    this.drawSelectionOverlay();
    this.drawHoverOverlay();
    this.drawPickerOverlay();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
}

/** Fits a camera so all provided strokes are visible in a width x height viewport. */
export function fitCameraToStrokes(
  strokes: readonly Stroke[],
  width: number,
  height: number,
): Camera {
  if (strokes.length === 0) return { x: 0, y: 0, zoom: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of strokes) {
    const [a, b, c, d] = s.bbox;
    if (a < minX) minX = a;
    if (b < minY) minY = b;
    if (c > maxX) maxX = c;
    if (d > maxY) maxY = d;
  }
  const bw = Math.max(10, maxX - minX);
  const bh = Math.max(10, maxY - minY);
  const zoom = Math.max(
    ZOOM_MIN,
    Math.min(ZOOM_MAX, Math.min((width * 0.75) / bw, (height * 0.75) / bh)),
  );
  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    zoom,
  };
}
