import type { Action, Camera, GameMeta, Stroke } from '../types';
import { drawStroke } from '../canvas/engine';
import { strokeHalfWidth } from '../binary';
import { makeIconButton, setIcon } from './icons';
import { copyText, el, playerUrl } from './utils';

export interface MuralCurrentView {
  camera: Camera;
  worldWidth: number;
  worldHeight: number;
}

const CARD_W = 480;
const CARD_H = 320;

interface MuralEntry {
  frameIndex: number;
  card: HTMLDivElement;
  media: HTMLDivElement;
  strokes: Stroke[];
  cam: Camera;
  worldW: number;
  worldH: number;
  rendered: boolean;
}

function rgbaCss(stroke: Stroke): string {
  const [r, g, b, a] = stroke.color;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

function svgForDrawing(entry: MuralEntry): string {
  const left = entry.cam.x - entry.worldW / 2;
  const top = entry.cam.y - entry.worldH / 2;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${left} ${top} ${entry.worldW} ${entry.worldH}" width="${CARD_W * 3}" height="${CARD_H * 3}">`,
    `<rect x="${left}" y="${top}" width="${entry.worldW}" height="${entry.worldH}" fill="#fbfaf6"/>`,
  ];
  const inCrop = (s: Stroke) =>
    s.bbox[2] >= left &&
    s.bbox[0] <= left + entry.worldW &&
    s.bbox[3] >= top &&
    s.bbox[1] <= top + entry.worldH;
  for (const stroke of entry.strokes) {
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
          (strokeHalfWidth(stroke, a.widthScale) +
            strokeHalfWidth(stroke, b.widthScale));
        parts.push(
          `<line x1="${a.x.toFixed(3)}" y1="${a.y.toFixed(3)}" x2="${b.x.toFixed(3)}" y2="${b.y.toFixed(3)}" stroke="${color}" stroke-width="${width.toFixed(2)}" stroke-linecap="round"/>`,
        );
      }
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export class MuralView {
  private root: HTMLElement;
  private overlay: HTMLDivElement;
  private title: HTMLHeadingElement;
  private shareNote: HTMLSpanElement;
  private shareBtn: HTMLButtonElement;
  private grid: HTMLDivElement;
  private isOpenFlag = false;
  private onCloseCallback: (() => void) | null = null;
  private shareUrl = '';
  private shareNoteTimer: number | null = null;
  private observer: IntersectionObserver | null = null;
  private renderToken = 0;
  private renderQueue: MuralEntry[] = [];
  private rafId = 0;
  private entries: MuralEntry[] = [];
  private blobUrls: string[] = [];
  private sharedCanvas: HTMLCanvasElement;
  private sharedCtx: CanvasRenderingContext2D | null;
  private dpr = 1;

  constructor(root: HTMLElement) {
    this.root = root;
    this.sharedCanvas = document.createElement('canvas');
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.sharedCanvas.width = Math.floor(CARD_W * this.dpr);
    this.sharedCanvas.height = Math.floor(CARD_H * this.dpr);
    this.sharedCtx = this.sharedCanvas.getContext('2d');

    this.overlay = el('div', 'mural-overlay');
    this.overlay.style.display = 'none';

    const header = el('header', 'mural-header');
    const backBtn = makeIconButton(
      'arrow-left',
      'Back to game',
      20,
      'icon-btn mural-back-btn',
    );
    backBtn.addEventListener('click', () => {
      const onClose = this.onCloseCallback;
      this.hide();
      onClose?.();
    });
    header.appendChild(backBtn);

    this.title = el('h2', 'mural-title', 'Mural');
    header.appendChild(this.title);

    const actions = el('div', 'mural-header-actions');
    this.shareNote = el('span', 'mural-share-note', '');
    this.shareNote.style.display = 'none';
    actions.appendChild(this.shareNote);
    this.shareBtn = makeIconButton(
      'link',
      'Copy spectator link',
      18,
      'icon-btn mural-share-btn',
    );
    this.shareBtn.addEventListener('click', () => {
      void this.copyShareLink();
    });
    actions.appendChild(this.shareBtn);
    header.appendChild(actions);
    this.overlay.appendChild(header);

    this.grid = el('div', 'mural-grid');
    this.overlay.appendChild(this.grid);
    this.root.appendChild(this.overlay);
  }

  isOpen(): boolean {
    return this.isOpenFlag;
  }

  private showShareNote(text: string): void {
    if (this.shareNoteTimer !== null) window.clearTimeout(this.shareNoteTimer);
    this.shareNote.textContent = text;
    this.shareNote.style.display = '';
    this.shareNoteTimer = window.setTimeout(() => {
      this.shareNoteTimer = null;
      this.shareNote.style.display = 'none';
    }, 1800);
  }

  private async copyShareLink(): Promise<void> {
    if (!this.shareUrl) return;
    const ok = await copyText(this.shareUrl);
    if (ok) {
      this.showShareNote('Link copied');
      setIcon(this.shareBtn, 'check', 18);
      this.shareBtn.title = 'Copied';
      window.setTimeout(() => {
        if (!this.shareBtn.isConnected) return;
        setIcon(this.shareBtn, 'link', 18);
        this.shareBtn.title = 'Copy spectator link';
      }, 1500);
    } else {
      this.showShareNote('Copy failed');
    }
  }

  show(
    meta: GameMeta,
    actions: Action[],
    currentView: MuralCurrentView,
    onSelectFrame: (frameIndex: number) => void,
    onClose?: () => void,
  ): void {
    this.teardownRender();
    this.isOpenFlag = true;
    this.onCloseCallback = onClose ?? null;
    this.grid.innerHTML = '';
    this.title.textContent = `${meta.title} Mural`;
    this.shareUrl = meta.share_token ? playerUrl(meta.share_token) : '';
    this.shareBtn.style.display = this.shareUrl ? '' : 'none';
    if (this.shareNoteTimer !== null) {
      window.clearTimeout(this.shareNoteTimer);
      this.shareNoteTimer = null;
    }
    this.shareNote.style.display = 'none';

    if (meta.frames.length === 0) {
      this.grid.appendChild(el('div', 'mural-empty', 'No drawings yet.'));
      this.overlay.style.display = '';
      return;
    }

    const token = this.renderToken;
    const visible = new Map<number, Stroke>();
    let cursor = 0;
    const lastActionSeq =
      actions.length > 0 ? actions[actions.length - 1].seq : -1;

    this.observer = new IntersectionObserver(
      (records) => {
        if (token !== this.renderToken) return;
        for (const record of records) {
          if (!record.isIntersecting) continue;
          const entry = this.entries.find((e) => e.card === record.target);
          if (entry && !entry.rendered) {
            this.observer?.unobserve(entry.card);
            this.renderQueue.push(entry);
          }
        }
        this.scheduleQueue();
      },
      { root: this.overlay, rootMargin: '300px' },
    );

    for (const frame of meta.frames) {
      const cutoff = frame.is_open ? lastActionSeq : frame.end_seq;
      while (cursor < actions.length && actions[cursor].seq <= cutoff) {
        const action = actions[cursor];
        if ((action.kind === 0 || action.kind === 2) && action.stroke) {
          visible.set(action.seq, { ...action.stroke, seq: action.seq });
        } else if (action.kind === 1 && action.targetSeq !== undefined) {
          visible.delete(action.targetSeq);
        }
        cursor++;
      }

      const card = el(
        'div',
        `mural-card${frame.is_open ? ' in-progress' : ''}`,
      );
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      const media = el('div', 'mural-media');
      media.style.aspectRatio = `${CARD_W} / ${CARD_H}`;
      media.appendChild(el('div', 'mural-skeleton'));
      card.appendChild(media);

      const cam = frame.is_open
        ? currentView.camera
        : {
            x: frame.cam_x,
            y: frame.cam_y,
            zoom: frame.cam_zoom > 0 ? frame.cam_zoom : 1,
          };
      let worldW: number;
      let worldH: number;
      if (frame.is_open) {
        worldW = currentView.worldWidth;
        worldH = currentView.worldHeight;
      } else if (frame.cam_w > 0 && frame.cam_h > 0) {
        worldW = frame.cam_w;
        worldH = frame.cam_h;
      } else {
        const zoom = cam.zoom > 0 ? cam.zoom : 1;
        worldW = 1146 / zoom;
        worldH = 764 / zoom;
      }

      const entry: MuralEntry = {
        frameIndex: frame.frame_index,
        card,
        media,
        strokes: Array.from(visible.values()),
        cam,
        worldW,
        worldH,
        rendered: false,
      };

      const caption = el('div', 'mural-caption');
      caption.appendChild(
        el('span', 'mural-frame-num', `Drawing ${frame.frame_index + 1}`),
      );
      caption.appendChild(el('span', 'mural-meta', frame.author_username));
      if (frame.is_open) {
        caption.appendChild(el('span', 'badge mural-progress-badge', 'In progress'));
      }
      const exportActions = el('div', 'mural-card-actions');
      const pngBtn = el('button', 'mural-export-btn', 'PNG');
      pngBtn.type = 'button';
      pngBtn.title = 'Download PNG';
      pngBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.exportPng(entry);
      });
      const svgBtn = el('button', 'mural-export-btn', 'SVG');
      svgBtn.type = 'button';
      svgBtn.title = 'Download SVG';
      svgBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.exportSvg(entry);
      });
      exportActions.appendChild(pngBtn);
      exportActions.appendChild(svgBtn);
      caption.appendChild(exportActions);
      card.appendChild(caption);

      const select = () => {
        this.hide();
        onSelectFrame(frame.frame_index);
      };
      card.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('.mural-card-actions')) return;
        select();
      });
      card.addEventListener('keydown', (e) => {
        if (e.target !== card) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          select();
        }
      });
      this.grid.appendChild(card);
      this.entries.push(entry);
      this.observer.observe(card);
    }
    this.overlay.style.display = '';
  }

  private scheduleQueue(): void {
    if (this.rafId || this.renderQueue.length === 0) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      const token = this.renderToken;
      const start = performance.now();
      while (this.renderQueue.length > 0 && performance.now() - start < 8) {
        const entry = this.renderQueue.shift();
        if (!entry) break;
        this.renderEntry(entry, token);
      }
      if (this.renderQueue.length > 0) this.scheduleQueue();
    });
  }

  private renderEntry(entry: MuralEntry, token: number): void {
    if (token !== this.renderToken || entry.rendered) return;
    const ctx = this.sharedCtx;
    if (!ctx || entry.worldW <= 0 || entry.worldH <= 0) return;
    this.drawEntryToCanvas(ctx, entry, this.sharedCanvas.width, this.sharedCanvas.height);
    entry.rendered = true;
    this.sharedCanvas.toBlob((blob) => {
      if (!blob || token !== this.renderToken || !this.isOpenFlag) return;
      const url = URL.createObjectURL(blob);
      this.blobUrls.push(url);
      const img = document.createElement('img');
      img.className = 'mural-image';
      img.alt = '';
      img.decoding = 'async';
      img.src = url;
      entry.media.innerHTML = '';
      entry.media.appendChild(img);
    }, 'image/png');
  }

  private drawEntryToCanvas(
    ctx: CanvasRenderingContext2D,
    entry: MuralEntry,
    width: number,
    height: number,
  ): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, width, height);
    const scaleX = width / entry.worldW;
    const scaleY = height / entry.worldH;
    ctx.setTransform(
      scaleX,
      0,
      0,
      scaleY,
      (-entry.cam.x * scaleX + width / 2),
      (-entry.cam.y * scaleY + height / 2),
    );
    const left = entry.cam.x - entry.worldW / 2;
    const right = entry.cam.x + entry.worldW / 2;
    const top = entry.cam.y - entry.worldH / 2;
    const bottom = entry.cam.y + entry.worldH / 2;
    for (const stroke of entry.strokes) {
      const [minX, minY, maxX, maxY] = stroke.bbox;
      if (maxX < left || minX > right || maxY < top || minY > bottom) continue;
      drawStroke(ctx, stroke);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private async exportPng(entry: MuralEntry): Promise<void> {
    if (entry.worldW <= 0 || entry.worldH <= 0) return;
    const canvas = document.createElement('canvas');
    const scale = 3;
    canvas.width = CARD_W * scale;
    canvas.height = CARD_H * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.drawEntryToCanvas(ctx, entry, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (blob) downloadBlob(blob, `outdraw-drawing-${entry.frameIndex + 1}.png`);
  }

  private exportSvg(entry: MuralEntry): void {
    if (entry.worldW <= 0 || entry.worldH <= 0) return;
    const svg = svgForDrawing(entry);
    downloadBlob(
      new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }),
      `outdraw-drawing-${entry.frameIndex + 1}.svg`,
    );
  }

  private teardownRender(): void {
    this.renderToken++;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.renderQueue = [];
    this.entries = [];
    this.observer?.disconnect();
    this.observer = null;
    for (const url of this.blobUrls) URL.revokeObjectURL(url);
    this.blobUrls = [];
  }

  hide(): void {
    this.isOpenFlag = false;
    this.overlay.style.display = 'none';
    this.teardownRender();
    this.grid.innerHTML = '';
    this.onCloseCallback = null;
    if (this.shareNoteTimer !== null) {
      window.clearTimeout(this.shareNoteTimer);
      this.shareNoteTimer = null;
    }
  }
}
