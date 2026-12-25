import type { Camera, Stroke } from '../types';
import { strokeHalfWidth } from '../binary';
import { drawStroke } from '../canvas/engine';
import { makeIconButton } from './icons';
import { configureDialog, el, focusFirstIn, restoreFocus } from './utils';

export const DOWNLOAD_CARD_W = 480;
export const DOWNLOAD_CARD_H = 320;
const COMIC_GAP = 16;
const EXPORT_SCALE = 3;

export type DownloadScope = 'single' | 'all' | 'comic';
export type DownloadFormat = 'png' | 'jpg' | 'webp' | 'svg';

export interface DownloadDrawing {
  frameIndex: number;
  username: string;
  strokes: Stroke[];
  cam: Camera;
  worldW: number;
  worldH: number;
}

export interface DownloadOpenOptions {
  scope: DownloadScope;
  selectedIndex?: number;
  title?: string;
}

function rgbaCss(stroke: Stroke): string {
  const [r, g, b, a] = stroke.color;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

function slugify(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'drawing';
}

export function drawingFilename(
  drawing: DownloadDrawing,
  format: DownloadFormat,
): string {
  return `outdraw-${slugify(drawing.username)}-${drawing.frameIndex + 1}.${format}`;
}

export function comicFilename(title: string, format: DownloadFormat): string {
  return `outdraw-${slugify(title)}-comic.${format}`;
}

export function comicLayout(count: number): {
  cols: number;
  rows: number;
  width: number;
  height: number;
} {
  if (count <= 0) return { cols: 0, rows: 0, width: 0, height: 0 };
  const cols = count === 1 ? 1 : 2;
  const rows = Math.ceil(count / cols);
  return {
    cols,
    rows,
    width: cols * DOWNLOAD_CARD_W + (cols - 1) * COMIC_GAP,
    height: rows * DOWNLOAD_CARD_H + (rows - 1) * COMIC_GAP,
  };
}

function drawingSvgElements(drawing: DownloadDrawing): string[] {
  const left = drawing.cam.x - drawing.worldW / 2;
  const top = drawing.cam.y - drawing.worldH / 2;
  const right = left + drawing.worldW;
  const bottom = top + drawing.worldH;
  const parts = [
    `<rect x="${left}" y="${top}" width="${drawing.worldW}" height="${drawing.worldH}" fill="#fbfaf6"/>`,
  ];
  const inCrop = (s: Stroke) =>
    s.bbox[2] >= left &&
    s.bbox[0] <= right &&
    s.bbox[3] >= top &&
    s.bbox[1] <= bottom;
  for (const stroke of drawing.strokes) {
    if (!inCrop(stroke)) continue;
    const color = rgbaCss(stroke);
    const pts = stroke.points;
    if (pts.length === 0) continue;
    if (pts.length === 1) {
      parts.push(
        `<circle cx="${pts[0].x}" cy="${pts[0].y}" r="${strokeHalfWidth(stroke, pts[0].widthScale)}" fill="${color}"/>`,
      );
      continue;
    }
    if (stroke.penType === 0) {
      const d = pts
        .map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(3)} ${p.y.toFixed(3)}`)
        .join(' ');
      parts.push(
        `<path d="${d}" fill="none" stroke="${color}" stroke-width="${stroke.baseWidth}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    } else {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const width =
          strokeHalfWidth(stroke, a.widthScale) +
          strokeHalfWidth(stroke, b.widthScale);
        parts.push(
          `<line x1="${a.x.toFixed(3)}" y1="${a.y.toFixed(3)}" x2="${b.x.toFixed(3)}" y2="${b.y.toFixed(3)}" stroke="${color}" stroke-width="${width.toFixed(2)}" stroke-linecap="round"/>`,
        );
      }
    }
  }
  return parts;
}

export function svgForDrawing(drawing: DownloadDrawing): string {
  const left = drawing.cam.x - drawing.worldW / 2;
  const top = drawing.cam.y - drawing.worldH / 2;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${left} ${top} ${drawing.worldW} ${drawing.worldH}" width="${DOWNLOAD_CARD_W * EXPORT_SCALE}" height="${DOWNLOAD_CARD_H * EXPORT_SCALE}" preserveAspectRatio="none">`,
    ...drawingSvgElements(drawing),
    '</svg>',
  ].join('');
}

function comicExportScale(count: number): number {
  return count > 8 ? 2 : EXPORT_SCALE;
}

export function svgForComic(drawings: DownloadDrawing[]): string {
  const layout = comicLayout(drawings.length);
  const scale = comicExportScale(drawings.length);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width * scale}" height="${layout.height * scale}">`,
    `<rect x="0" y="0" width="${layout.width}" height="${layout.height}" fill="#ebe7de"/>`,
  ];
  drawings.forEach((drawing, index) => {
    const x = (index % layout.cols) * (DOWNLOAD_CARD_W + COMIC_GAP);
    const y = Math.floor(index / layout.cols) * (DOWNLOAD_CARD_H + COMIC_GAP);
    const left = drawing.cam.x - drawing.worldW / 2;
    const top = drawing.cam.y - drawing.worldH / 2;
    parts.push(
      `<svg x="${x}" y="${y}" width="${DOWNLOAD_CARD_W}" height="${DOWNLOAD_CARD_H}" viewBox="${left} ${top} ${drawing.worldW} ${drawing.worldH}" preserveAspectRatio="none">`,
    );
    parts.push(...drawingSvgElements(drawing));
    parts.push('</svg>');
  });
  parts.push('</svg>');
  return parts.join('');
}

export function paintDrawing(
  ctx: CanvasRenderingContext2D,
  drawing: DownloadDrawing,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (
    drawing.worldW <= 0 ||
    drawing.worldH <= 0 ||
    width <= 0 ||
    height <= 0
  ) {
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  ctx.translate(x, y);
  ctx.fillStyle = '#fbfaf6';
  ctx.fillRect(0, 0, width, height);
  const scaleX = width / drawing.worldW;
  const scaleY = height / drawing.worldH;
  ctx.transform(
    scaleX,
    0,
    0,
    scaleY,
    -drawing.cam.x * scaleX + width / 2,
    -drawing.cam.y * scaleY + height / 2,
  );
  const left = drawing.cam.x - drawing.worldW / 2;
  const right = drawing.cam.x + drawing.worldW / 2;
  const top = drawing.cam.y - drawing.worldH / 2;
  const bottom = drawing.cam.y + drawing.worldH / 2;
  for (const stroke of drawing.strokes) {
    if (stroke.points.length === 0) continue;
    const [minX, minY, maxX, maxY] = stroke.bbox;
    if (maxX < left || minX > right || maxY < top || minY > bottom) continue;
    drawStroke(ctx, stroke);
  }
  ctx.restore();
}

export function drawComicToCanvas(
  ctx: CanvasRenderingContext2D,
  drawings: DownloadDrawing[],
  scale = 1,
): void {
  const layout = comicLayout(drawings.length);
  if (layout.width <= 0 || layout.height <= 0) return;
  ctx.save();
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ebe7de';
  ctx.fillRect(0, 0, layout.width, layout.height);
  drawings.forEach((drawing, index) => {
    const x = (index % layout.cols) * (DOWNLOAD_CARD_W + COMIC_GAP);
    const y = Math.floor(index / layout.cols) * (DOWNLOAD_CARD_H + COMIC_GAP);
    paintDrawing(
      ctx,
      drawing,
      x,
      y,
      DOWNLOAD_CARD_W,
      DOWNLOAD_CARD_H,
    );
  });
  ctx.restore();
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(resolve, mime, mime === 'image/png' ? undefined : 0.92);
  });
}

function formatMime(format: Exclude<DownloadFormat, 'svg'>): string {
  if (format === 'jpg') return 'image/jpeg';
  if (format === 'webp') return 'image/webp';
  return 'image/png';
}

export async function createDrawingBlob(
  drawing: DownloadDrawing,
  format: DownloadFormat,
): Promise<Blob | null> {
  if (format === 'svg') {
    return new Blob([svgForDrawing(drawing)], {
      type: 'image/svg+xml;charset=utf-8',
    });
  }
  const canvas = document.createElement('canvas');
  canvas.width = DOWNLOAD_CARD_W * EXPORT_SCALE;
  canvas.height = DOWNLOAD_CARD_H * EXPORT_SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  paintDrawing(ctx, drawing, 0, 0, canvas.width, canvas.height);
  return canvasToBlob(canvas, formatMime(format));
}

export async function createComicBlob(
  drawings: DownloadDrawing[],
  format: DownloadFormat,
): Promise<Blob | null> {
  if (drawings.length === 0) return null;
  if (format === 'svg') {
    return new Blob([svgForComic(drawings)], {
      type: 'image/svg+xml;charset=utf-8',
    });
  }
  const layout = comicLayout(drawings.length);
  const scale = comicExportScale(drawings.length);
  const canvas = document.createElement('canvas');
  canvas.width = layout.width * scale;
  canvas.height = layout.height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  drawComicToCanvas(ctx, drawings, scale);
  return canvasToBlob(canvas, formatMime(format));
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export class DownloadModal {
  private overlay: HTMLDivElement;
  private card: HTMLDivElement;
  private preview: HTMLDivElement;
  private scopeSelect: HTMLSelectElement;
  private formatSelect: HTMLSelectElement;
  private drawingField: HTMLLabelElement;
  private drawingSelect: HTMLSelectElement;
  private errorEl: HTMLDivElement;
  private downloadBtn: HTMLButtonElement;
  private drawings: DownloadDrawing[] = [];
  private scope: DownloadScope = 'single';
  private format: DownloadFormat = 'png';
  private selectedIndex = 0;
  private gameTitle = '';
  private openFlag = false;
  private downloading = false;
  private previousFocus: Element | null = null;
  private onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.close();
  };

  constructor(root: HTMLElement) {
    this.overlay = el('div', 'modal-overlay download-modal-overlay');
    this.overlay.style.display = 'none';
    this.card = el('div', 'modal-card modal-card-download');
    this.card.tabIndex = -1;
    const head = el('div', 'modal-head');
    const title = el('h2', 'modal-title', 'Download');
    head.appendChild(title);
    const closeBtn = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);
    this.card.appendChild(head);

    const body = el('div', 'modal-body download-body');
    const controls = el('div', 'download-controls');

    const scopeField = el('label', 'download-field');
    scopeField.appendChild(el('span', 'download-label', 'What to download'));
    this.scopeSelect = el('select', 'select-input download-scope-select');
    const scopes: Array<[DownloadScope, string]> = [
      ['single', 'Single drawing'],
      ['all', 'All drawings (individual files)'],
      ['comic', 'Comic (one image)'],
    ];
    for (const [value, label] of scopes) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      this.scopeSelect.appendChild(option);
    }
    this.scopeSelect.addEventListener('change', () => {
      this.scope = this.scopeSelect.value as DownloadScope;
      this.updateControls();
      this.renderPreview();
    });
    scopeField.appendChild(this.scopeSelect);
    controls.appendChild(scopeField);

    const formatField = el('label', 'download-field');
    formatField.appendChild(el('span', 'download-label', 'Format'));
    this.formatSelect = el('select', 'select-input download-format-select');
    const formats: Array<[DownloadFormat, string]> = [
      ['png', 'PNG'],
      ['jpg', 'JPG'],
      ['webp', 'WebP'],
      ['svg', 'SVG'],
    ];
    for (const [value, label] of formats) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      this.formatSelect.appendChild(option);
    }
    this.formatSelect.addEventListener('change', () => {
      this.format = this.formatSelect.value as DownloadFormat;
    });
    formatField.appendChild(this.formatSelect);
    controls.appendChild(formatField);

    this.drawingField = el('label', 'download-field download-drawing-field');
    this.drawingField.appendChild(el('span', 'download-label', 'Drawing'));
    this.drawingSelect = el('select', 'select-input download-drawing-select');
    this.drawingSelect.addEventListener('change', () => {
      this.selectedIndex = Number(this.drawingSelect.value) || 0;
      this.renderPreview();
    });
    this.drawingField.appendChild(this.drawingSelect);
    controls.appendChild(this.drawingField);

    body.appendChild(controls);

    const previewSection = el('section', 'download-preview-section');
    previewSection.appendChild(el('h3', 'section-title', 'Preview'));
    this.preview = el('div', 'download-preview');
    previewSection.appendChild(this.preview);
    body.appendChild(previewSection);

    this.errorEl = el('div', 'inline-error');
    this.errorEl.style.display = 'none';
    body.appendChild(this.errorEl);

    const actions = el('div', 'row modal-actions download-actions');
    const cancelBtn = el('button', 'tool-btn', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => this.close());
    this.downloadBtn = el('button', 'tool-btn primary', 'Download');
    this.downloadBtn.type = 'button';
    this.downloadBtn.addEventListener('click', () => {
      void this.download();
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(this.downloadBtn);
    body.appendChild(actions);

    this.card.appendChild(body);
    this.overlay.appendChild(this.card);
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) this.close();
    });
    configureDialog(this.card, title, this.overlay);
    root.appendChild(this.overlay);
  }

  isOpen(): boolean {
    return this.openFlag;
  }

  open(drawings: DownloadDrawing[], options: DownloadOpenOptions): void {
    if (drawings.length === 0) return;
    if (this.openFlag) this.close();
    this.drawings = drawings;
    this.scope = options.scope;
    this.selectedIndex = Math.max(
      0,
      Math.min(drawings.length - 1, options.selectedIndex ?? 0),
    );
    this.gameTitle = options.title ?? 'outdraw';
    this.format = 'png';
    this.downloading = false;
    this.errorEl.style.display = 'none';
    this.errorEl.textContent = '';

    this.scopeSelect.value = this.scope;
    this.formatSelect.value = this.format;
    this.drawingSelect.innerHTML = '';
    const counts = new Map<string, number>();
    for (const drawing of drawings) {
      counts.set(drawing.username, (counts.get(drawing.username) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    drawings.forEach((drawing, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      const total = counts.get(drawing.username) ?? 1;
      if (total > 1) {
        const n = (seen.get(drawing.username) ?? 0) + 1;
        seen.set(drawing.username, n);
        option.textContent = `${drawing.username} (${n})`;
      } else {
        option.textContent = drawing.username;
      }
      this.drawingSelect.appendChild(option);
    });
    this.drawingSelect.value = String(this.selectedIndex);

    this.openFlag = true;
    this.downloadBtn.disabled = false;
    this.previousFocus = document.activeElement;
    this.overlay.style.display = '';
    window.addEventListener('keydown', this.onKey, true);
    this.updateControls();
    this.renderPreview();
    window.setTimeout(() => {
      if (this.openFlag) focusFirstIn(this.card);
    }, 0);
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.downloading = false;
    this.downloadBtn.disabled = false;
    window.removeEventListener('keydown', this.onKey, true);
    this.overlay.style.display = 'none';
    this.preview.innerHTML = '';
    this.errorEl.style.display = 'none';
    this.errorEl.textContent = '';
    restoreFocus(this.previousFocus);
    this.previousFocus = null;
  }

  destroy(): void {
    this.close();
    this.overlay.remove();
  }

  private updateControls(): void {
    this.drawingField.style.display = this.scope === 'single' ? '' : 'none';
    this.scopeSelect.value = this.scope;
    this.formatSelect.value = this.format;
    this.drawingSelect.value = String(this.selectedIndex);
  }

  private makePreviewCanvas(
    width: number,
    height: number,
    extraClass = '',
  ): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.className = `download-preview-canvas${extraClass ? ` ${extraClass}` : ''}`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    return { canvas, ctx };
  }

  private renderPreview(): void {
    this.preview.innerHTML = '';
    this.preview.classList.toggle(
      'download-preview-grid-mode',
      this.scope === 'all',
    );
    if (this.drawings.length === 0) return;

    if (this.scope === 'single') {
      const drawing =
        this.drawings[this.selectedIndex] ?? this.drawings[0];
      const wrap = el('div', 'download-preview-single');
      const made = this.makePreviewCanvas(
        DOWNLOAD_CARD_W,
        DOWNLOAD_CARD_H,
      );
      if (made) {
        paintDrawing(
          made.ctx,
          drawing,
          0,
          0,
          DOWNLOAD_CARD_W,
          DOWNLOAD_CARD_H,
        );
        wrap.appendChild(made.canvas);
      }
      wrap.appendChild(
        el('div', 'download-preview-caption', drawing.username),
      );
      this.preview.appendChild(wrap);
      return;
    }

    if (this.scope === 'all') {
      const grid = el('div', 'download-preview-grid');
      for (const drawing of this.drawings) {
        const item = el('div', 'download-preview-item');
        const made = this.makePreviewCanvas(240, 160);
        if (made) {
          paintDrawing(made.ctx, drawing, 0, 0, 240, 160);
          item.appendChild(made.canvas);
        }
        item.appendChild(
          el('div', 'download-preview-author', drawing.username),
        );
        grid.appendChild(item);
      }
      this.preview.appendChild(grid);
      return;
    }

    const layout = comicLayout(this.drawings.length);
    const made = this.makePreviewCanvas(layout.width, layout.height);
    if (made) {
      drawComicToCanvas(made.ctx, this.drawings, 1);
      made.canvas.classList.add('download-preview-comic');
      this.preview.appendChild(made.canvas);
    }
  }

  private async download(): Promise<void> {
    if (this.downloading || this.drawings.length === 0) return;
    this.downloading = true;
    this.downloadBtn.disabled = true;
    this.errorEl.style.display = 'none';
    this.errorEl.textContent = '';
    try {
      if (this.scope === 'single') {
        const drawing =
          this.drawings[this.selectedIndex] ?? this.drawings[0];
        const blob = await createDrawingBlob(drawing, this.format);
        if (!blob) throw new Error('empty_download');
        triggerDownload(blob, drawingFilename(drawing, this.format));
      } else if (this.scope === 'all') {
        for (let i = 0; i < this.drawings.length; i++) {
          const drawing = this.drawings[i];
          const blob = await createDrawingBlob(drawing, this.format);
          if (blob) {
            triggerDownload(blob, drawingFilename(drawing, this.format));
          }
          if (i < this.drawings.length - 1) await wait(140);
        }
      } else {
        const blob = await createComicBlob(this.drawings, this.format);
        if (!blob) throw new Error('empty_download');
        triggerDownload(blob, comicFilename(this.gameTitle, this.format));
      }
      this.close();
    } catch {
      if (this.openFlag) {
        this.errorEl.textContent = 'Unable to prepare the download. Try again.';
        this.errorEl.style.display = '';
        this.downloadBtn.disabled = false;
      }
    } finally {
      this.downloading = false;
    }
  }
}
