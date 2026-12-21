import './style.css';
import { ApiClient, ApiError, apiErrorMessage } from './api';
import type { Me } from './types';
import { FolderView } from './ui/folder';
import { GameView } from './ui/game';
import { el } from './ui/utils';
import { brandMarkup } from './ui/icons';
import { bindTextInputEscape } from './ui/utils';

const app = document.getElementById('app');
if (!app) {
  throw new Error('Missing #app root element');
}

let token = window.location.search.slice(1);
let api: ApiClient | null = null;
let me: Me | null = null;
let folderView: FolderView | null = null;
let gameView: GameView | null = null;
let shareToken: string | null = null;

function teardownViews(): void {
  if (gameView) {
    gameView.destroy();
    gameView = null;
  }
  if (folderView) {
    folderView.destroy();
    folderView = null;
  }
  app!.innerHTML = '';
}

function setToken(newToken: string): void {
  token = newToken;
  shareToken = null;
  if (api) api.setToken(newToken);
  const url = `${window.location.pathname}?${newToken}`;
  window.history.replaceState(null, '', url);
}

function renderLanding(message?: string): void {
  teardownViews();
  const page = el('div', 'landing-page');
  const card = el('div', 'landing-card');
  const landingIcon = el('div', 'landing-icon');
  landingIcon.innerHTML = brandMarkup(38);
  card.appendChild(landingIcon);
  card.appendChild(el('h1', 'landing-title', 'Outdraw'));
  card.appendChild(
    el(
      'p',
      'landing-subtitle',
      'A relaxed, turn-based collaborative drawing game for friends. Open your secret player link to enter.',
    ),
  );
  if (message) {
    card.appendChild(el('div', 'notice notice-error', message));
  }
  const form = el('form', 'landing-form');
  const input = el('input', 'text-input');
  input.type = 'text';
  input.placeholder = 'Paste your secret player link or token';
  bindTextInputEscape(input);
  const btn = el('button', 'tool-btn primary', 'Open');
  btn.type = 'submit';
  form.appendChild(input);
  form.appendChild(btn);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    let value = input.value.trim();
    if (!value) return;
    const qIndex = value.indexOf('?');
    if (qIndex >= 0) value = value.slice(qIndex + 1);
    if (value.startsWith('?')) value = value.slice(1);
    value = value.split('&')[0];
    if (!value) return;
    setToken(value);
    void bootstrap();
  });
  card.appendChild(form);
  card.appendChild(
    el(
      'p',
      'muted-text landing-note',
      'Your player link is private. Share spectator links from the mural instead.',
    ),
  );
  page.appendChild(card);
  app!.appendChild(page);
}

async function showFolder(): Promise<void> {
  teardownViews();
  if (!api || !me) {
    renderLanding('Your player link is no longer valid.');
    return;
  }
  folderView = new FolderView(app!, api, me, {
    onOpenGame: (gameId) => openGame(gameId),
    refreshMe: async () => {
      me = await api!.getMe();
      return me;
    },
    onSelfTokenRotated: async (newToken) => {
      setToken(newToken);
      me = await api!.getMe();
      return me;
    },
    getToken: () => token,
  });
  folderView.mount();
}

async function exitToFolder(): Promise<void> {
  if (gameView) {
    gameView.destroy();
    gameView = null;
  }
  try {
    me = await api!.getMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      renderLanding('Your player link is invalid or has been rotated.');
      return;
    }
    renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
    return;
  }
  await showFolder();
}

function openGame(gameId: number): void {
  if (!api || !me) return;
  teardownViews();
  gameView = new GameView(
    app!,
    api,
    me,
    gameId,
    {
      onExitToFolder: () => {
        void exitToFolder();
      },
    },
    shareToken ?? undefined,
  );
}

async function bootstrap(): Promise<void> {
  if (!token) {
    renderLanding();
    return;
  }
  api = new ApiClient(token);
  try {
    me = await api.getMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      try {
        const shareMeta = await ApiClient.resolveShare(token);
        api = new ApiClient(token, undefined, true);
        shareToken = token;
        me = {
          id: -1,
          username: 'Guest',
          is_root: false,
          games: [],
          invitations: [],
        };
        openGame(shareMeta.id);
        return;
      } catch (shareErr) {
        if (shareErr instanceof ApiError && shareErr.status === 404) {
          renderLanding('That secret player token is invalid.');
        } else {
          renderLanding(`Unable to connect: ${apiErrorMessage(shareErr)}`);
        }
        return;
      }
    }
    renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
    return;
  }
  if (me.games.length === 1 && me.games[0].role === 'painter') {
    openGame(me.games[0].id);
  } else {
    await showFolder();
  }
}

void bootstrap();
