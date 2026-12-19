import { ApiClient, ApiError } from '../api';
import type { GameMeta, Me } from '../types';
import { makeIconButton } from './icons';
import { copyText, el, playerUrl } from './utils';

export interface SettingsCallbacks {
  refreshMeta(): Promise<GameMeta | null>;
  onDeleted(): void;
  onTitleUpdated?(title: string): void;
}

interface Notice {
  text: string;
  tone: 'ok' | 'error' | 'info';
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message || err.code;
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}

export class SettingsModal {
  private overlay: HTMLDivElement;
  private body: HTMLDivElement;
  private api: ApiClient;
  private callbacks: SettingsCallbacks;
  private gameId = 0;
  private meta: GameMeta | null = null;
  private me: Me | null = null;
  private openFlag = false;
  private notice: Notice | null = null;
  private pendingCreate: { username: string; role: 'painter' | 'spectator' } | null = null;
  private createdInviteLink: string | null = null;

  constructor(root: HTMLElement, api: ApiClient, callbacks: SettingsCallbacks) {
    this.api = api;
    this.callbacks = callbacks;

    this.overlay = el('div', 'modal-overlay');
    this.overlay.style.display = 'none';
    const card = el('div', 'modal-card');
    const head = el('div', 'modal-head');
    head.appendChild(el('h2', 'modal-title', 'Settings'));
    const closeBtn = makeIconButton(
      'close',
      'Close',
      18,
      'icon-btn',
    );
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);
    card.appendChild(head);

    this.body = el('div', 'modal-body');
    card.appendChild(this.body);
    this.overlay.appendChild(card);
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) this.close();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.openFlag) this.close();
    });
    root.appendChild(this.overlay);
  }

  open(gameId: number, meta: GameMeta, me: Me): void {
    this.gameId = gameId;
    this.meta = meta;
    this.me = me;
    this.openFlag = true;
    this.notice = null;
    this.pendingCreate = null;
    this.createdInviteLink = null;
    this.overlay.style.display = '';
    this.render();
  }

  close(): void {
    this.openFlag = false;
    this.overlay.style.display = 'none';
  }

  isOpen(): boolean {
    return this.openFlag;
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
    this.body.innerHTML = '';

    if (this.notice) {
      const noticeEl = el('div', `notice notice-${this.notice.tone}`, this.notice.text);
      this.body.appendChild(noticeEl);
    }

    // Title section.
    const titleSec = el('section', 'modal-section');
    titleSec.appendChild(el('h3', 'section-title', 'Game Title'));
    if (canHost) {
      const row = el('div', 'row');
      const titleInput = el('input', 'text-input');
      titleInput.type = 'text';
      titleInput.value = meta.title;
      titleInput.maxLength = 120;
      const saveBtn = el('button', 'tool-btn', 'Save Title');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => {
        void this.saveTitle(titleInput.value, saveBtn);
      });
      row.appendChild(titleInput);
      row.appendChild(saveBtn);
      titleSec.appendChild(row);
    } else {
      titleSec.appendChild(el('div', 'muted-text', meta.title));
    }
    this.body.appendChild(titleSec);

    if (canHost) {
      // Invite section.
      const inviteSec = el('section', 'modal-section');
      inviteSec.appendChild(el('h3', 'section-title', 'Invite Player'));
      const form = el('form', 'row invite-form');
      const nameInput = el('input', 'text-input');
      nameInput.type = 'text';
      nameInput.placeholder = 'Username';
      nameInput.maxLength = 48;
      const roleSelect = el('select', 'select-input');
      roleSelect.innerHTML =
        '<option value="painter">Painter</option><option value="spectator">Spectator</option>';
      const inviteBtn = el('button', 'tool-btn primary', 'Invite');
      inviteBtn.type = 'submit';
      form.appendChild(nameInput);
      form.appendChild(roleSelect);
      form.appendChild(inviteBtn);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const username = nameInput.value.trim();
        if (!username) return;
        const role = roleSelect.value as 'painter' | 'spectator';
        void this.doInvite(username, role, false);
      });
      inviteSec.appendChild(form);

      if (this.pendingCreate) {
        const confirmBox = el('div', 'invite-confirm');
        confirmBox.appendChild(
          el(
            'span',
            '',
            `User “${this.pendingCreate.username}” does not exist.`,
          ),
        );
        const createBtn = el(
          'button',
          'tool-btn primary',
          `Create “${this.pendingCreate.username}” & Invite`,
        );
        createBtn.type = 'button';
        createBtn.addEventListener('click', () => {
          const pending = this.pendingCreate;
          if (!pending) return;
          void this.doInvite(pending.username, pending.role, true);
        });
        const cancelBtn = el('button', 'tool-btn', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          this.pendingCreate = null;
          this.render();
        });
        confirmBox.appendChild(createBtn);
        confirmBox.appendChild(cancelBtn);
        inviteSec.appendChild(confirmBox);
      }

      if (this.createdInviteLink) {
        const linkBox = el('div', 'invite-link-box');
        linkBox.appendChild(el('div', 'muted-text', 'New player secret link:'));
        const row = el('div', 'row');
        const linkInput = el('input', 'text-input link-input');
        linkInput.type = 'text';
        linkInput.readOnly = true;
        linkInput.value = this.createdInviteLink;
        const copyBtn = el('button', 'tool-btn', 'Copy Link');
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          const ok = await copyText(this.createdInviteLink || '');
          this.notice = {
            text: ok ? 'Secret link copied.' : 'Could not copy automatically — select the link manually.',
            tone: ok ? 'ok' : 'info',
          };
          this.render();
        });
        row.appendChild(linkInput);
        row.appendChild(copyBtn);
        linkBox.appendChild(row);
        inviteSec.appendChild(linkBox);
      }
      this.body.appendChild(inviteSec);
    }

    // Members section.
    const membersSec = el('section', 'modal-section');
    membersSec.appendChild(el('h3', 'section-title', 'Members'));
    for (const member of meta.members) {
      const row = el('div', 'member-row');
      const info = el('div', 'member-info');
      info.appendChild(el('span', 'member-name', member.username));
      if (member.is_host) info.appendChild(el('span', 'badge host-badge', 'Host'));
      if (member.id === me.id) info.appendChild(el('span', 'badge you-badge', 'You'));
      row.appendChild(info);

      if (canHost) {
        const controls = el('div', 'row');
        const roleSelect = el('select', 'select-input role-select');
        roleSelect.innerHTML =
          '<option value="painter">Painter</option><option value="spectator">Spectator</option>';
        roleSelect.value = member.role;
        roleSelect.disabled = member.is_host;
        roleSelect.addEventListener('change', () => {
          void this.doInvite(
            member.username,
            roleSelect.value as 'painter' | 'spectator',
            false,
          );
        });
        controls.appendChild(roleSelect);

        if (!member.is_host) {
          const removeBtn = el('button', 'tool-btn danger', 'Remove');
          removeBtn.type = 'button';
          removeBtn.addEventListener('click', () => {
            void this.doRemove(member.id, member.username);
          });
          controls.appendChild(removeBtn);
        }
        row.appendChild(controls);
      } else {
        row.appendChild(el('span', 'badge', member.role));
      }
      membersSec.appendChild(row);
    }
    this.body.appendChild(membersSec);

    if (canHost) {
      const hostSec = el('section', 'modal-section host-controls');
      hostSec.appendChild(el('h3', 'section-title', 'Host Controls'));

      const openFrame = meta.frames.find((f) => f.is_open);
      const forceBtn = el(
        'button',
        'tool-btn',
        openFrame
          ? `Force Finish Current Turn (${openFrame.author_username})`
          : 'No Open Turn',
      );
      forceBtn.type = 'button';
      forceBtn.disabled = !openFrame;
      forceBtn.addEventListener('click', () => {
        void this.doForceFinish();
      });
      hostSec.appendChild(forceBtn);

      const otherMembers = meta.members.filter((m) => !m.is_host);
      const transferRow = el('div', 'row');
      const transferSelect = el('select', 'select-input');
      for (const m of otherMembers) {
        const opt = document.createElement('option');
        opt.value = String(m.id);
        opt.textContent = m.username;
        transferSelect.appendChild(opt);
      }
      const transferBtn = el('button', 'tool-btn', 'Transfer Host');
      transferBtn.type = 'button';
      transferBtn.disabled = otherMembers.length === 0;
      transferBtn.addEventListener('click', () => {
        if (!transferSelect.value) return;
        void this.doTransferHost(Number(transferSelect.value));
      });
      transferRow.appendChild(transferSelect);
      transferRow.appendChild(transferBtn);
      hostSec.appendChild(transferRow);

      const deleteBtn = el('button', 'tool-btn danger', 'Delete Game');
      deleteBtn.type = 'button';
      deleteBtn.addEventListener('click', () => {
        void this.doDeleteGame();
      });
      hostSec.appendChild(deleteBtn);
      this.body.appendChild(hostSec);
    }
  }

  private async saveTitle(title: string, btn: HTMLButtonElement): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) {
      this.notice = { text: 'Title cannot be empty.', tone: 'error' };
      this.render();
      return;
    }
    btn.disabled = true;
    try {
      await this.api.patchGame(this.gameId, { title: trimmed });
      this.notice = { text: 'Title updated.', tone: 'ok' };
      this.callbacks.onTitleUpdated?.(trimmed);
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
  ): Promise<void> {
    try {
      const res = await this.api.invite(
        this.gameId,
        username,
        role,
        createIfMissing,
      );
      this.pendingCreate = null;
      if (res.created && res.secret_token) {
        this.createdInviteLink = playerUrl(res.secret_token);
        this.notice = {
          text: `Created and invited ${res.username} as ${res.role}. Share their secret link.`,
          tone: 'ok',
        };
      } else {
        this.notice = {
          text: `Invited ${res.username} as ${res.role}.`,
          tone: 'ok',
        };
      }
      await this.refresh();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 404 &&
        err.code === 'user_not_found'
      ) {
        this.pendingCreate = { username, role };
        this.notice = null;
        this.render();
      } else {
        this.notice = { text: errorMessage(err), tone: 'error' };
        this.render();
      }
    }
  }

  private async doRemove(playerId: number, username: string): Promise<void> {
    if (!window.confirm(`Remove ${username} from this game?`)) return;
    try {
      await this.api.removeMember(this.gameId, playerId);
      this.notice = { text: `Removed ${username}.`, tone: 'ok' };
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doForceFinish(): Promise<void> {
    if (!window.confirm('Force finish the current open turn?')) return;
    try {
      await this.api.forceFinish(this.gameId);
      this.notice = { text: 'Current turn force-finished.', tone: 'ok' };
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doTransferHost(playerId: number): Promise<void> {
    if (!window.confirm('Transfer host status to this player?')) return;
    try {
      await this.api.patchGame(this.gameId, { host_player_id: playerId });
      this.notice = { text: 'Host status transferred.', tone: 'ok' };
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doDeleteGame(): Promise<void> {
    if (!window.confirm('Delete this game permanently? All frames and drawings will be lost.')) {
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
