import type { Camera, Stroke } from '../types';

function rgbaString(color: [number, number, number, number]): string {
  return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${(color[3] / 255).toFixed(3)})`;
}

export function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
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
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();
    return;
  }

  // Speed-sensitive pen: tapered segments.
  if (pts.length === 1) {
    const w = (stroke.baseWidth * pts[0].widthScale) / 128;
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, Math.max(0.2, w / 2), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const w =
      (stroke.baseWidth * ((a.widthScale + b.widthScale) / 2)) / 128;
    ctx.lineWidth = Math.max(0.25, w);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
}

export class CanvasEngine {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  camera: Camera = { x: 0, y: 0, zoom: 1 };
  width = 1;
  height = 1;
  dpr = 1;

  private strokes: Stroke[] = [];
  private preview: Stroke | null = null;
  private rafId = 0;
  private resizeObserver: ResizeObserver;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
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
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    window.removeEventListener('resize', this.handleResize);
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }

  setCamera(camera: Camera): void {
    this.camera = { ...camera };
    this.invalidate();
  }

  setStrokes(strokes: Stroke[]): void {
    this.strokes = strokes;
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
    const ctx = this.ctx;
    const zoom = this.camera.zoom;
    const steps = [5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000];
    let step = steps[steps.length - 1];
    for (const s of steps) {
      if (s * zoom >= 26) {
        step = s;
        break;
      }
    }
    const halfW = this.width / 2 / zoom;
    const halfH = this.height / 2 / zoom;
    const left = this.camera.x - halfW;
    const right = this.camera.x + halfW;
    const top = this.camera.y - halfH;
    const bottom = this.camera.y + halfH;
    const startX = Math.floor(left / step) * step;
    const startY = Math.floor(top / step) * step;
    const dpr = this.dpr;
    const dot = Math.max(1, Math.round(dpr));
    ctx.fillStyle = 'rgba(110, 103, 88, 0.16)';
    for (let wx = startX; wx <= right; wx += step) {
      const sx = ((wx - this.camera.x) * zoom + this.width / 2) * dpr;
      for (let wy = startY; wy <= bottom; wy += step) {
        const sy = ((wy - this.camera.y) * zoom + this.height / 2) * dpr;
        ctx.fillRect(sx - dot / 2, sy - dot / 2, dot, dot);
      }
    }
  }

  render(): void {
    const ctx = this.ctx;
    const dpr = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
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
    if (this.preview) {
      ctx.globalAlpha = 0.92;
      drawStroke(ctx, this.preview);
      ctx.globalAlpha = 1;
    }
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
    0.15,
    Math.min(2.5, Math.min((width * 0.75) / bw, (height * 0.75) / bh)),
  );
  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    zoom,
  };
}
