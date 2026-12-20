import './style.css';
import { ApiClient, ApiError } from './api';
import type { Me } from './types';
import { FolderView } from './ui/folder';
import { GameView } from './ui/game';
import { el } from './ui/utils';

const app = document.getElementById('app');
if (!app) {
  throw new Error('Missing #app root element');
}

let token = window.location.search.slice(1);
let api: ApiClient | null = null;
let me: Me | null = null;
let folderView: FolderView | null = null;
let gameView: GameView | null = null;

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
  if (api) api.setToken(newToken);
  const url = `${window.location.pathname}?${newToken}`;
  window.history.replaceState(null, '', url);
}

function renderLanding(message?: string): void {
  teardownViews();
  const page = el('div', 'landing-page');
  const card = el('div', 'landing-card');
  card.appendChild(el('div', 'landing-icon', '🏠'));
  card.appendChild(el('h1', 'landing-title', 'House Draw'));
  card.appendChild(
    el(
      'p',
      'landing-subtitle',
      'A relaxed, turn-based collaborative vector drawing game for friends. Open your secret player link to enter.',
    ),
  );
  if (message) {
    card.appendChild(el('div', 'notice notice-error', message));
  }
  const form = el('form', 'landing-form');
  const input = el('input', 'text-input');
  input.type = 'text';
  input.placeholder = 'Paste your secret player link or token';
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
      'Games have no public URL — your 22-character player token is your key.',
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
    renderLanding(
      err instanceof Error ? err.message : 'Unable to reach the server.',
    );
    return;
  }
  await showFolder();
}

function openGame(gameId: number): void {
  if (!api || !me) return;
  teardownViews();
  gameView = new GameView(app!, api, me, gameId, {
    onExitToFolder: () => {
      void exitToFolder();
    },
  });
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
      renderLanding('That secret player token is invalid.');
    } else {
      renderLanding(
        err instanceof Error
          ? `Unable to connect: ${err.message}`
          : 'Unable to connect to the server.',
      );
    }
    return;
  }
  if (me.games.length === 1 && me.games[0].role === 'painter') {
    openGame(me.games[0].id);
  } else {
    await showFolder();
  }
}

void bootstrap();
