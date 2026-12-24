import './style.css';
import { ApiClient, ApiError, apiErrorMessage } from './api';
import type { Me } from './types';
import { FolderView } from './ui/folder';
import { GameView } from './ui/game';
import { el } from './ui/utils';
import { brandMarkup } from './ui/icons';
import { bindTextInputEscape } from './ui/utils';

function normalizeToken(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  const hashIndex = value.indexOf('#');
  if (hashIndex >= 0) value = value.slice(hashIndex + 1);
  const queryIndex = value.indexOf('?');
  if (queryIndex >= 0) value = value.slice(queryIndex + 1);
  return value.split('&')[0].trim();
}

function readTokenFromLocation(): string {
  const hash = normalizeToken(window.location.hash.slice(1));
  if (hash) return hash;
  const query = normalizeToken(window.location.search.slice(1));
  if (query) {
    window.history.replaceState(null, '', `${window.location.pathname}#${query}`);
  }
  return query;
}

const app = document.getElementById('app');
if (!app) {
  throw new Error('Missing #app root element');
}

let token = readTokenFromLocation();
let api: ApiClient | null = null;
let me: Me | null = null;
let folderView: FolderView | null = null;
let gameView: GameView | null = null;
let shareToken: string | null = null;
let currentGameId: number | null = null;

interface ViewHistoryState {
  view: 'landing' | 'folder' | 'game' | 'mural';
  gameId?: number;
  fromFolder?: boolean;
}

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
  const url = `${window.location.pathname}#${newToken}`;
  window.history.replaceState(window.history.state, '', url);
}

function renderLanding(message?: string): void {
  teardownViews();
  window.history.replaceState(
    { view: 'landing' } satisfies ViewHistoryState,
    '',
    window.location.href,
  );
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
    const value = normalizeToken(input.value);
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
  window.history.replaceState(
    { view: 'folder' } satisfies ViewHistoryState,
    '',
    window.location.href,
  );
  folderView = new FolderView(app!, api, me, {
    onOpenGame: (gameId) => openGame(gameId, 'push'),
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

async function exitToFolder(fromPop = false): Promise<void> {
  if (!fromPop) {
    const state = window.history.state as ViewHistoryState | null;
    if (state?.view === 'game' && state.fromFolder) {
      window.history.back();
      return;
    }
  }
  if (gameView) {
    gameView.destroy();
    gameView = null;
    currentGameId = null;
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

function openGame(
  gameId: number,
  historyMode: 'none' | 'push' | 'replace' = 'none',
): void {
  if (!api || !me) return;
  teardownViews();
  currentGameId = gameId;
  gameView = new GameView(
    app!,
    api,
    me,
    gameId,
    {
      onExitToFolder: () => {
        void exitToFolder();
      },
      onMuralOpen: () => {
        window.history.pushState(
          { view: 'mural', gameId, fromFolder: false } satisfies ViewHistoryState,
          '',
          window.location.href,
        );
      },
      onMuralClose: () => {
        const state = window.history.state as ViewHistoryState | null;
        if (state?.view === 'mural') window.history.back();
      },
    },
    shareToken ?? undefined,
  );
  if (historyMode === 'push') {
    window.history.pushState(
      { view: 'game', gameId, fromFolder: true } satisfies ViewHistoryState,
      '',
      window.location.href,
    );
  } else if (historyMode === 'replace') {
    window.history.replaceState(
      { view: 'game', gameId, fromFolder: false } satisfies ViewHistoryState,
      '',
      window.location.href,
    );
  }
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
        openGame(shareMeta.id, 'replace');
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
  if (me.games.length === 1 && me.games[0].role === 'painter' && me.invitations.length === 0) {
    openGame(me.games[0].id, 'replace');
  } else {
    await showFolder();
  }
}

window.addEventListener('popstate', (event) => {
  const state = event.state as ViewHistoryState | null;
  if (!state) return;
  if (state.view === 'landing') {
    renderLanding();
    return;
  }
  if (state.view === 'folder') {
    if (gameView) {
      void exitToFolder(true);
    } else if (api) {
      void api
        .getMe()
        .then(async (fresh) => {
          me = fresh;
          await showFolder();
        })
        .catch(() => renderLanding());
    }
    return;
  }
  if (state.view === 'game' && typeof state.gameId === 'number') {
    if (gameView && currentGameId === state.gameId) {
      if (gameView.isMuralOpen()) gameView.closeMuralFromHistory();
      return;
    }
    openGame(state.gameId, 'none');
  }
});

void bootstrap();
