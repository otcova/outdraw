import { el } from './utils';

export interface PlaybackState {
  currentIndex: number;
  totalFrames: number;
  playing: boolean;
  isMural: boolean;
  disabled: boolean;
}

export interface PlaybackCallbacks {
  onPrev(): void;
  onNext(): void;
  onTogglePlay(): void;
  onToggleMural(): void;
}

export class PlaybackController {
  private root: HTMLElement;
  private callbacks: PlaybackCallbacks;
  private bar: HTMLDivElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private playBtn: HTMLButtonElement;
  private muralBtn: HTMLButtonElement;
  private label: HTMLSpanElement;

  constructor(root: HTMLElement, callbacks: PlaybackCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    this.bar = el('div', 'playback-bar');
    this.root.appendChild(this.bar);

    this.prevBtn = el('button', 'playback-btn', '‹ Prev');
    this.prevBtn.type = 'button';
    this.bar.appendChild(this.prevBtn);

    this.label = el('span', 'playback-label', 'Frame 0 / 0');
    this.bar.appendChild(this.label);

    this.nextBtn = el('button', 'playback-btn', 'Next ›');
    this.nextBtn.type = 'button';
    this.bar.appendChild(this.nextBtn);

    const sep = el('span', 'toolbar-sep');
    this.bar.appendChild(sep);

    this.playBtn = el('button', 'playback-btn', '▶ Play');
    this.playBtn.type = 'button';
    this.bar.appendChild(this.playBtn);

    const sep2 = el('span', 'toolbar-sep');
    this.bar.appendChild(sep2);

    this.muralBtn = el('button', 'playback-btn', 'Mural');
    this.muralBtn.type = 'button';
    this.bar.appendChild(this.muralBtn);

    this.prevBtn.addEventListener('click', () => this.callbacks.onPrev());
    this.nextBtn.addEventListener('click', () => this.callbacks.onNext());
    this.playBtn.addEventListener('click', () => this.callbacks.onTogglePlay());
    this.muralBtn.addEventListener('click', () => this.callbacks.onToggleMural());
  }

  update(state: PlaybackState): void {
    const total = state.totalFrames;
    if (total <= 0 || state.currentIndex < 0) {
      this.label.textContent = 'No frames yet';
    } else {
      this.label.textContent = `Frame ${state.currentIndex + 1} / ${total}`;
    }
    this.prevBtn.disabled = state.disabled || state.currentIndex <= 0 || total <= 0;
    this.nextBtn.disabled =
      state.disabled || state.currentIndex >= total - 1 || total <= 0;
    this.playBtn.disabled = state.disabled || total < 2;
    this.playBtn.textContent = state.playing ? '⏸ Pause' : '▶ Play';
    this.muralBtn.textContent = state.isMural ? 'Canvas' : 'Mural';
    this.muralBtn.disabled = state.disabled;
  }

  setVisible(visible: boolean): void {
    this.bar.style.display = visible ? '' : 'none';
    this.root.style.display = visible ? '' : 'none';
  }
}
