import { ApiClient, ApiError } from '../api';
import type { FrameInfo, GameMeta, Me } from '../types';
import { iconMarkup, makeIconButton } from './icons';
import { copyText, el, formatRelativeTime, playerUrl } from './utils';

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

function formatClock(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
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
  private drawingExpanded = false;
  private transferOpen = false;

  constructor(root: HTMLElement, api: ApiClient, callbacks: SettingsCallbacks) {
    this.api = api;
    this.callbacks = callbacks;

    this.overlay = el('div', 'modal-overlay');
    this.overlay.style.display = 'none';
    const card = el('div', 'modal-card');
    const head = el('div', 'modal-head');
    head.appendChild(el('h2', 'modal-title', 'Game Settings'));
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
    this.drawingExpanded = false;
    this.transferOpen = false;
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
    const openFrame = meta.frames.find((f) => f.is_open);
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
      titleInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void this.saveTitle(titleInput.value, saveBtn);
        }
      });
      row.appendChild(titleInput);
      row.appendChild(saveBtn);
      titleSec.appendChild(row);
    } else {
      titleSec.appendChild(el('div', 'muted-text', meta.title));
    }
    this.body.appendChild(titleSec);

    // Members section: invite form is the final row inside the members list.
    const membersSec = el('section', 'modal-section');
    membersSec.appendChild(el('h3', 'section-title', 'Members'));
    const memberList = el('div', 'member-list');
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
      memberList.appendChild(row);
    }

    if (canHost) {
      const inviteForm = el('form', 'row invite-form member-invite-row');
      const nameInput = el('input', 'text-input');
      nameInput.type = 'text';
      nameInput.placeholder = 'Invite by username';
      nameInput.maxLength = 48;
      const roleSelect = el('select', 'select-input');
      roleSelect.innerHTML =
        '<option value="painter">Painter</option><option value="spectator">Spectator</option>';
      const inviteBtn = el('button', 'tool-btn primary', 'Invite');
      inviteBtn.type = 'submit';
      inviteForm.appendChild(nameInput);
      inviteForm.appendChild(roleSelect);
      inviteForm.appendChild(inviteBtn);
      inviteForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const username = nameInput.value.trim();
        if (!username) return;
        const role = roleSelect.value as 'painter' | 'spectator';
        void this.doInvite(username, role, false);
      });
      memberList.appendChild(inviteForm);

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
        memberList.appendChild(confirmBox);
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
        memberList.appendChild(linkBox);
      }
    }
    membersSec.appendChild(memberList);
    this.body.appendChild(membersSec);

    if (canHost && openFrame) {
      this.body.appendChild(this.buildCurrentDrawingSection(openFrame));
    }

    if (canHost) {
      const hostSec = el('section', 'modal-section host-controls');
      hostSec.appendChild(el('h3', 'section-title', 'Host Controls'));

      const otherMembers = meta.members.filter((m) => !m.is_host);
      if (this.transferOpen) {
        const panel = el('div', 'transfer-panel');
        panel.appendChild(
          el(
            'p',
            'transfer-warning',
            'Choose the next host. They will gain full control of members and settings, and you will lose host controls. Only transfer this to someone you trust.',
          ),
        );
        const select = el('select', 'select-input transfer-select');
        for (const m of otherMembers) {
          const opt = document.createElement('option');
          opt.value = String(m.id);
          opt.textContent = m.username;
          select.appendChild(opt);
        }
        panel.appendChild(select);
        const actions = el('div', 'row');
        const confirmBtn = el('button', 'tool-btn primary', 'Confirm Transfer');
        confirmBtn.type = 'button';
        confirmBtn.disabled = otherMembers.length === 0;
        confirmBtn.addEventListener('click', () => {
          if (!select.value) return;
          void this.doTransferHost(Number(select.value));
        });
        const cancelBtn = el('button', 'tool-btn', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          this.transferOpen = false;
          this.render();
        });
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
        panel.appendChild(actions);
        hostSec.appendChild(panel);
      } else {
        const transferBtn = el('button', 'tool-btn', 'Transfer Host');
        transferBtn.type = 'button';
        transferBtn.disabled = otherMembers.length === 0;
        transferBtn.addEventListener('click', () => {
          this.transferOpen = true;
          this.render();
        });
        hostSec.appendChild(transferBtn);
      }

      const deleteBtn = el('button', 'tool-btn danger', 'Delete Game');
      deleteBtn.type = 'button';
      deleteBtn.addEventListener('click', () => {
        void this.doDeleteGame();
      });
      hostSec.appendChild(deleteBtn);
      this.body.appendChild(hostSec);
    }
  }

  private buildCurrentDrawingSection(openFrame: FrameInfo): HTMLElement {
    const section = el('section', 'modal-section');
    section.appendChild(el('h3', 'section-title', 'Current Drawing'));

    const statusBtn = el('button', 'drawing-status');
    statusBtn.type = 'button';
    statusBtn.setAttribute('aria-expanded', String(this.drawingExpanded));
    const main = el('span', 'drawing-status-main');
    const pen = el('span', 'presence-icon');
    pen.innerHTML = iconMarkup('pen', 14);
    main.appendChild(pen);
    main.appendChild(el('span', '', `${openFrame.author_username} is drawing`));
    statusBtn.appendChild(main);
    const hint = el('span', 'drawing-status-hint', this.drawingExpanded ? 'Hide' : 'Details');
    statusBtn.appendChild(hint);
    const chevron = el('span', 'drawing-status-chevron');
    chevron.innerHTML = iconMarkup('chevron-down', 16);
    statusBtn.appendChild(chevron);
    statusBtn.addEventListener('click', () => {
      this.drawingExpanded = !this.drawingExpanded;
      this.render();
    });
    section.appendChild(statusBtn);

    if (this.drawingExpanded) {
      const started = openFrame.started_at > 0 ? openFrame.started_at : openFrame.updated_at;
      const details = el('div', 'drawing-details');
      const addRow = (label: string, value: string) => {
        const row = el('div', 'drawing-detail-row');
        row.appendChild(el('span', 'drawing-detail-label', label));
        row.appendChild(el('span', 'drawing-detail-value', value));
        details.appendChild(row);
      };
      addRow(
        'Started',
        `${formatRelativeTime(started)} (${formatClock(started)})`,
      );
      addRow(
        'Last update',
        `${formatRelativeTime(openFrame.updated_at)} (${formatClock(openFrame.updated_at)})`,
      );
      addRow('Drawing', `#${openFrame.frame_index + 1}`);

      const forceBtn = el('button', 'tool-btn danger', 'Finish Current Drawing');
      forceBtn.type = 'button';
      forceBtn.addEventListener('click', () => {
        void this.doForceFinish();
      });
      details.appendChild(forceBtn);
      section.appendChild(details);
    }
    return section;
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
        this.createdInviteLink = null;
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
    if (!window.confirm('Finish the current drawing now?')) return;
    try {
      await this.api.forceFinish(this.gameId);
      this.notice = { text: 'Current drawing finished.', tone: 'ok' };
      this.drawingExpanded = false;
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doTransferHost(playerId: number): Promise<void> {
    try {
      await this.api.patchGame(this.gameId, { host_player_id: playerId });
      this.transferOpen = false;
      this.notice = { text: 'Host status transferred.', tone: 'ok' };
      await this.refresh();
    } catch (err) {
      this.notice = { text: errorMessage(err), tone: 'error' };
      this.render();
    }
  }

  private async doDeleteGame(): Promise<void> {
    if (
      !window.confirm(
        'Delete this game permanently? All drawings and their saved views will be lost.',
      )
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
