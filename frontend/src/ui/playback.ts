import { makeIconButton } from './icons';
import { el } from './utils';

export interface PlaybackState {
  currentIndex: number;
  totalFrames: number;
  isMural: boolean;
  disabled: boolean;
}

export interface PlaybackCallbacks {
  onPrev(): void;
  onNext(): void;
  onToggleMural(): void;
}

export class PlaybackController {
  private root: HTMLElement;
  private callbacks: PlaybackCallbacks;
  private bar: HTMLDivElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private muralBtn: HTMLButtonElement;
  private label: HTMLSpanElement;

  constructor(root: HTMLElement, callbacks: PlaybackCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    this.bar = el('div', 'playback-bar');
    this.root.appendChild(this.bar);

    this.prevBtn = makeIconButton(
      'chevron-left',
      'Previous frame (←)',
      20,
      'playback-btn icon-only',
    );
    this.bar.appendChild(this.prevBtn);

    this.label = el('span', 'playback-label', 'Frame 0 / 0');
    this.bar.appendChild(this.label);

    this.nextBtn = makeIconButton(
      'chevron-right',
      'Next frame (→)',
      20,
      'playback-btn icon-only',
    );
    this.bar.appendChild(this.nextBtn);

    const sep = el('span', 'toolbar-sep');
    this.bar.appendChild(sep);

    this.muralBtn = makeIconButton(
      'layout',
      'Mural view',
      18,
      'playback-btn icon-only',
    );
    this.bar.appendChild(this.muralBtn);

    this.prevBtn.addEventListener('click', () => this.callbacks.onPrev());
    this.nextBtn.addEventListener('click', () => this.callbacks.onNext());
    this.muralBtn.addEventListener('click', () => this.callbacks.onToggleMural());
  }

  update(state: PlaybackState): void {
    const total = state.totalFrames;
    if (total <= 0 || state.currentIndex < 0) {
      this.label.textContent = 'No frames';
    } else {
      this.label.textContent = `${state.currentIndex + 1} / ${total}`;
    }
    this.prevBtn.disabled = state.disabled || state.currentIndex <= 0 || total <= 0;
    this.nextBtn.disabled =
      state.disabled || state.currentIndex >= total - 1 || total <= 0;
    this.muralBtn.disabled = state.disabled;
    this.muralBtn.title = state.isMural ? 'Close mural' : 'Mural view';
    this.muralBtn.setAttribute(
      'aria-label',
      state.isMural ? 'Close mural' : 'Mural view',
    );
  }

  setVisible(visible: boolean): void {
    this.bar.style.display = visible ? '' : 'none';
    this.root.style.display = visible ? '' : 'none';
  }
}
