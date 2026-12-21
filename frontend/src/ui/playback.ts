import { makeIconButton } from './icons';
import { el } from './utils';

export interface PlaybackState {
  currentIndex: number;
  totalFrames: number;
  disabled: boolean;
}

export interface PlaybackCallbacks {
  onPrev(): void;
  onNext(): void;
}

export class PlaybackController {
  private root: HTMLElement;
  private callbacks: PlaybackCallbacks;
  private bar: HTMLDivElement;
  private prevBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private label: HTMLSpanElement;
  private prevShortcut = '';
  private nextShortcut = '';

  constructor(root: HTMLElement, callbacks: PlaybackCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    this.bar = el('div', 'playback-bar');
    this.root.appendChild(this.bar);

    this.prevBtn = makeIconButton(
      'chevron-left',
      'Previous drawing',
      20,
      'playback-btn icon-only',
    );
    this.bar.appendChild(this.prevBtn);

    this.label = el('span', 'playback-label', '0 / 0');
    this.bar.appendChild(this.label);

    this.nextBtn = makeIconButton(
      'chevron-right',
      'Next drawing',
      20,
      'playback-btn icon-only',
    );
    this.bar.appendChild(this.nextBtn);

    this.prevBtn.addEventListener('click', () => this.callbacks.onPrev());
    this.nextBtn.addEventListener('click', () => this.callbacks.onNext());
  }

  setCompact(compact: boolean): void {
    this.label.style.display = compact ? 'none' : '';
    this.nextBtn.style.display = compact ? 'none' : '';
  }

  setShortcutLabels(prev: string, next: string): void {
    this.prevShortcut = prev;
    this.nextShortcut = next;
    this.prevBtn.title = prev ? `Previous drawing (${prev})` : 'Previous drawing';
    this.nextBtn.title = next ? `Next drawing (${next})` : 'Next drawing';
  }

  update(state: PlaybackState): void {
    const total = state.totalFrames;
    if (total <= 0 || state.currentIndex < 0) {
      this.label.textContent = 'No drawings';
    } else {
      this.label.textContent = `${state.currentIndex + 1} / ${total}`;
    }
    this.prevBtn.disabled = state.disabled || state.currentIndex <= 0 || total <= 0;
    this.nextBtn.disabled =
      state.disabled || state.currentIndex >= total - 1 || total <= 0;
  }

  setVisible(visible: boolean): void {
    this.bar.style.display = visible ? '' : 'none';
    this.root.style.display = visible ? '' : 'none';
  }
}
