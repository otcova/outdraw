import { ApiClient, apiErrorMessage } from '../api';
import type { Me } from '../types';
import { makeIconButton, setIcon } from './icons';
import {
  buildShortcutEditor,
  type ShortcutEditorResult,
} from './shortcuts';
import { confirmDialog } from './confirm';
import { bindTextInputEscape, configureDialog, copyText, el, focusFirstIn, playerUrl, restoreFocus } from './utils';

export interface PlayerSettingsTarget {
  id: number;
  username: string;
  secret_token?: string;
}

export interface PlayerSettingsCallbacks {
  getMe(): Me;
  getSelfToken(): string;
  onSelfRenamed(): Promise<void>;
  onSelfTokenRotated(newToken: string): Promise<void>;
  onPlayerDataChanged(): Promise<void>;
}

function errorMessage(err: unknown): string {
  return apiErrorMessage(err);
}

export class PlayerSettingsModal {
  private api: ApiClient;
  private callbacks: PlayerSettingsCallbacks;
  private overlay: HTMLDivElement;
  private body: HTMLDivElement;
  private openFlag = false;
  private target: PlayerSettingsTarget | null = null;
  private notice: string | null = null;
  private shortcutEditor: ShortcutEditorResult | null = null;
  private card: HTMLDivElement;
  private previousFocus: Element | null = null;
  private onWindowKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.openFlag) this.close();
  };

  constructor(
    root: HTMLElement,
    api: ApiClient,
    callbacks: PlayerSettingsCallbacks,
  ) {
    this.api = api;
    this.callbacks = callbacks;

    this.overlay = el('div', 'modal-overlay');
    this.overlay.style.display = 'none';
    const card = el('div', 'modal-card');
    card.tabIndex = -1;
    this.card = card;
    const head = el('div', 'modal-head');
    const title = el('h2', 'modal-title', 'Player Settings');
    head.appendChild(title);
    const closeBtn = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);
    card.appendChild(head);

    this.body = el('div', 'modal-body');
    card.appendChild(this.body);
    this.overlay.appendChild(card);
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) this.close();
    });
    root.appendChild(this.overlay);
    configureDialog(card, title, this.overlay);
    window.addEventListener('keydown', this.onWindowKey);
  }

  open(target: PlayerSettingsTarget): void {
    this.previousFocus = document.activeElement;
    this.target = { ...target };
    this.notice = null;
    this.openFlag = true;
    this.overlay.style.display = '';
    this.render();
    window.setTimeout(() => {
      if (this.openFlag) focusFirstIn(this.card);
    }, 0);
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.shortcutEditor?.destroy();
    this.shortcutEditor = null;
    this.overlay.style.display = 'none';
    restoreFocus(this.previousFocus);
    this.previousFocus = null;
  }

  isOpen(): boolean {
    return this.openFlag;
  }

  destroy(): void {
    this.close();
    window.removeEventListener('keydown', this.onWindowKey);
    this.overlay.remove();
  }

  private isSelf(): boolean {
    return this.target?.id === this.callbacks.getMe().id;
  }

  private secretLink(): string {
    const target = this.target;
    if (!target) return '';
    if (this.isSelf()) return playerUrl(this.callbacks.getSelfToken());
    return target.secret_token ? playerUrl(target.secret_token) : '';
  }

  private flashCopyButton(btn: HTMLButtonElement, title: string): void {
    setIcon(btn, 'check', 16);
    btn.title = 'Copied';
    window.setTimeout(() => {
      if (btn.isConnected) {
        setIcon(btn, 'copy', 16);
        btn.title = title;
      }
    }, 1500);
  }

  private render(): void {
    const target = this.target;
    if (!target) return;
    this.shortcutEditor?.destroy();
    this.shortcutEditor = null;
    this.body.innerHTML = '';

    if (this.notice) {
      this.body.appendChild(el('div', 'notice notice-error', this.notice));
    }

    const profileSec = el('section', 'modal-section');
    profileSec.appendChild(el('h3', 'section-title', 'Username'));
    const usernameForm = el('form', 'row');
    const usernameInput = el('input', 'text-input');
    usernameInput.type = 'text';
    usernameInput.value = target.username;
    usernameInput.maxLength = 64;
    bindTextInputEscape(usernameInput);
    const saveNameBtn = makeIconButton(
      'check',
      'Save username',
      16,
      'tool-btn icon-only',
    );
    saveNameBtn.type = 'submit';
    usernameForm.appendChild(usernameInput);
    usernameForm.appendChild(saveNameBtn);
    usernameForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.saveUsername(usernameInput, saveNameBtn);
    });
    profileSec.appendChild(usernameForm);
    this.body.appendChild(profileSec);

    const linkSec = el('section', 'modal-section');
    linkSec.appendChild(el('h3', 'section-title', 'Secret Link'));
    const link = this.secretLink();
    const linkRow = el('div', 'row');
    const linkInput = el('input', 'text-input link-input');
    linkInput.type = 'text';
    linkInput.readOnly = true;
    linkInput.value = link;
    bindTextInputEscape(linkInput);
    const copyBtn = makeIconButton(
      'copy',
      'Copy secret link',
      16,
      'tool-btn icon-only small',
    );
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(link);
      if (ok) this.flashCopyButton(copyBtn, 'Copy secret link');
      else {
        this.notice = 'Copy failed. Select the link manually.';
        this.render();
      }
    });
    const rotateBtn = makeIconButton(
      'key',
      'Generate a new secret link',
      16,
      'tool-btn icon-only small danger',
    );
    rotateBtn.addEventListener('click', () => {
      void this.rotateToken(rotateBtn);
    });
    linkRow.appendChild(linkInput);
    linkRow.appendChild(copyBtn);
    linkRow.appendChild(rotateBtn);
    linkSec.appendChild(linkRow);
    this.body.appendChild(linkSec);

    const shortcutsSec = el('section', 'modal-section');
    shortcutsSec.appendChild(el('h3', 'section-title', 'Keyboard Shortcuts'));
    this.shortcutEditor = buildShortcutEditor(target.id);
    shortcutsSec.appendChild(this.shortcutEditor.element);
    this.body.appendChild(shortcutsSec);
  }

  private async saveUsername(
    input: HTMLInputElement,
    btn: HTMLButtonElement,
  ): Promise<void> {
    const target = this.target;
    if (!target) return;
    const username = input.value.trim();
    if (!username) {
      this.notice = 'Username cannot be empty.';
      this.render();
      return;
    }
    if (username === target.username) return;
    btn.disabled = true;
    try {
      const updated = await this.api.patchPlayer(target.id, username);
      target.username = updated.username;
      this.notice = null;
      if (this.isSelf()) await this.callbacks.onSelfRenamed();
      else await this.callbacks.onPlayerDataChanged();
      if (this.openFlag) this.render();
    } catch (err) {
      this.notice = errorMessage(err);
      if (this.openFlag) this.render();
    }
  }

  private async rotateToken(btn: HTMLButtonElement): Promise<void> {
    const target = this.target;
    if (!target) return;
    if (
      !(await confirmDialog({
        title: 'Generate new secret link',
        message: `Generate a new secret link for ${target.username}? The old link will stop working.`,
        confirmLabel: 'Generate New Link',
        danger: true,
      }))
    ) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await this.api.rotateToken(target.id);
      this.notice = null;
      if (this.isSelf()) {
        await this.callbacks.onSelfTokenRotated(res.secret_token);
      } else {
        target.secret_token = res.secret_token;
        await this.callbacks.onPlayerDataChanged();
      }
      if (this.openFlag) this.render();
    } catch (err) {
      this.notice = errorMessage(err);
      if (this.openFlag) this.render();
    }
  }
}
