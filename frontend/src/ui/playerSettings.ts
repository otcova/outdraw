import { ApiClient, apiErrorMessage } from '../api';
import type { Me } from '../types';
import { makeIconButton, makeLabeledButton } from './icons';
import {
  buildShortcutEditor,
  type ShortcutEditorResult,
} from './shortcuts';
import { confirmDialog } from './confirm';
import {
  bindTextInputEscape,
  configureDialog,
  copyText,
  el,
  focusFirstIn,
  playerUrl,
  restoreFocus,
} from './utils';

export interface PlayerSettingsTarget {
  id: number;
  username: string;
}

export interface PlayerSettingsCallbacks {
  getMe(): Me;
  getSelfToken(): string;
  onSelfRenamed(): Promise<void>;
  onSelfNewToken(newToken: string): Promise<void>;
  onPlayerDataChanged(): Promise<void>;
  onLogout?(): void;
  onViewAs?(target: PlayerSettingsTarget): void;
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
  private createdLink: string | null = null;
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
    this.createdLink = null;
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
    this.createdLink = null;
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

  private render(): void {
    const target = this.target;
    if (!target) return;
    const readOnly = this.api.isViewingAs();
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
    if (readOnly) {
      usernameInput.readOnly = true;
      usernameInput.setAttribute('aria-readonly', 'true');
    } else {
      bindTextInputEscape(usernameInput);
    }
    const saveNameBtn = makeIconButton(
      'check',
      'Save username',
      16,
      'tool-btn icon-only',
    );
    saveNameBtn.type = 'submit';
    saveNameBtn.disabled = readOnly;
    usernameForm.appendChild(usernameInput);
    usernameForm.appendChild(saveNameBtn);
    if (!readOnly) {
      usernameForm.addEventListener('submit', (e) => {
        e.preventDefault();
        void this.saveUsername(usernameInput, saveNameBtn);
      });
    }
    profileSec.appendChild(usernameForm);
    this.body.appendChild(profileSec);

    const linkSec = el('section', 'modal-section');
    linkSec.appendChild(el('h3', 'section-title', 'Sign-in Link'));
    const actions = el('div', 'row link-actions');
    if (this.isSelf()) {
      const copyMyLinkBtn = makeLabeledButton(
        'copy',
        'Copy my sign-in link',
        'Copy my sign-in link',
        16,
        'tool-btn labeled primary',
      );
      copyMyLinkBtn.type = 'button';
      copyMyLinkBtn.disabled = readOnly;
      if (!readOnly) {
        copyMyLinkBtn.addEventListener('click', () => {
          void this.copySelfLink();
        });
      }
      actions.appendChild(copyMyLinkBtn);

      const createLinkBtn = makeLabeledButton(
        'refresh',
        'Create new link',
        'Create new link',
        16,
        'tool-btn labeled danger',
      );
      createLinkBtn.type = 'button';
      createLinkBtn.disabled = readOnly;
      if (!readOnly) {
        createLinkBtn.addEventListener('click', () => {
          void this.createNewLink(createLinkBtn);
        });
      }
      actions.appendChild(createLinkBtn);

      if (this.callbacks.onLogout) {
        const logoutBtn = makeLabeledButton(
          'user',
          'Forget this device',
          'Forget this device',
          16,
          'tool-btn labeled',
        );
        logoutBtn.type = 'button';
        logoutBtn.disabled = readOnly;
        if (!readOnly) {
          logoutBtn.addEventListener('click', () => {
            this.close();
            this.callbacks.onLogout?.();
          });
        }
        actions.appendChild(logoutBtn);
      }
    } else {
      if (this.callbacks.onViewAs) {
        const viewAsBtn = makeLabeledButton(
          'user',
          `View as ${target.username}`,
          `View as ${target.username}`,
          16,
          'tool-btn labeled',
        );
        viewAsBtn.type = 'button';
        viewAsBtn.disabled = readOnly;
        if (!readOnly) {
          viewAsBtn.addEventListener('click', () => {
            const viewed = { ...target };
            this.close();
            this.callbacks.onViewAs?.(viewed);
          });
        }
        actions.appendChild(viewAsBtn);
      }

      const createLinkBtn = makeLabeledButton(
        'refresh',
        'Create new link',
        'Create new link',
        16,
        'tool-btn labeled danger',
      );
      createLinkBtn.type = 'button';
      createLinkBtn.disabled = readOnly;
      if (!readOnly) {
        createLinkBtn.addEventListener('click', () => {
          void this.createNewLink(createLinkBtn);
        });
      }
      actions.appendChild(createLinkBtn);

      if (this.createdLink) {
        const copyLink = this.createdLink;
        const copyBtn = makeLabeledButton(
          'copy',
          'Copy link',
          'Copy link',
          16,
          'tool-btn labeled primary',
        );
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          const ok = await copyText(copyLink);
          if (!ok) {
            this.notice = 'Copy failed. Check clipboard permissions and try again.';
            if (this.openFlag) this.render();
          }
        });
        actions.appendChild(copyBtn);
      }
    }
    linkSec.appendChild(actions);
    this.body.appendChild(linkSec);

    const shortcutsSec = el('section', 'modal-section');
    shortcutsSec.appendChild(el('h3', 'section-title', 'Keyboard Shortcuts'));
    this.shortcutEditor = buildShortcutEditor(target.id);
    if (readOnly) {
      this.shortcutEditor.element
        .querySelectorAll<HTMLButtonElement>('button')
        .forEach((btn) => {
          btn.disabled = true;
        });
    }
    shortcutsSec.appendChild(this.shortcutEditor.element);
    this.body.appendChild(shortcutsSec);
  }

  private async copySelfLink(): Promise<void> {
    if (this.api.isViewingAs()) return;
    const ok = await copyText(playerUrl(this.callbacks.getSelfToken()));
    if (!ok) {
      this.notice = 'Copy failed. Check clipboard permissions and try again.';
      if (this.openFlag) this.render();
    }
  }

  private async saveUsername(
    input: HTMLInputElement,
    btn: HTMLButtonElement,
  ): Promise<void> {
    if (this.api.isViewingAs()) return;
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

  private async createNewLink(btn: HTMLButtonElement): Promise<void> {
    if (this.api.isViewingAs()) return;
    const target = this.target;
    if (!target) return;
    if (
      !(await confirmDialog({
        title: 'Create new link',
        message: `Create a new sign-in link for ${target.username}? Your previous link will stop working.`,
        confirmLabel: 'Create New Link',
        danger: true,
      }))
    ) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await this.api.newToken(target.id);
      this.notice = null;
      if (this.isSelf()) {
        await this.callbacks.onSelfNewToken(res.secret_token);
      } else {
        this.createdLink = playerUrl(res.secret_token);
        await this.callbacks.onPlayerDataChanged();
      }
      if (this.openFlag) this.render();
    } catch (err) {
      this.notice = errorMessage(err);
      if (this.openFlag) this.render();
    }
  }
}
