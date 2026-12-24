import { ApiClient, ApiError, apiErrorMessage } from '../api';
import type { GameMeta, Me } from '../types';
import { makeIconButton, makeLabeledButton, setIcon } from './icons';
import {
  buildShortcutEditor,
  type ShortcutEditorResult,
} from './shortcuts';
import { confirmDialog } from './confirm';
import { bindTextInputEscape, configureDialog, copyText, el, focusFirstIn, playerUrl, restoreFocus } from './utils';

export interface SettingsCallbacks {
  refreshMeta(): Promise<GameMeta | null>;
  onDeleted(): void;
  onTitleUpdated?(title: string): void;
  onShortcutsChanged?(): void;
}

interface Notice {
  text: string;
  tone: 'ok' | 'error' | 'info';
}

function errorMessage(err: unknown): string {
  return apiErrorMessage(err);
}

export class SettingsModal {
  private overlay: HTMLDivElement;
  private body: HTMLDivElement;
  private transferOverlay: HTMLDivElement;
  private api: ApiClient;
  private callbacks: SettingsCallbacks;
  private gameId = 0;
  private meta: GameMeta | null = null;
  private me: Me | null = null;
  private openFlag = false;
  private notice: Notice | null = null;
  private pendingCreate: { username: string; role: 'painter' | 'spectator' } | null = null;
  private createdInviteLink: string | null = null;
  private createdLinks = new Map<number, string>();
  private shortcutEditor: ShortcutEditorResult | null = null;
  private titleInput: HTMLInputElement | null = null;
  private card: HTMLDivElement;
  private previousFocus: Element | null = null;
  private titleSaveTimer: number | null = null;
  private titleSaving = false;
  private pendingTitleSave: string | null = null;
  private titleEscapeSync: (() => void) | null = null;
  private onWindowKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (this.transferOverlay.style.display !== 'none') {
      this.closeTransferModal();
    } else if (this.openFlag) {
      this.close();
    }
  };

  constructor(root: HTMLElement, api: ApiClient, callbacks: SettingsCallbacks) {
    this.api = api;
    this.callbacks = callbacks;

    this.overlay = el('div', 'modal-overlay');
    this.overlay.style.display = 'none';
    const card = el('div', 'modal-card');
    card.tabIndex = -1;
    this.card = card;
    const head = el('div', 'modal-head');
    const title = el('h2', 'modal-title', 'Game Settings');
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

    this.transferOverlay = el('div', 'modal-overlay');
    this.transferOverlay.style.display = 'none';
    this.transferOverlay.addEventListener('click', (e) => {
      if (e.target === this.transferOverlay) this.closeTransferModal();
    });

    window.addEventListener('keydown', this.onWindowKey);
    configureDialog(card, title, this.overlay);
    root.appendChild(this.overlay);
    root.appendChild(this.transferOverlay);
  }

  open(gameId: number, meta: GameMeta, me: Me): void {
    this.gameId = gameId;
    this.meta = meta;
    this.me = me;
    this.openFlag = true;
    this.notice = null;
    this.pendingCreate = null;
    this.createdInviteLink = null;
    this.previousFocus = document.activeElement;
    this.overlay.style.display = '';
    this.render();
    window.setTimeout(() => {
      if (this.openFlag) focusFirstIn(this.card);
    }, 0);
  }

  close(): void {
    if (!this.openFlag) return;
    this.flushTitleEdit();
    this.openFlag = false;
    this.clearTitleSaveTimer();
    this.titleInput = null;
    this.titleEscapeSync = null;
    this.closeTransferModal();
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
    this.clearTitleSaveTimer();
    window.removeEventListener('keydown', this.onWindowKey);
    this.overlay.remove();
    this.transferOverlay.remove();
  }

  private async refresh(): Promise<void> {
    const fresh = await this.callbacks.refreshMeta();
    if (fresh) this.meta = fresh;
    this.render();
  }

  private render(): void {
    const meta = this.meta;
    const me = this.me;
    if (!meta || !me) return;
    const canHost = meta.is_host || me.is_root;
    const readOnly = this.api.isViewingAs();
    this.card.classList.toggle('is-readonly', readOnly);
    this.shortcutEditor?.destroy();
    this.shortcutEditor = null;
    this.clearTitleSaveTimer();
    this.titleInput = null;
    this.titleEscapeSync = null;
    this.body.innerHTML = '';

    if (this.notice) {
      this.body.appendChild(
        el('div', `notice notice-${this.notice.tone}`, this.notice.text),
      );
    }

    // Game title.
    const titleSec = el('section', 'modal-section');
    titleSec.appendChild(el('h3', 'section-title', 'Game Title'));
    if (canHost) {
      const row = el('div', 'row');
      const titleInput = el('input', 'text-input');
      titleInput.type = 'text';
      titleInput.value = meta.title;
      titleInput.maxLength = 100;
      if (readOnly) {
        titleInput.readOnly = true;
        titleInput.setAttribute('aria-readonly', 'true');
      } else {
        this.titleEscapeSync = bindTextInputEscape(titleInput).syncBaseline;
        titleInput.addEventListener('input', () => {
          this.scheduleTitleSave(titleInput.value);
        });
        titleInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            this.clearTitleSaveTimer();
            titleInput.blur();
          }
        });
        titleInput.addEventListener('blur', () => {
          this.clearTitleSaveTimer();
          if (!this.meta) return;
          const trimmed = titleInput.value.trim();
          if (!trimmed) {
            titleInput.value = this.meta.title;
            return;
          }
          if (trimmed !== this.meta.title) void this.saveTitle(trimmed);
        });
        this.titleInput = titleInput;
      }
      row.appendChild(titleInput);
      titleSec.appendChild(row);
    } else {
      titleSec.appendChild(el('div', 'settings-readonly-value', meta.title));
    }
    this.body.appendChild(titleSec);

    // Generic spectator link.
    const shareSec = el('section', 'modal-section spectator-link-section');
    shareSec.appendChild(el('h3', 'section-title', 'Spectator Link'));
    const shareUrl = playerUrl(meta.share_token);
    const shareRow = el('div', 'row link-actions');
    const shareCopyBtn = makeLabeledButton(
      'copy',
      'Copy spectator link',
      'Copy spectator link',
      16,
      'tool-btn labeled primary',
    );
    shareCopyBtn.type = 'button';
    shareCopyBtn.addEventListener('click', async () => {
      const ok = await copyText(shareUrl);
      if (ok) this.flashLabeledCopyButton(shareCopyBtn, 'Copy spectator link');
      else this.showCopyError();
    });
    shareRow.appendChild(shareCopyBtn);
    if (canHost) {
      const newShareLinkBtn = makeLabeledButton(
        'refresh',
        'Create new spectator link',
        'Create new spectator link',
        16,
        'tool-btn labeled danger',
      );
      newShareLinkBtn.type = 'button';
      newShareLinkBtn.disabled = readOnly;
      if (!readOnly) {
        newShareLinkBtn.addEventListener('click', () => {
          void this.createNewShareLink(newShareLinkBtn);
        });
      }
      shareRow.appendChild(newShareLinkBtn);
    }
    shareSec.appendChild(shareRow);
    this.body.appendChild(shareSec);

    // Members: the invite form is the last item in the members list.
    const membersSec = el('section', 'modal-section members-section');
    membersSec.appendChild(el('h3', 'section-title', 'Members'));
    const memberList = el('div', 'member-list');
    for (let memberIndex = 0; memberIndex < meta.members.length; memberIndex++) {
      const member = meta.members[memberIndex];
      const row = el('div', 'member-row');
      if (memberIndex === meta.members.length - 1) {
        row.classList.add('member-row-last');
      }
      const info = el('div', 'member-info');
      info.appendChild(el('span', 'member-name', member.username));
      if (member.is_host) info.appendChild(el('span', 'badge host-badge', 'Host'));
      if (member.status === 'invited') {
        info.appendChild(el('span', 'badge invited-badge', 'Invited'));
      }
      row.appendChild(info);

      if (canHost) {
        const controls = el('div', 'row');
        const roleSelect = el('select', 'select-input role-select');
        roleSelect.innerHTML =
          '<option value="painter">Painter</option><option value="spectator">Spectator</option>';
        roleSelect.value = member.role;
        roleSelect.disabled = readOnly;
        if (!readOnly) {
          roleSelect.addEventListener('change', () => {
            void this.doInvite(
              member.username,
              roleSelect.value as 'painter' | 'spectator',
              false,
              true,
            );
          });
        }
        controls.appendChild(roleSelect);

        const createdUrl = this.createdLinks.get(member.id);
        if (createdUrl) {
          const copyLinkBtn = makeIconButton(
            'copy',
            `Copy sign-in link for ${member.username}`,
            16,
            'tool-btn icon-only small',
          );
          copyLinkBtn.addEventListener('click', async () => {
            const ok = await copyText(createdUrl);
            if (ok) this.flashCopyButton(copyLinkBtn, `Copy sign-in link for ${member.username}`);
            else this.showCopyError();
          });
          controls.appendChild(copyLinkBtn);
        }

        if (!member.is_host) {
          const removeBtn = makeIconButton(
            'trash',
            `Remove ${member.username}`,
            16,
            'tool-btn icon-only small danger',
          );
          removeBtn.disabled = readOnly;
          if (!readOnly) {
            removeBtn.addEventListener('click', () => {
              void this.doRemove(member.id, member.username);
            });
          }
          controls.appendChild(removeBtn);
        }
        row.appendChild(controls);
      } else {
        row.appendChild(el('span', `badge role-${member.role}`, member.role));
      }
      memberList.appendChild(row);
    }

    if (canHost) {
      if (this.pendingCreate) {
        const confirmBox = el('div', 'invite-confirm');
        confirmBox.appendChild(
          el('span', '', `User “${this.pendingCreate.username}” does not exist.`),
        );
        const createBtn = el(
          'button',
          'tool-btn primary',
          `Create “${this.pendingCreate.username}” & Invite`,
        );
        createBtn.type = 'button';
        createBtn.disabled = readOnly;
        if (!readOnly) {
          createBtn.addEventListener('click', () => {
            const pending = this.pendingCreate;
            if (!pending) return;
            void this.doInvite(pending.username, pending.role, true);
          });
        }
        const cancelBtn = el('button', 'tool-btn', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.disabled = readOnly;
        if (!readOnly) {
          cancelBtn.addEventListener('click', () => {
            this.pendingCreate = null;
            this.render();
          });
        }
        confirmBox.appendChild(createBtn);
        confirmBox.appendChild(cancelBtn);
        memberList.appendChild(confirmBox);
      }

      if (this.createdInviteLink) {
        const linkUrl = this.createdInviteLink;
        const linkBox = el('div', 'invite-link-box');
        linkBox.appendChild(el('div', 'muted-text', 'New player sign-in link'));
        const copyBtn = makeLabeledButton(
          'copy',
          'Copy sign-in link',
          'Copy sign-in link',
          16,
          'tool-btn labeled primary',
        );
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          const ok = await copyText(linkUrl);
          if (ok) this.flashLabeledCopyButton(copyBtn, 'Copy sign-in link');
          else this.showCopyError();
        });
        linkBox.appendChild(copyBtn);
        memberList.appendChild(linkBox);
      }

      const inviteForm = el('form', 'row invite-form member-invite-row');
      const nameInput = el('input', 'text-input');
      nameInput.type = 'text';
      nameInput.placeholder = 'Invite by username';
      nameInput.maxLength = 64;
      nameInput.disabled = readOnly;
      bindTextInputEscape(nameInput);
      const roleSelect = el('select', 'select-input');
      roleSelect.innerHTML =
        '<option value="painter">Painter</option><option value="spectator">Spectator</option>';
      roleSelect.disabled = readOnly;
      const inviteBtn = el('button', 'tool-btn primary', 'Invite');
      inviteBtn.type = 'submit';
      inviteBtn.disabled = readOnly;
      inviteForm.appendChild(nameInput);
      inviteForm.appendChild(roleSelect);
      inviteForm.appendChild(inviteBtn);
      if (!readOnly) {
        inviteForm.addEventListener('submit', (e) => {
          e.preventDefault();
          const username = nameInput.value.trim();
          if (!username) return;
          const role = roleSelect.value as 'painter' | 'spectator';
          void this.doInvite(username, role, false);
        });
      }
      memberList.appendChild(inviteForm);
    }
    membersSec.appendChild(memberList);
    this.body.appendChild(membersSec);

    // Host controls + playback option.
    if (canHost) {
      const hostSec = el('section', 'modal-section host-controls');
      hostSec.appendChild(el('h3', 'section-title', 'Host Controls'));

      if (me.is_root) {
        const optionLabel = el('label', 'checkbox-row');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = meta.show_erased_strokes;
        checkbox.disabled = readOnly;
        if (!readOnly) {
          checkbox.addEventListener('change', () => {
            void this.updateGameOptions(checkbox.checked);
          });
        }
        optionLabel.appendChild(checkbox);
        const optionText = el('span', 'checkbox-row-text');
        optionText.appendChild(
          el('span', 'checkbox-row-title', 'Show erased strokes in animations'),
        );
        optionText.appendChild(
          el(
            'span',
            'checkbox-row-hint',
            'Include strokes erased within the same drawing.',
          ),
        );
        optionLabel.appendChild(optionText);
        hostSec.appendChild(optionLabel);
      }

      const actions = el('div', 'row host-actions');
      const otherMembers = meta.members.filter((m) => !m.is_host);
      const transferBtn = el('button', 'tool-btn', 'Transfer Host');
      transferBtn.type = 'button';
      transferBtn.disabled =
        readOnly || (!me.is_root && otherMembers.length === 0);
      if (!readOnly) {
        transferBtn.addEventListener('click', () => {
          void this.openTransferModal();
        });
      }
      actions.appendChild(transferBtn);

      const deleteBtn = el('button', 'tool-btn danger', 'Delete Game');
      deleteBtn.type = 'button';
      deleteBtn.disabled = readOnly;
      if (!readOnly) {
        deleteBtn.addEventListener('click', () => {
          void this.doDeleteGame();
        });
      }
      actions.appendChild(deleteBtn);
      hostSec.appendChild(actions);
      this.body.appendChild(hostSec);
    }

    // Keyboard shortcuts are a per-player preference, available to everyone.
    const shortcutsSec = el('section', 'modal-section');
    shortcutsSec.appendChild(el('h3', 'section-title', 'Keyboard Shortcuts'));
    this.shortcutEditor = buildShortcutEditor(me.id, () => {
      this.callbacks.onShortcutsChanged?.();
    });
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

  private flashLabeledCopyButton(
    btn: HTMLButtonElement,
    originalLabel: string,
  ): void {
    const label = btn.querySelector<HTMLSpanElement>('.btn-label');
    if (label) label.textContent = 'Copied';
    btn.title = 'Copied';
    window.setTimeout(() => {
      if (btn.isConnected) {
        if (label) label.textContent = originalLabel;
        btn.title = originalLabel;
      }
    }, 1500);
  }

  private showCopyError(): void {
    this.notice = {
      text: 'Copy failed. Check clipboard permissions and try again.',
      tone: 'error',
    };
    this.render();
  }

  private async createNewShareLink(btn: HTMLButtonElement): Promise<void> {
    if (this.api.isViewingAs()) return;
    if (
      !(await confirmDialog({
        title: 'Create new spectator link',
        message: 'Create a new spectator link? Your previous spectator link will stop working.',
        confirmLabel: 'Create New Spectator Link',
        danger: true,
      }))
    ) {
      return;
    }
    btn.disabled = true;
    try {
      await this.api.patchGame(this.gameId, { new_share_token: true });
      this.notice = null;
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async openTransferModal(): Promise<void> {
    const meta = this.meta;
    const me = this.me;
    if (!meta || !me || this.api.isViewingAs()) return;
    let candidates = meta.members
      .filter((m) => !m.is_host)
      .map((m) => ({ id: m.id, username: m.username }));
    if (me.is_root) {
      try {
        const players = await this.api.listPlayers();
        const hostId = meta.members.find((m) => m.is_host)?.id;
        candidates = players
          .filter((p) => p.id !== hostId)
          .map((p) => ({ id: p.id, username: p.username }));
      } catch (err) {
        this.notice = { text: errorMessage(err), tone: 'error' };
        this.render();
        return;
      }
    }
    if (!this.openFlag || this.api.isViewingAs()) return;
    this.transferOverlay.innerHTML = '';
    const card = el('div', 'modal-card modal-card-small');
    card.tabIndex = -1;
    const head = el('div', 'modal-head');
    const title = el('h2', 'modal-title', 'Transfer Host');
    head.appendChild(title);
    const closeBtn = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeBtn.addEventListener('click', () => this.closeTransferModal());
    head.appendChild(closeBtn);
    card.appendChild(head);

    const body = el('div', 'modal-body');
    body.appendChild(
      el(
        'p',
        'transfer-warning',
        'Choose the next host. They will gain full control of members and settings, and you will lose host controls. Only transfer this to someone you trust.',
      ),
    );
    const select = el('select', 'select-input transfer-select');
    for (const candidate of candidates) {
      const opt = document.createElement('option');
      opt.value = String(candidate.id);
      opt.textContent = candidate.username;
      select.appendChild(opt);
    }
    body.appendChild(select);
    const error = el('div', 'inline-error');
    error.style.display = 'none';
    body.appendChild(error);
    const actions = el('div', 'row modal-actions');
    const cancelBtn = el('button', 'tool-btn', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => this.closeTransferModal());
    const confirmBtn = el('button', 'tool-btn primary', 'Confirm Transfer');
    confirmBtn.type = 'button';
    confirmBtn.disabled = candidates.length === 0;
    confirmBtn.addEventListener('click', () => {
      if (!select.value) return;
      confirmBtn.disabled = true;
      void this.doTransferHost(Number(select.value))
        .catch((err) => {
          error.textContent = errorMessage(err);
          error.style.display = '';
          confirmBtn.disabled = false;
        });
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    body.appendChild(actions);
    card.appendChild(body);
    this.transferOverlay.appendChild(card);
    configureDialog(card, title, this.transferOverlay);
    this.transferOverlay.style.display = '';
    window.setTimeout(() => focusFirstIn(card), 0);
  }

  private closeTransferModal(): void {
    this.transferOverlay.style.display = 'none';
    this.transferOverlay.innerHTML = '';
  }

  private clearTitleSaveTimer(): void {
    if (this.titleSaveTimer !== null) {
      window.clearTimeout(this.titleSaveTimer);
      this.titleSaveTimer = null;
    }
  }

  private scheduleTitleSave(value: string): void {
    if (this.api.isViewingAs()) return;
    this.clearTitleSaveTimer();
    const trimmed = value.trim();
    if (!this.meta || !trimmed || trimmed === this.meta.title) return;
    this.titleSaveTimer = window.setTimeout(() => {
      this.titleSaveTimer = null;
      void this.saveTitle(trimmed);
    }, 700);
  }

  private flushTitleEdit(): void {
    this.clearTitleSaveTimer();
    const input = this.titleInput;
    if (!input?.isConnected || !this.meta) return;
    const trimmed = input.value.trim();
    if (!trimmed) {
      input.value = this.meta.title;
      return;
    }
    if (trimmed !== this.meta.title) void this.saveTitle(trimmed);
  }

  private async saveTitle(title: string): Promise<void> {
    if (this.api.isViewingAs()) return;
    if (!this.meta) return;
    const trimmed = title.trim();
    if (!trimmed || trimmed === this.meta.title) return;
    if (this.titleSaving) {
      this.pendingTitleSave = trimmed;
      return;
    }
    this.titleSaving = true;
    try {
      await this.api.patchGame(this.gameId, { title: trimmed });
      if (!this.meta) return;
      this.meta.title = trimmed;
      this.callbacks.onTitleUpdated?.(trimmed);
      if (this.titleInput?.isConnected && this.titleInput.value.trim() === trimmed) {
        this.titleEscapeSync?.();
      }
    } catch (err) {
      if (this.openFlag) {
        this.notice = { text: errorMessage(err), tone: 'error' };
        this.render();
      }
      return;
    } finally {
      this.titleSaving = false;
      const queued = this.pendingTitleSave;
      this.pendingTitleSave = null;
      if (queued !== null && queued !== this.meta?.title) {
        void this.saveTitle(queued);
      }
    }
  }

  private async updateGameOptions(showErased: boolean): Promise<void> {
    if (this.api.isViewingAs()) return;
    try {
      await this.api.patchGame(this.gameId, {
        show_erased_strokes: showErased,
      });
      this.notice = null;
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doInvite(
    username: string,
    role: 'painter' | 'spectator',
    createIfMissing: boolean,
    roleChange = false,
  ): Promise<void> {
    if (this.api.isViewingAs()) return;
    try {
      const res = await this.api.invite(
        this.gameId,
        username,
        role,
        createIfMissing,
      );
      this.pendingCreate = null;
      this.notice = null;
      if (res.created && res.secret_token) {
        const link = playerUrl(res.secret_token);
        this.createdInviteLink = link;
        this.createdLinks.set(res.player_id, link);
      }
      void roleChange;
      await this.refresh();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 404 &&
        err.code === 'user_not_found'
      ) {
        this.pendingCreate = { username, role };
        this.createdInviteLink = null;
        this.notice = null;
        this.render();
      } else {
        this.notice = { text: errorMessage(err), tone: 'error' };
        this.render();
      }
    }
  }

  private async doRemove(playerId: number, username: string): Promise<void> {
    if (this.api.isViewingAs()) return;
    if (
      !(await confirmDialog({
        title: 'Remove player',
        message: `Remove ${username} from this game?`,
        confirmLabel: 'Remove',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await this.api.removeMember(this.gameId, playerId);
      this.notice = null;
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doTransferHost(playerId: number): Promise<void> {
    if (this.api.isViewingAs()) return;
    await this.api.patchGame(this.gameId, { host_player_id: playerId });
    this.closeTransferModal();
    this.notice = null;
    await this.refresh();
  }

  private async doDeleteGame(): Promise<void> {
    if (this.api.isViewingAs()) return;
    if (
      !(await confirmDialog({
        title: 'Delete game',
        message:
          'Delete this game permanently? All drawings and their saved views will be lost.',
        confirmLabel: 'Delete Game',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await this.api.deleteGame(this.gameId);
      this.close();
      this.callbacks.onDeleted();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }
}
