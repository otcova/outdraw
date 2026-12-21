import type { Action, Camera, GameMeta, Stroke } from '../types';
import { drawStroke } from '../canvas/engine';
import { makeIconButton, setIcon } from './icons';
import { copyText, el, playerUrl } from './utils';

export interface MuralCurrentView {
  camera: Camera;
  worldWidth: number;
  worldHeight: number;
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

  constructor(root: HTMLElement) {
    this.root = root;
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

    const cardW = 480;
    const cardH = 320;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const buffer = document.createElement('canvas');
    buffer.width = Math.floor(cardW * dpr);
    buffer.height = Math.floor(cardH * dpr);
    const bufferCtx = buffer.getContext('2d');

    const visible = new Map<number, Stroke>();
    let cursor = 0;

    for (const frame of meta.frames) {
      const cutoff = frame.is_open ? actions.length - 1 : frame.end_seq;
      while (
        cursor < actions.length &&
        actions[cursor].seq <= cutoff
      ) {
        const action = actions[cursor];
        if (action.kind === 0 && action.stroke) {
          visible.set(action.seq, { ...action.stroke, seq: action.seq });
        } else if (action.kind === 1 && action.targetSeq !== undefined) {
          visible.delete(action.targetSeq);
        }
        cursor++;
      }

      const card = el(
        'button',
        `mural-card${frame.is_open ? ' in-progress' : ''}`,
      );
      card.type = 'button';
      const canvas = document.createElement('canvas');
      canvas.className = 'mural-canvas';
      canvas.width = buffer.width;
      canvas.height = buffer.height;
      canvas.style.aspectRatio = `${cardW} / ${cardH}`;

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
        // Legacy frames saved before the exact crop was stored.
        const zoom = cam.zoom > 0 ? cam.zoom : 1;
        worldW = 1146 / zoom;
        worldH = 764 / zoom;
      }

      if (bufferCtx && worldW > 0 && worldH > 0) {
        bufferCtx.setTransform(1, 0, 0, 1, 0, 0);
        bufferCtx.fillStyle = '#fbfaf6';
        bufferCtx.fillRect(0, 0, buffer.width, buffer.height);
        const scaleX = cardW / worldW;
        const scaleY = cardH / worldH;
        bufferCtx.setTransform(
          scaleX * dpr,
          0,
          0,
          scaleY * dpr,
          (-cam.x * scaleX + cardW / 2) * dpr,
          (-cam.y * scaleY + cardH / 2) * dpr,
        );
        for (const stroke of visible.values()) {
          drawStroke(bufferCtx, stroke);
        }
        bufferCtx.setTransform(1, 0, 0, 1, 0, 0);
        const cardCtx = canvas.getContext('2d');
        if (cardCtx) {
          cardCtx.clearRect(0, 0, canvas.width, canvas.height);
          cardCtx.drawImage(buffer, 0, 0);
        }
      }
      card.appendChild(canvas);

      const caption = el('div', 'mural-caption');
      caption.appendChild(
        el('span', 'mural-frame-num', `Drawing ${frame.frame_index + 1}`),
      );
      caption.appendChild(el('span', 'mural-meta', frame.author_username));
      if (frame.is_open) {
        caption.appendChild(el('span', 'badge mural-progress-badge', 'In progress'));
      }
      card.appendChild(caption);

      card.addEventListener('click', () => {
        this.hide();
        onSelectFrame(frame.frame_index);
      });
      this.grid.appendChild(card);
    }
    this.overlay.style.display = '';
  }

  hide(): void {
    this.isOpenFlag = false;
    this.overlay.style.display = 'none';
    this.grid.innerHTML = '';
    this.onCloseCallback = null;
    if (this.shareNoteTimer !== null) {
      window.clearTimeout(this.shareNoteTimer);
      this.shareNoteTimer = null;
    }
  }
}
