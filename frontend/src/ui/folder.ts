import { ApiClient, ApiError } from '../api';
import type { GameListItem, Me, PlayerListItem } from '../types';
import { makeIconButton, makeLabeledButton, setIcon } from './icons';
import { ShortcutsModal } from './shortcuts';
import { copyText, el, formatRelativeTime, playerUrl } from './utils';

export interface FolderCallbacks {
  onOpenGame(gameId: number): void;
  refreshMe(): Promise<Me>;
  onSelfTokenRotated(newToken: string): Promise<Me>;
  getToken(): string;
}

function errMsg(err: unknown): string {
  if (err instanceof ApiError) return err.message || err.code;
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}

export class FolderView {
  private root: HTMLElement;
  private api: ApiClient;
  private me: Me;
  private callbacks: FolderCallbacks;
  private mounted = false;

  private gamesListEl!: HTMLDivElement;
  private newGameOverlay!: HTMLDivElement;
  private newGameInput!: HTMLInputElement;
  private newGameError!: HTMLDivElement;
  private newGameSubmitBtn!: HTMLButtonElement;
  private secretPopover!: HTMLDivElement;
  private secretAnchor!: HTMLButtonElement;
  private secretBody!: HTMLDivElement;
  private secretNotice: { text: string; tone: 'ok' | 'error' } | null = null;
  private shortcutsModal: ShortcutsModal | null = null;

  private rootPanelEl: HTMLElement | null = null;
  private rootPlayersEl: HTMLDivElement | null = null;
  private rootGamesEl: HTMLDivElement | null = null;
  private rootNoticeEl: HTMLDivElement | null = null;
  private rootNotice: { text: string; tone: 'ok' | 'error' | 'info'; link?: string } | null = null;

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
    brand.appendChild(el('span', 'brand-icon', '🏠'));
    brand.appendChild(el('span', 'brand-name', 'House Draw'));
    header.appendChild(brand);
    const userWrap = el('div', 'folder-user');
    userWrap.appendChild(el('span', 'folder-username', this.me.username));
    if (this.me.is_root) {
      userWrap.appendChild(el('span', 'badge root-badge', 'RootAdmin'));
    }
    const shortcutsBtn = makeIconButton(
      'settings',
      'Keyboard shortcuts',
      16,
      'icon-btn',
    );
    shortcutsBtn.addEventListener('click', () => {
      this.closeSecretPopover();
      this.shortcutsModal?.open();
    });
    userWrap.appendChild(shortcutsBtn);
    this.secretAnchor = makeIconButton('key', 'Your secret link', 16, 'icon-btn');
    this.secretAnchor.addEventListener('click', () => {
      if (this.secretPopover.style.display === 'none') this.openSecretPopover();
      else this.closeSecretPopover();
    });
    userWrap.appendChild(this.secretAnchor);

    this.secretPopover = el('div', 'secret-popover');
    this.secretPopover.style.display = 'none';
    this.secretPopover.setAttribute('role', 'dialog');
    this.secretPopover.setAttribute('aria-label', 'Your secret link');
    const secretHead = el('div', 'secret-popover-head');
    secretHead.appendChild(el('h2', 'secret-popover-title', 'Your Secret Link'));
    const closeSecret = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeSecret.addEventListener('click', () => this.closeSecretPopover());
    secretHead.appendChild(closeSecret);
    this.secretPopover.appendChild(secretHead);
    this.secretBody = el('div', 'secret-popover-body');
    this.secretPopover.appendChild(this.secretBody);
    userWrap.appendChild(this.secretPopover);

    header.appendChild(userWrap);
    page.appendChild(header);

    const main = el('main', 'folder-main');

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
    newGameBtn.addEventListener('click', () => this.openNewGameModal());
    gamesHead.appendChild(newGameBtn);
    gamesSec.appendChild(gamesHead);
    this.gamesListEl = el('div', 'games-list');
    gamesSec.appendChild(this.gamesListEl);
    main.appendChild(gamesSec);
    this.renderGames();

    // Root panel.
    if (this.me.is_root) {
      this.buildRootPanel(main);
      void this.loadRootData();
    }

    page.appendChild(main);
    this.root.appendChild(page);
    this.buildModals(this.root);
    this.shortcutsModal = new ShortcutsModal(this.root, this.me.id);
    window.addEventListener('keydown', this.onKeyDown);
    document.addEventListener('pointerdown', this.onDocumentPointerDown);
  }

  destroy(): void {
    this.mounted = false;
    this.shortcutsModal?.destroy();
    this.shortcutsModal = null;
    window.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('pointerdown', this.onDocumentPointerDown);
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (this.newGameOverlay.style.display !== 'none') this.closeNewGameModal();
    else if (this.secretPopover.style.display !== 'none') this.closeSecretPopover();
  };

  private onDocumentPointerDown = (e: PointerEvent) => {
    if (this.secretPopover.style.display === 'none') return;
    const target = e.target as Node | null;
    if (!target) return;
    if (
      this.secretPopover.contains(target) ||
      this.secretAnchor.contains(target)
    ) {
      return;
    }
    this.closeSecretPopover();
  };

  private buildModals(root: HTMLElement): void {
    // New game modal.
    this.newGameOverlay = el('div', 'modal-overlay');
    this.newGameOverlay.style.display = 'none';
    const newCard = el('div', 'modal-card modal-card-small');
    const newHead = el('div', 'modal-head');
    newHead.appendChild(el('h2', 'modal-title', 'New Game'));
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
    this.newGameInput.maxLength = 120;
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
  }

  private openNewGameModal(): void {
    this.closeSecretPopover();
    this.newGameError.style.display = 'none';
    this.newGameError.textContent = '';
    this.newGameInput.value = '';
    this.newGameOverlay.style.display = '';
    window.setTimeout(() => this.newGameInput.focus(), 0);
  }

  private closeNewGameModal(): void {
    this.newGameOverlay.style.display = 'none';
  }

  private openSecretPopover(): void {
    this.secretNotice = null;
    this.secretPopover.style.display = '';
    this.renderSecretPopover();
  }

  private closeSecretPopover(): void {
    this.secretPopover.style.display = 'none';
  }

  private renderSecretPopover(): void {
    this.secretBody.innerHTML = '';
    if (this.secretNotice) {
      this.secretBody.appendChild(
        el(
          'div',
          `notice notice-${this.secretNotice.tone}`,
          this.secretNotice.text,
        ),
      );
    }
    this.secretBody.appendChild(
      el(
        'p',
        'secret-explainer',
        'Your secret link is your player ID and key. Anyone who has it can open your games and draw as you. Keep it private.',
      ),
    );
    const link = playerUrl(this.callbacks.getToken());
    const linkRow = el('div', 'secret-link-row');
    const input = el('input', 'text-input link-input');
    input.type = 'text';
    input.readOnly = true;
    input.value = link;
    const copyBtn = makeIconButton(
      'copy',
      'Copy secret link',
      16,
      'tool-btn icon-only small',
    );
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(link);
      if (ok) {
        setIcon(copyBtn, 'check', 16);
        copyBtn.title = 'Copied';
        window.setTimeout(() => {
          if (copyBtn.isConnected) {
            setIcon(copyBtn, 'copy', 16);
            copyBtn.title = 'Copy secret link';
          }
        }, 1500);
      }
    });
    linkRow.appendChild(input);
    linkRow.appendChild(copyBtn);
    this.secretBody.appendChild(linkRow);

    this.secretBody.appendChild(
      el(
        'p',
        'muted-text secret-warning',
        'Generating a new link immediately invalidates the old one on all devices.',
      ),
    );
    const rotateBtn = makeLabeledButton(
      'key',
      'Generate New Link',
      'Generate a new secret link',
      16,
      'tool-btn labeled danger',
    );
    rotateBtn.addEventListener('click', () => {
      void this.handleSelfTokenRotate(rotateBtn);
    });
    this.secretBody.appendChild(rotateBtn);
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
    panel.appendChild(el('h2', 'folder-section-title', 'RootAdmin Panel'));
    this.rootNoticeEl = el('div', 'root-notice');
    this.rootNoticeEl.style.display = 'none';
    panel.appendChild(this.rootNoticeEl);

    // Players subsection.
    panel.appendChild(el('h3', 'folder-subtitle', 'Players'));
    const createPlayerForm = el('form', 'row root-form');
    const playerNameInput = el('input', 'text-input');
    playerNameInput.type = 'text';
    playerNameInput.placeholder = 'New player username';
    playerNameInput.maxLength = 48;
    const rootCheck = el('label', 'checkbox-label');
    const rootCheckbox = el('input');
    rootCheckbox.type = 'checkbox';
    rootCheck.appendChild(rootCheckbox);
    rootCheck.appendChild(el('span', '', 'RootAdmin'));
    const createPlayerBtn = el('button', 'tool-btn', 'Create Player');
    createPlayerBtn.type = 'submit';
    createPlayerForm.appendChild(playerNameInput);
    createPlayerForm.appendChild(rootCheck);
    createPlayerForm.appendChild(createPlayerBtn);
    createPlayerForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.handleCreatePlayer(
        playerNameInput,
        rootCheckbox.checked,
        createPlayerBtn,
      );
    });
    panel.appendChild(createPlayerForm);

    this.rootPlayersEl = el('div', 'root-list');
    panel.appendChild(this.rootPlayersEl);

    // Games subsection.
    panel.appendChild(el('h3', 'folder-subtitle', 'All Games'));
    this.rootGamesEl = el('div', 'root-list');
    panel.appendChild(this.rootGamesEl);

    main.appendChild(panel);
    this.rootPanelEl = panel;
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
      const input = el('input', 'text-input link-input');
      input.type = 'text';
      input.readOnly = true;
      input.value = link;
      const copyBtn = makeIconButton(
        'copy',
        'Copy secret link',
        16,
        'tool-btn icon-only small',
      );
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(link);
        if (ok) {
          setIcon(copyBtn, 'check', 16);
          copyBtn.title = 'Copied';
          window.setTimeout(() => {
            if (copyBtn.isConnected) {
              setIcon(copyBtn, 'copy', 16);
              copyBtn.title = 'Copy secret link';
            }
          }, 1500);
        }
      });
      this.rootNoticeEl.appendChild(input);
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
    if (!this.rootPlayersEl) return;
    this.rootPlayersEl.innerHTML = '';
    for (const player of players) {
      const row = el('div', 'root-row');
      const info = el('div', 'root-row-info');
      info.appendChild(el('span', 'member-name', player.username));
      info.appendChild(el('span', 'muted-text', `#${player.id}`));
      if (player.is_root) info.appendChild(el('span', 'badge root-badge', 'RootAdmin'));
      row.appendChild(info);

      const controls = el('div', 'row');
      const link = playerUrl(player.secret_token);
      const copyBtn = makeIconButton(
        'copy',
        'Copy secret link',
        16,
        'tool-btn icon-only small',
      );
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(link);
        if (ok) {
          setIcon(copyBtn, 'check', 16);
          copyBtn.title = 'Copied';
          window.setTimeout(() => {
            if (copyBtn.isConnected) {
              setIcon(copyBtn, 'copy', 16);
              copyBtn.title = 'Copy secret link';
            }
          }, 1500);
        }
      });
      controls.appendChild(copyBtn);

      const rotateBtn = makeIconButton(
        'key',
        'Generate a new secret link',
        16,
        'tool-btn icon-only small danger',
      );
      rotateBtn.addEventListener('click', () => {
        void this.handleRotateToken(player, rotateBtn);
      });
      controls.appendChild(rotateBtn);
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
      const delBtn = makeIconButton(
        'trash',
        'Delete game',
        16,
        'tool-btn icon-only small danger',
      );
      delBtn.addEventListener('click', () => {
        void this.handleRootDeleteGame(game, delBtn);
      });
      controls.appendChild(delBtn);
      row.appendChild(controls);
      this.rootGamesEl.appendChild(row);
    }
  }

  private async handleCreatePlayer(
    input: HTMLInputElement,
    isRoot: boolean,
    btn: HTMLButtonElement,
  ): Promise<void> {
    const username = input.value.trim();
    if (!username) return;
    btn.disabled = true;
    try {
      const created = await this.api.createPlayer(username, isRoot);
      input.value = '';
      this.rootNotice = {
        text: `Created player ${created.username}.`,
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

  private async handleSelfTokenRotate(btn: HTMLButtonElement): Promise<void> {
    if (
      !window.confirm(
        'Generate a new secret link? Your old link will stop working immediately.',
      )
    ) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await this.api.rotateToken(this.me.id);
      this.me = await this.callbacks.onSelfTokenRotated(res.secret_token);
      this.secretNotice = {
        text: 'New secret link generated. The old link no longer works.',
        tone: 'ok',
      };
      this.renderSecretPopover();
      if (this.me.is_root) {
        await this.loadRootData();
      }
    } catch (err) {
      this.secretNotice = { text: errMsg(err), tone: 'error' };
      this.renderSecretPopover();
    }
  }

  private async handleRotateToken(
    player: PlayerListItem,
    btn: HTMLButtonElement,
  ): Promise<void> {
    if (
      !window.confirm(
        `Generate a new secret link for ${player.username}? Their old link will stop working.`,
      )
    ) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await this.api.rotateToken(player.id);
      const newLink = playerUrl(res.secret_token);
      if (player.id === this.me.id) {
        this.me = await this.callbacks.onSelfTokenRotated(res.secret_token);
      }
      this.rootNotice = {
        text: `New secret link for ${player.username}:`,
        tone: 'ok',
        link: newLink,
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
    if (
      !window.confirm(
        `Delete game “${game.title}” permanently? All drawings and their saved views will be lost.`,
      )
    ) {
      return;
    }
    btn.disabled = true;
    try {
      await this.api.deleteGame(game.id);
      this.rootNotice = { text: `Deleted game “${game.title}”.`, tone: 'ok' };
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
