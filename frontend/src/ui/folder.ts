import { ApiClient, apiErrorMessage } from '../api';
import type {
  GameListItem,
  Me,
  PlayerGameInvitation,
  PlayerListItem,
} from '../types';
import { brandMarkup, makeIconButton, makeLabeledButton } from './icons';
import { PlayerSettingsModal } from './playerSettings';
import { eventToBinding, loadShortcuts } from './shortcuts';
import { confirmDialog } from './confirm';
import { bindTextInputEscape, configureDialog, copyText, el, focusFirstIn, formatRelativeTime, playerUrl, restoreFocus } from './utils';
import { RealtimeClient } from '../realtime';

export interface FolderCallbacks {
  onOpenGame(gameId: number): void;
  refreshMe(): Promise<Me>;
  onSelfNewToken(newToken: string): Promise<Me>;
  getToken(): string;
  onLogout(): void;
  onViewAsPlayer(playerId: number, username: string): void;
}

function errMsg(err: unknown): string {
  return apiErrorMessage(err);
}

export class FolderView {
  private root: HTMLElement;
  private api: ApiClient;
  private me: Me;
  private callbacks: FolderCallbacks;
  private mounted = false;

  private usernameEl!: HTMLSpanElement;
  private gamesListEl!: HTMLDivElement;
  private invitationsSec!: HTMLElement;
  private invitationsListEl!: HTMLDivElement;
  private invitationError: string | null = null;
  private newGameOverlay!: HTMLDivElement;
  private previousNewGameFocus: Element | null = null;
  private newGameInput!: HTMLInputElement;
  private newGameError!: HTMLDivElement;
  private newGameSubmitBtn!: HTMLButtonElement;
  private playerSettingsModal: PlayerSettingsModal | null = null;
  private realtime: RealtimeClient | null = null;
  private realtimeDebounce: number | null = null;

  private rootPlayersEl: HTMLDivElement | null = null;
  private rootGamesEl: HTMLDivElement | null = null;
  private rootNoticeEl: HTMLDivElement | null = null;
  private rootNotice: { text: string; tone: 'ok' | 'error' | 'info'; link?: string } | null = null;
  private rootPlayers: PlayerListItem[] = [];
  private rootTransferOverlay: HTMLDivElement | null = null;
  private rootTransferKey: ((e: KeyboardEvent) => void) | null = null;
  private rootTransferPreviousFocus: Element | null = null;

  private isViewingAs(): boolean {
    return this.api.isViewingAs();
  }

  constructor(
    root: HTMLElement,
    api: ApiClient,
    me: Me,
    callbacks: FolderCallbacks,
  ) {
    this.root = root;
    this.api = api;
    this.me = me;
    this.callbacks = callbacks;
  }

  mount(): void {
    this.mounted = true;
    this.root.innerHTML = '';
    const page = el('div', 'folder-page');

    // Header.
    const header = el('header', 'folder-header');
    const brand = el('div', 'brand');
    const brandIcon = el('span', 'brand-icon');
    brandIcon.innerHTML = brandMarkup(28);
    brand.appendChild(brandIcon);
    brand.appendChild(el('span', 'brand-name', 'Outdraw'));
    header.appendChild(brand);
    const userWrap = el('div', 'folder-user');
    this.usernameEl = el('span', 'folder-username', this.me.username);
    userWrap.appendChild(this.usernameEl);
    if (this.me.is_root) {
      userWrap.appendChild(el('span', 'badge root-badge', 'Root Admin'));
    }
    const settingsBtn = makeIconButton('settings', 'Player settings', 16, 'icon-btn');
    settingsBtn.addEventListener('click', () => this.openSelfPlayerSettings());
    userWrap.appendChild(settingsBtn);
    header.appendChild(userWrap);
    page.appendChild(header);

    const main = el('main', 'folder-main');

    // Pending invitations.
    this.invitationsSec = el('section', 'folder-section invitations-section');
    const invitationsHead = el('div', 'folder-section-head');
    invitationsHead.appendChild(el('h2', 'folder-section-title', 'Invitations'));
    this.invitationsSec.appendChild(invitationsHead);
    this.invitationsListEl = el('div', 'invitations-list');
    this.invitationsSec.appendChild(this.invitationsListEl);
    main.appendChild(this.invitationsSec);

    // Games list.
    const gamesSec = el('section', 'folder-section');
    const gamesHead = el('div', 'folder-section-head');
    gamesHead.appendChild(el('h2', 'folder-section-title', 'Your Games'));
    const newGameBtn = makeLabeledButton(
      'plus',
      'New Game',
      'Start a new game',
      18,
      'tool-btn labeled primary',
    );
    newGameBtn.disabled = this.isViewingAs();
    if (!this.isViewingAs()) {
      newGameBtn.addEventListener('click', () => this.openNewGameModal());
    }
    gamesHead.appendChild(newGameBtn);
    gamesSec.appendChild(gamesHead);
    this.gamesListEl = el('div', 'games-list');
    gamesSec.appendChild(this.gamesListEl);
    main.appendChild(gamesSec);
    this.renderInvitations();
    this.renderGames();

    // Root panel.
    if (this.me.is_root) {
      this.buildRootPanel(main);
      void this.loadRootData();
    }

    page.appendChild(main);
    this.root.appendChild(page);
    this.buildModals(this.root);
    this.playerSettingsModal = new PlayerSettingsModal(this.root, this.api, {
      getMe: () => this.me,
      getSelfToken: () => this.callbacks.getToken(),
      onSelfRenamed: async () => {
        this.me = await this.callbacks.refreshMe();
        this.updateHeader();
        if (this.me.is_root) await this.loadRootData();
      },
      onSelfNewToken: async (newToken) => {
        this.me = await this.callbacks.onSelfNewToken(newToken);
        this.restartRealtime();
        this.updateHeader();
        if (this.me.is_root) await this.loadRootData();
      },
      onPlayerDataChanged: async () => {
        await this.loadRootData();
      },
      onLogout: () => this.callbacks.onLogout(),
      onViewAs: (target) => {
        this.callbacks.onViewAsPlayer(target.id, target.username);
      },
    });
    window.addEventListener('keydown', this.onKeyDown);
    this.startRealtime();
  }

  private startRealtime(): void {
    this.realtime?.close();
    this.realtime = new RealtimeClient(
      () => this.api.getWebSocketUrl(),
      () => {
        this.scheduleRealtimeRefresh();
      },
      () => {
        this.scheduleRealtimeRefresh();
      },
    );
    this.realtime.connect();
  }

  private restartRealtime(): void {
    if (!this.mounted) return;
    this.startRealtime();
  }

  destroy(): void {
    this.mounted = false;
    this.realtime?.close();
    this.realtime = null;
    if (this.realtimeDebounce !== null) {
      window.clearTimeout(this.realtimeDebounce);
      this.realtimeDebounce = null;
    }
    this.closeRootTransferModal();
    this.playerSettingsModal?.destroy();
    this.playerSettingsModal = null;
    window.removeEventListener('keydown', this.onKeyDown);
  }

  private scheduleRealtimeRefresh(): void {
    if (this.realtimeDebounce !== null) window.clearTimeout(this.realtimeDebounce);
    this.realtimeDebounce = window.setTimeout(() => {
      this.realtimeDebounce = null;
      void this.refreshFromServer();
    }, 100);
  }

  private async refreshFromServer(): Promise<void> {
    if (!this.mounted) return;
    try {
      this.me = await this.callbacks.refreshMe();
      if (!this.mounted) return;
      this.updateHeader();
      this.renderInvitations();
      this.renderGames();
      if (this.me.is_root) await this.loadRootData();
    } catch {
      // A transient notification failure should not disturb the folder view.
    }
  }

  private updateHeader(): void {
    if (this.usernameEl) this.usernameEl.textContent = this.me.username;
  }

  private openSelfPlayerSettings(): void {
    this.playerSettingsModal?.open({
      id: this.me.id,
      username: this.me.username,
    });
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (this.playerSettingsModal?.isOpen()) return;
    if (this.rootTransferOverlay) return;
    if (e.key === 'Escape') {
      if (this.newGameOverlay.style.display !== 'none') this.closeNewGameModal();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    const binding = eventToBinding(e);
    if (!binding) return;
    const shortcuts = loadShortcuts(this.me.id);
    if (shortcuts.settings === binding) {
      e.preventDefault();
      this.openSelfPlayerSettings();
    }
  };

  private buildModals(root: HTMLElement): void {
    // New game modal.
    this.newGameOverlay = el('div', 'modal-overlay');
    this.newGameOverlay.style.display = 'none';
    const newCard = el('div', 'modal-card modal-card-small');
    newCard.tabIndex = -1;
    const newHead = el('div', 'modal-head');
    const newTitle = el('h2', 'modal-title', 'New Game');
    newHead.appendChild(newTitle);
    const closeNew = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeNew.addEventListener('click', () => this.closeNewGameModal());
    newHead.appendChild(closeNew);
    newCard.appendChild(newHead);
    const newBody = el('div', 'modal-body');
    const newForm = el('form', 'new-game-form');
    newForm.appendChild(el('label', 'field-label', 'Game title'));
    this.newGameInput = el('input', 'text-input');
    this.newGameInput.type = 'text';
    this.newGameInput.placeholder = 'e.g. Tower War';
    this.newGameInput.maxLength = 100;
    bindTextInputEscape(this.newGameInput);
    newForm.appendChild(this.newGameInput);
    this.newGameError = el('div', 'inline-error');
    this.newGameError.style.display = 'none';
    newForm.appendChild(this.newGameError);
    const newActions = el('div', 'row modal-actions');
    const cancelNew = el('button', 'tool-btn', 'Cancel');
    cancelNew.type = 'button';
    cancelNew.addEventListener('click', () => this.closeNewGameModal());
    this.newGameSubmitBtn = el('button', 'tool-btn primary', 'Create Game');
    this.newGameSubmitBtn.type = 'submit';
    newActions.appendChild(cancelNew);
    newActions.appendChild(this.newGameSubmitBtn);
    newForm.appendChild(newActions);
    newForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.handleCreateGame(this.newGameSubmitBtn);
    });
    newBody.appendChild(newForm);
    newCard.appendChild(newBody);
    this.newGameOverlay.appendChild(newCard);
    this.newGameOverlay.addEventListener('click', (e) => {
      if (e.target === this.newGameOverlay) this.closeNewGameModal();
    });
    root.appendChild(this.newGameOverlay);
    configureDialog(newCard, newTitle, this.newGameOverlay);
  }

  private openNewGameModal(): void {
    if (this.isViewingAs()) return;
    this.previousNewGameFocus = document.activeElement;
    this.newGameError.style.display = 'none';
    this.newGameError.textContent = '';
    this.newGameInput.value = '';
    this.newGameOverlay.style.display = '';
    window.setTimeout(() => this.newGameInput.focus(), 0);
  }

  private closeNewGameModal(): void {
    if (this.newGameOverlay.style.display === 'none') return;
    this.newGameOverlay.style.display = 'none';
    restoreFocus(this.previousNewGameFocus);
    this.previousNewGameFocus = null;
  }

  private renderInvitations(): void {
    this.invitationsListEl.innerHTML = '';
    const invitations = this.me.invitations ?? [];
    this.invitationsSec.style.display = invitations.length > 0 ? '' : 'none';
    if (invitations.length === 0) return;
    if (this.invitationError) {
      this.invitationsListEl.appendChild(
        el('div', 'notice notice-error', this.invitationError),
      );
    }
    for (const invitation of invitations) {
      this.invitationsListEl.appendChild(this.buildInvitationCard(invitation));
    }
  }

  private buildInvitationCard(invitation: PlayerGameInvitation): HTMLElement {
    const card = el('div', 'invitation-card');
    const info = el('div', 'invitation-info');
    info.appendChild(el('span', 'game-card-title', invitation.title));
    const meta = el('div', 'game-card-meta');
    meta.appendChild(el('span', '', `Invited by ${invitation.host_username}`));
    meta.appendChild(el('span', `badge role-${invitation.role}`, invitation.role));
    info.appendChild(meta);
    card.appendChild(info);

    const viewingAs = this.isViewingAs();
    const actions = el('div', 'row invitation-actions');
    const acceptBtn = makeIconButton(
      'check',
      'Accept invitation',
      16,
      'tool-btn icon-only small primary',
    );
    acceptBtn.disabled = viewingAs;
    if (!viewingAs) {
      acceptBtn.addEventListener('click', () => {
        void this.respondToInvitation(invitation, true, acceptBtn, declineBtn);
      });
    }
    const declineBtn = makeIconButton(
      'close',
      'Decline invitation',
      16,
      'tool-btn icon-only small danger',
    );
    declineBtn.disabled = viewingAs;
    if (!viewingAs) {
      declineBtn.addEventListener('click', () => {
        void this.respondToInvitation(invitation, false, acceptBtn, declineBtn);
      });
    }
    actions.appendChild(acceptBtn);
    actions.appendChild(declineBtn);
    card.appendChild(actions);
    return card;
  }

  private async respondToInvitation(
    invitation: PlayerGameInvitation,
    accept: boolean,
    acceptBtn: HTMLButtonElement,
    declineBtn: HTMLButtonElement,
  ): Promise<void> {
    if (this.isViewingAs()) return;
    acceptBtn.disabled = true;
    declineBtn.disabled = true;
    try {
      if (accept) await this.api.acceptInvitation(invitation.id);
      else await this.api.declineInvitation(invitation.id);
      this.invitationError = null;
      this.me = await this.callbacks.refreshMe();
      if (!this.mounted) return;
      this.renderInvitations();
      this.renderGames();
    } catch (err) {
      this.invitationError = errMsg(err);
      if (!this.mounted) return;
      this.renderInvitations();
    }
  }

  private renderGames(): void {
    this.gamesListEl.innerHTML = '';
    if (this.me.games.length === 0) {
      this.gamesListEl.appendChild(
        el('div', 'empty-state', 'No games yet.'),
      );
      return;
    }
    for (const game of this.me.games) {
      const card = el('button', 'game-card');
      card.type = 'button';
      const top = el('div', 'game-card-top');
      top.appendChild(el('span', 'game-card-title', game.title));
      const badges = el('div', 'game-badges');
      badges.appendChild(el('span', `badge role-${game.role}`, game.role));
      if (game.is_host) badges.appendChild(el('span', 'badge host-badge', 'Host'));
      top.appendChild(badges);
      card.appendChild(top);

      const meta = el('div', 'game-card-meta');
      meta.appendChild(
        el(
          'span',
          '',
          `${game.frame_count} drawing${game.frame_count === 1 ? '' : 's'}`,
        ),
      );
      meta.appendChild(el('span', '', formatRelativeTime(game.updated_at)));
      card.appendChild(meta);

      if (game.open_frame_author) {
        const live = el('div', 'game-card-live');
        live.appendChild(el('span', 'live-dot'));
        live.appendChild(el('span', '', `${game.open_frame_author} is drawing…`));
        card.appendChild(live);
      }

      card.addEventListener('click', () => this.callbacks.onOpenGame(game.id));
      this.gamesListEl.appendChild(card);
    }
  }

  private async handleCreateGame(btn: HTMLButtonElement): Promise<void> {
    if (this.isViewingAs()) return;
    const title = this.newGameInput.value.trim();
    if (!title) {
      this.newGameError.textContent = 'Enter a game title.';
      this.newGameError.style.display = '';
      return;
    }
    btn.disabled = true;
    this.newGameError.style.display = 'none';
    try {
      const created = await this.api.createGame(title);
      this.newGameInput.value = '';
      this.me = await this.callbacks.refreshMe();
      if (this.mounted) {
        this.closeNewGameModal();
        this.callbacks.onOpenGame(created.id);
      }
    } catch (err) {
      if (this.mounted) {
        this.newGameError.textContent = errMsg(err);
        this.newGameError.style.display = '';
      }
    } finally {
      btn.disabled = false;
    }
  }

  private buildRootPanel(main: HTMLElement): void {
    const panel = el('section', 'folder-section root-panel');
    panel.appendChild(el('h2', 'folder-section-title', 'Root Admin Panel'));
    this.rootNoticeEl = el('div', 'root-notice');
    this.rootNoticeEl.style.display = 'none';
    panel.appendChild(this.rootNoticeEl);

    // Players subsection.
    panel.appendChild(el('h3', 'folder-subtitle', 'Players'));
    const viewingAs = this.isViewingAs();
    const createPlayerForm = el('form', 'row root-form');
    const playerNameInput = el('input', 'text-input');
    playerNameInput.type = 'text';
    playerNameInput.placeholder = 'New player username';
    playerNameInput.maxLength = 64;
    playerNameInput.disabled = viewingAs;
    if (!viewingAs) bindTextInputEscape(playerNameInput);
    const rootCheck = el('label', 'checkbox-label');
    const rootCheckbox = el('input');
    rootCheckbox.type = 'checkbox';
    rootCheckbox.disabled = viewingAs;
    rootCheck.appendChild(rootCheckbox);
    rootCheck.appendChild(el('span', '', 'Root Admin'));
    const createPlayerBtn = el('button', 'tool-btn', 'Create Player');
    createPlayerBtn.type = 'submit';
    createPlayerBtn.disabled = viewingAs;
    createPlayerForm.appendChild(playerNameInput);
    createPlayerForm.appendChild(rootCheck);
    createPlayerForm.appendChild(createPlayerBtn);
    if (!viewingAs) {
      createPlayerForm.addEventListener('submit', (e) => {
        e.preventDefault();
        void this.handleCreatePlayer(
          playerNameInput,
          rootCheckbox.checked,
          createPlayerBtn,
        );
      });
    }
    panel.appendChild(createPlayerForm);

    this.rootPlayersEl = el('div', 'root-list');
    panel.appendChild(this.rootPlayersEl);

    // Games subsection.
    panel.appendChild(el('h3', 'folder-subtitle', 'All Games'));
    this.rootGamesEl = el('div', 'root-list');
    panel.appendChild(this.rootGamesEl);

    main.appendChild(panel);
  }

  private renderRootNotice(): void {
    if (!this.rootNoticeEl) return;
    this.rootNoticeEl.innerHTML = '';
    if (!this.rootNotice) {
      this.rootNoticeEl.style.display = 'none';
      return;
    }
    this.rootNoticeEl.style.display = '';
    this.rootNoticeEl.className = `root-notice notice notice-${this.rootNotice.tone}`;
    this.rootNoticeEl.appendChild(el('span', '', this.rootNotice.text));
    if (this.rootNotice.link) {
      const link = this.rootNotice.link;
      const copyBtn = makeLabeledButton(
        'copy',
        'Copy sign-in link',
        'Copy sign-in link',
        16,
        'tool-btn labeled primary',
      );
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(link);
        if (!ok) {
          this.rootNotice = {
            text: 'Copy failed. Check clipboard permissions and try again.',
            tone: 'error',
          };
          this.renderRootNotice();
        }
      });
      this.rootNoticeEl.appendChild(copyBtn);
    }
  }

  private async loadRootData(): Promise<void> {
    try {
      const [players, games] = await Promise.all([
        this.api.listPlayers(),
        this.api.listAllGames(),
      ]);
      if (!this.mounted) return;
      this.renderRootPlayers(players);
      this.renderRootGames(games);
    } catch (err) {
      if (!this.mounted) return;
      this.rootNotice = { text: errMsg(err), tone: 'error' };
      this.renderRootNotice();
    }
  }

  private renderRootPlayers(players: PlayerListItem[]): void {
    this.rootPlayers = players;
    if (!this.rootPlayersEl) return;
    this.rootPlayersEl.innerHTML = '';
    for (const player of players) {
      const row = el('div', 'root-row');
      const info = el('div', 'root-row-info');
      info.appendChild(el('span', 'member-name', player.username));
      info.appendChild(el('span', 'muted-text', `#${player.id}`));
      if (player.is_root) info.appendChild(el('span', 'badge root-badge', 'Root Admin'));
      row.appendChild(info);

      const controls = el('div', 'row');
      const settingsBtn = makeIconButton(
        'settings',
        `Settings for ${player.username}`,
        16,
        'tool-btn icon-only small',
      );
      settingsBtn.addEventListener('click', () => {
        this.playerSettingsModal?.open({
          id: player.id,
          username: player.username,
        });
      });
      controls.appendChild(settingsBtn);
      row.appendChild(controls);
      this.rootPlayersEl.appendChild(row);
    }
  }

  private renderRootGames(games: GameListItem[]): void {
    if (!this.rootGamesEl) return;
    this.rootGamesEl.innerHTML = '';
    if (games.length === 0) {
      this.rootGamesEl.appendChild(el('div', 'muted-text', 'No games exist yet.'));
      return;
    }
    for (const game of games) {
      const row = el('div', 'root-row');
      const info = el('div', 'root-row-info');
      info.appendChild(el('span', 'member-name', game.title));
      info.appendChild(el('span', 'muted-text', `#${game.id} · host ${game.host_username}`));
      info.appendChild(
        el(
          'span',
          'muted-text',
          `${game.frame_count} drawing${game.frame_count === 1 ? '' : 's'} · ${formatRelativeTime(game.updated_at)}`,
        ),
      );
      row.appendChild(info);
      const controls = el('div', 'row');
      const openBtn = makeIconButton(
        'open',
        'Open game',
        16,
        'tool-btn icon-only small',
      );
      openBtn.addEventListener('click', () => this.callbacks.onOpenGame(game.id));
      controls.appendChild(openBtn);
      const transferBtn = makeIconButton(
        'user',
        `Transfer host for ${game.title}`,
        16,
        'tool-btn icon-only small',
      );
      transferBtn.disabled = this.isViewingAs();
      if (!this.isViewingAs()) {
        transferBtn.addEventListener('click', () => {
          this.openRootTransferModal(game);
        });
      }
      controls.appendChild(transferBtn);
      const delBtn = makeIconButton(
        'trash',
        'Delete game',
        16,
        'tool-btn icon-only small danger',
      );
      delBtn.disabled = this.isViewingAs();
      if (!this.isViewingAs()) {
        delBtn.addEventListener('click', () => {
          void this.handleRootDeleteGame(game, delBtn);
        });
      }
      controls.appendChild(delBtn);
      row.appendChild(controls);
      this.rootGamesEl.appendChild(row);
    }
  }

  private openRootTransferModal(game: GameListItem): void {
    if (this.isViewingAs()) return;
    this.closeRootTransferModal();
    const candidates = this.rootPlayers.filter(
      (player) => player.id !== game.host_player_id,
    );
    this.rootTransferPreviousFocus = document.activeElement;
    const overlay = el('div', 'modal-overlay');
    const card = el('div', 'modal-card modal-card-small');
    card.tabIndex = -1;
    const head = el('div', 'modal-head');
    const title = el('h2', 'modal-title', 'Transfer Host');
    head.appendChild(title);
    const closeBtn = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeBtn.addEventListener('click', () => this.closeRootTransferModal());
    head.appendChild(closeBtn);
    card.appendChild(head);

    const body = el('div', 'modal-body');
    body.appendChild(
      el(
        'p',
        'transfer-warning',
        `Choose the next host for “${game.title}”. They will gain full control of members and settings. Only transfer this to someone you trust.`,
      ),
    );
    const select = el('select', 'select-input transfer-select');
    for (const candidate of candidates) {
      const opt = document.createElement('option');
      opt.value = String(candidate.id);
      opt.textContent = candidate.username;
      select.appendChild(opt);
    }
    select.disabled = candidates.length === 0;
    body.appendChild(select);
    const error = el('div', 'inline-error');
    error.style.display = 'none';
    body.appendChild(error);
    const actions = el('div', 'row modal-actions');
    const cancelBtn = el('button', 'tool-btn', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => this.closeRootTransferModal());
    const confirmBtn = el(
      'button',
      'tool-btn primary',
      'Confirm Transfer',
    );
    confirmBtn.type = 'button';
    confirmBtn.disabled = candidates.length === 0;
    confirmBtn.addEventListener('click', () => {
      if (!select.value) return;
      confirmBtn.disabled = true;
      error.style.display = 'none';
      void this.api
        .patchGame(game.id, { host_player_id: Number(select.value) })
        .then(async () => {
          this.closeRootTransferModal();
          this.me = await this.callbacks.refreshMe();
          if (!this.mounted) return;
          this.updateHeader();
          this.renderInvitations();
          this.renderGames();
          await this.loadRootData();
        })
        .catch((err) => {
          error.textContent = errMsg(err);
          error.style.display = '';
          confirmBtn.disabled = false;
        });
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    body.appendChild(actions);
    card.appendChild(body);
    overlay.appendChild(card);
    configureDialog(card, title, overlay);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) this.closeRootTransferModal();
    });
    this.rootTransferKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.closeRootTransferModal();
    };
    window.addEventListener('keydown', this.rootTransferKey, true);
    document.body.appendChild(overlay);
    this.rootTransferOverlay = overlay;
    window.setTimeout(() => {
      if (this.rootTransferOverlay === overlay) focusFirstIn(card);
    }, 0);
  }

  private closeRootTransferModal(): void {
    if (this.rootTransferKey) {
      window.removeEventListener('keydown', this.rootTransferKey, true);
      this.rootTransferKey = null;
    }
    if (this.rootTransferOverlay) {
      this.rootTransferOverlay.remove();
      this.rootTransferOverlay = null;
    }
    restoreFocus(this.rootTransferPreviousFocus);
    this.rootTransferPreviousFocus = null;
  }

  private async handleCreatePlayer(
    input: HTMLInputElement,
    isRoot: boolean,
    btn: HTMLButtonElement,
  ): Promise<void> {
    if (this.isViewingAs()) return;
    const username = input.value.trim();
    if (!username) return;
    btn.disabled = true;
    try {
      const created = await this.api.createPlayer(username, isRoot);
      input.value = '';
      this.rootNotice = {
        text: `${created.username} sign-in link ready`,
        tone: 'ok',
        link: playerUrl(created.secret_token),
      };
      this.renderRootNotice();
      await this.loadRootData();
    } catch (err) {
      this.rootNotice = { text: errMsg(err), tone: 'error' };
      this.renderRootNotice();
    } finally {
      btn.disabled = false;
    }
  }

  private async handleRootDeleteGame(
    game: GameListItem,
    btn: HTMLButtonElement,
  ): Promise<void> {
    if (this.isViewingAs()) return;
    if (
      !(await confirmDialog({
        title: 'Delete game',
        message: `Delete game “${game.title}” permanently? All drawings and their saved views will be lost.`,
        confirmLabel: 'Delete Game',
        danger: true,
      }))
    ) {
      return;
    }
    btn.disabled = true;
    try {
      await this.api.deleteGame(game.id);
      this.rootNotice = null;
      this.renderRootNotice();
      this.me = await this.callbacks.refreshMe();
      if (this.mounted) this.renderGames();
      await this.loadRootData();
    } catch (err) {
      this.rootNotice = { text: errMsg(err), tone: 'error' };
      this.renderRootNotice();
      btn.disabled = false;
    }
  }
}
