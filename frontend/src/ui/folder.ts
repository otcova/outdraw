import { ApiClient, ApiError } from '../api';
import type { GameListItem, Me, PlayerListItem } from '../types';
import { makeIconButton, setIcon } from './icons';
import { copyText, el, formatRelativeTime, playerUrl } from './utils';

export interface FolderCallbacks {
  onOpenGame(gameId: number): void;
  refreshMe(): Promise<Me>;
  onSelfTokenRotated(newToken: string): Promise<Me>;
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
  private gamesErrorEl!: HTMLDivElement;
  private createInput!: HTMLInputElement;
  private accountNoticeEl!: HTMLDivElement;
  private accountNotice: { text: string; tone: 'ok' | 'error' | 'info'; link?: string } | null =
    null;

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
    userWrap.appendChild(el('span', '', `Playing as ${this.me.username}`));
    if (this.me.is_root) userWrap.appendChild(el('span', 'badge root-badge', 'Root'));
    const newLinkBtn = makeIconButton(
      'key',
      'Generate a new secret link for yourself',
      16,
      'icon-btn',
    );
    newLinkBtn.addEventListener('click', () => {
      void this.handleSelfTokenRotate(newLinkBtn);
    });
    userWrap.appendChild(newLinkBtn);
    header.appendChild(userWrap);
    page.appendChild(header);

    const main = el('main', 'folder-main');
    this.accountNoticeEl = el('div', 'root-notice');
    this.accountNoticeEl.style.display = 'none';
    main.appendChild(this.accountNoticeEl);

    // Create game.
    const createSec = el('section', 'folder-section');
    createSec.appendChild(el('h2', 'folder-section-title', 'Start a New Game'));
    const createForm = el('form', 'create-game-form');
    this.createInput = el('input', 'text-input');
    this.createInput.type = 'text';
    this.createInput.placeholder = 'Game title (e.g. Tower War)';
    this.createInput.maxLength = 120;
    const createBtn = el('button', 'tool-btn primary', 'Create Game');
    createBtn.type = 'submit';
    createForm.appendChild(this.createInput);
    createForm.appendChild(createBtn);
    this.gamesErrorEl = el('div', 'inline-error');
    this.gamesErrorEl.style.display = 'none';
    createForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.handleCreateGame(createBtn);
    });
    createSec.appendChild(createForm);
    createSec.appendChild(this.gamesErrorEl);
    main.appendChild(createSec);

    // Games list.
    const gamesSec = el('section', 'folder-section');
    gamesSec.appendChild(el('h2', 'folder-section-title', 'Your Games'));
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
  }

  destroy(): void {
    this.mounted = false;
  }

  private renderGames(): void {
    this.gamesListEl.innerHTML = '';
    if (this.me.games.length === 0) {
      this.gamesListEl.appendChild(
        el('div', 'empty-state', 'No games yet — create one above to start drawing.'),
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
        el('span', '', `${game.frame_count} frame${game.frame_count === 1 ? '' : 's'}`),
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
    const title = this.createInput.value.trim();
    if (!title) return;
    btn.disabled = true;
    this.gamesErrorEl.style.display = 'none';
    try {
      const created = await this.api.createGame(title);
      this.createInput.value = '';
      this.me = await this.callbacks.refreshMe();
      if (this.mounted) {
        this.callbacks.onOpenGame(created.id);
      }
    } catch (err) {
      if (this.mounted) {
        this.gamesErrorEl.textContent = errMsg(err);
        this.gamesErrorEl.style.display = '';
      }
    } finally {
      btn.disabled = false;
    }
  }

  private buildRootPanel(main: HTMLElement): void {
    const panel = el('section', 'folder-section root-panel');
    panel.appendChild(el('h2', 'folder-section-title', 'Root Panel'));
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
    rootCheck.appendChild(el('span', '', 'Root'));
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

  private renderAccountNotice(): void {
    if (!this.accountNoticeEl) return;
    this.accountNoticeEl.innerHTML = '';
    if (!this.accountNotice) {
      this.accountNoticeEl.style.display = 'none';
      return;
    }
    this.accountNoticeEl.style.display = '';
    this.accountNoticeEl.className = `root-notice notice notice-${this.accountNotice.tone}`;
    this.accountNoticeEl.appendChild(el('span', '', this.accountNotice.text));
    if (this.accountNotice.link) {
      const link = this.accountNotice.link;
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
      this.accountNoticeEl.appendChild(input);
      this.accountNoticeEl.appendChild(copyBtn);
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
      if (player.is_root) info.appendChild(el('span', 'badge root-badge', 'Root'));
      if (player.id === this.me.id) info.appendChild(el('span', 'badge you-badge', 'You'));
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
          `${game.frame_count} frame${game.frame_count === 1 ? '' : 's'} · ${formatRelativeTime(game.updated_at)}`,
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
        'Generate a new secret link for yourself? Your old link will stop working.',
      )
    ) {
      return;
    }
    btn.disabled = true;
    try {
      const res = await this.api.rotateToken(this.me.id);
      this.me = await this.callbacks.onSelfTokenRotated(res.secret_token);
      const newLink = playerUrl(res.secret_token);
      this.accountNotice = {
        text: 'Your new secret link:',
        tone: 'ok',
        link: newLink,
      };
      this.renderAccountNotice();
      if (this.me.is_root) {
        await this.loadRootData();
      }
    } catch (err) {
      this.accountNotice = { text: errMsg(err), tone: 'error' };
      this.renderAccountNotice();
    } finally {
      btn.disabled = false;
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
    if (!window.confirm(`Delete game “${game.title}” permanently?`)) return;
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
