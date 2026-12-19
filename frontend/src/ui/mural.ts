import type { Action, GameMeta, Stroke } from '../types';
import { drawStroke } from '../canvas/engine';
import { el, formatRelativeTime } from './utils';

export class MuralView {
  private root: HTMLElement;
  private overlay: HTMLDivElement;
  private grid: HTMLDivElement;
  private subtitle: HTMLDivElement;
  private isOpenFlag = false;
  private onCloseCallback: (() => void) | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.overlay = el('div', 'mural-overlay');
    this.overlay.style.display = 'none';

    const header = el('div', 'mural-header');
    const titleWrap = el('div');
    titleWrap.appendChild(el('h2', 'mural-title', 'Mural / Comic View'));
    this.subtitle = el('div', 'mural-subtitle', 'Finalized frames');
    titleWrap.appendChild(this.subtitle);
    header.appendChild(titleWrap);

    const closeBtn = el('button', 'tool-btn', 'Close Mural');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => {
      this.hide();
      this.onCloseCallback?.();
    });
    header.appendChild(closeBtn);
    this.overlay.appendChild(header);

    this.grid = el('div', 'mural-grid');
    this.overlay.appendChild(this.grid);
    this.root.appendChild(this.overlay);
  }

  isOpen(): boolean {
    return this.isOpenFlag;
  }

  show(
    meta: GameMeta,
    actions: Action[],
    onSelectFrame: (frameIndex: number) => void,
    onClose?: () => void,
  ): void {
    this.isOpenFlag = true;
    this.onCloseCallback = onClose ?? null;
    this.grid.innerHTML = '';

    const finalized = meta.frames.filter((f) => !f.is_open);
    this.subtitle.textContent =
      finalized.length > 0
        ? `${finalized.length} finished frame${finalized.length === 1 ? '' : 's'}`
        : 'No finished frames yet';

    if (finalized.length === 0) {
      this.grid.appendChild(
        el(
          'div',
          'mural-empty',
          'No finished frames yet — finish a drawing to see it in the comic history.',
        ),
      );
    } else {
      const cardW = 480;
      const cardH = 320;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const buffer = document.createElement('canvas');
      buffer.width = Math.floor(cardW * dpr);
      buffer.height = Math.floor(cardH * dpr);
      const bufferCtx = buffer.getContext('2d');
      // Reference viewport in world units at zoom 1, fitted inside the card so
      // thumbnails preserve the frame's saved camera composition without clipping.
      const refW = 1050;
      const refH = 650;
      const pad = 20;

      const visible = new Map<number, Stroke>();
      let cursor = 0;

      for (const frame of meta.frames) {
        while (cursor < actions.length && cursor <= frame.end_seq) {
          const action = actions[cursor];
          if (action.kind === 0 && action.stroke) {
            visible.set(action.seq, { ...action.stroke, seq: action.seq });
          } else if (action.kind === 1 && action.targetSeq !== undefined) {
            visible.delete(action.targetSeq);
          }
          cursor++;
        }
        if (frame.is_open) continue;

        const card = el('button', 'mural-card');
        card.type = 'button';
        const canvas = document.createElement('canvas');
        canvas.className = 'mural-canvas';
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        canvas.style.aspectRatio = `${cardW} / ${cardH}`;

        if (bufferCtx) {
          bufferCtx.setTransform(1, 0, 0, 1, 0, 0);
          bufferCtx.fillStyle = '#fbfaf6';
          bufferCtx.fillRect(0, 0, buffer.width, buffer.height);
          const zoom = frame.cam_zoom > 0 ? frame.cam_zoom : 1;
          const scale =
            Math.min((cardW - pad * 2) / refW, (cardH - pad * 2) / refH) *
            zoom;
          bufferCtx.setTransform(
            scale * dpr,
            0,
            0,
            scale * dpr,
            (-frame.cam_x * scale + cardW / 2) * dpr,
            (-frame.cam_y * scale + cardH / 2) * dpr,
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
          el('span', 'mural-frame-num', `Frame ${frame.frame_index + 1}`),
        );
        caption.appendChild(
          el(
            'span',
            'mural-meta',
            `${frame.author_username} · ${formatRelativeTime(frame.updated_at)}`,
          ),
        );
        card.appendChild(caption);

        card.addEventListener('click', () => {
          this.hide();
          onSelectFrame(frame.frame_index);
        });
        this.grid.appendChild(card);
      }
    }
    this.overlay.style.display = '';
  }

  hide(): void {
    this.isOpenFlag = false;
    this.overlay.style.display = 'none';
    this.grid.innerHTML = '';
    this.onCloseCallback = null;
  }
}
