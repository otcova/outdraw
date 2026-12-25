import type { Action, Camera, GameMeta, Stroke } from '../types';
import {
  DOWNLOAD_CARD_H,
  DOWNLOAD_CARD_W,
  DownloadModal,
  paintDrawing,
  type DownloadDrawing,
} from './download';
import { makeIconButton, setIcon } from './icons';
import { copyText, el, playerUrl } from './utils';

export interface MuralCurrentView {
  camera: Camera;
  worldWidth: number;
  worldHeight: number;
}

const CARD_W = DOWNLOAD_CARD_W;
const CARD_H = DOWNLOAD_CARD_H;

interface MuralEntry extends DownloadDrawing {
  card: HTMLDivElement;
  media: HTMLDivElement;
  rendered: boolean;
}

export class MuralView {
  private root: HTMLElement;
  private overlay: HTMLDivElement;
  private title: HTMLHeadingElement;
  private shareNote: HTMLSpanElement;
  private shareBtn: HTMLButtonElement;
  private downloadBtn: HTMLButtonElement;
  private downloadModal: DownloadModal;
  private grid: HTMLDivElement;
  private isOpenFlag = false;
  private onCloseCallback: (() => void) | null = null;
  private shareUrl = '';
  private gameTitle = '';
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
    this.downloadBtn = makeIconButton(
      'download',
      'Download all drawings',
      18,
      'icon-btn mural-download-btn',
    );
    this.downloadBtn.addEventListener('click', () => {
      this.openDownloadAll();
    });
    actions.appendChild(this.downloadBtn);
    header.appendChild(actions);
    this.overlay.appendChild(header);

    this.grid = el('div', 'mural-grid');
    this.overlay.appendChild(this.grid);
    this.root.appendChild(this.overlay);
    this.downloadModal = new DownloadModal(this.root);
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

  openDownloadAll(): void {
    if (this.entries.length === 0) return;
    this.downloadModal.open(this.entries, {
      scope: 'all',
      selectedIndex: 0,
      title: this.gameTitle,
    });
  }

  show(
    meta: GameMeta,
    actions: Action[],
    currentView: MuralCurrentView,
    onSelectFrame: (frameIndex: number) => void,
    onClose?: () => void,
  ): void {
    this.downloadModal.close();
    this.teardownRender();
    this.isOpenFlag = true;
    this.gameTitle = meta.title;
    this.onCloseCallback = onClose ?? null;
    this.grid.innerHTML = '';
    this.title.textContent = `${meta.title} Mural`;
    this.shareUrl = meta.share_token ? playerUrl(meta.share_token) : '';
    this.shareBtn.style.display = this.shareUrl ? '' : 'none';
    this.downloadBtn.style.display = meta.frames.length > 0 ? '' : 'none';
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
        if (action.kind !== 1 && action.stroke) {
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
        username: frame.author_username,
        card,
        media,
        strokes: Array.from(visible.values()),
        cam,
        worldW,
        worldH,
        rendered: false,
      };

      const caption = el('div', 'mural-caption');
      const captionLeft = el('div', 'mural-caption-left');
      captionLeft.appendChild(
        el('span', 'mural-author', frame.author_username),
      );
      if (frame.is_open) {
        captionLeft.appendChild(
          el('span', 'badge mural-progress-badge', 'In progress'),
        );
      }
      caption.appendChild(captionLeft);
      const downloadBtn = makeIconButton(
        'download',
        'Download drawing',
        17,
        'icon-btn mural-card-download',
      );
      downloadBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.downloadModal.open(this.entries, {
          scope: 'single',
          selectedIndex: this.entries.indexOf(entry),
          title: this.gameTitle,
        });
      });
      caption.appendChild(downloadBtn);
      card.appendChild(caption);

      const select = () => {
        this.hide();
        onSelectFrame(frame.frame_index);
      };
      card.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('.mural-card-download')) return;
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
    paintDrawing(
      ctx,
      entry,
      0,
      0,
      this.sharedCanvas.width,
      this.sharedCanvas.height,
    );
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
    this.downloadModal.close();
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
