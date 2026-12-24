import './style.css';
import { ApiClient, ApiError, apiErrorMessage } from './api';
import type { Me } from './types';
import { FolderView } from './ui/folder';
import { GameView } from './ui/game';
import { el } from './ui/utils';
import { brandMarkup } from './ui/icons';
import { alertDialog } from './ui/confirm';
import { bindTextInputEscape } from './ui/utils';
import {
  clearStoredToken,
  loadStoredToken,
  normalizeToken,
  saveStoredToken,
} from './session';

function readTokenFromLocation(): string {
  if (!window.location.hash) return '';
  const value = normalizeToken(window.location.hash.slice(1));
  window.history.replaceState(
    null,
    '',
    window.location.pathname + window.location.search,
  );
  return value;
}

const app = document.getElementById('app');
if (!app) {
  throw new Error('Missing #app root element');
}

let token: string | null = null;
let api: ApiClient | null = null;
let me: Me | null = null;
let folderView: FolderView | null = null;
let gameView: GameView | null = null;
let shareToken: string | null = null;
let currentGameId: number | null = null;
let pendingUrlToken = readTokenFromLocation();
let actAsPlayer: { id: number; username: string } | null = null;
let viewAsBanner: HTMLDivElement | null = null;
let viewAsText: HTMLSpanElement | null = null;
let appNotice: HTMLDivElement | null = null;
let appNoticeTimer = 0;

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

function hideAppNotice(): void {
  if (appNoticeTimer) {
    window.clearTimeout(appNoticeTimer);
    appNoticeTimer = 0;
  }
  if (appNotice) appNotice.style.display = 'none';
}

function showAppNotice(message: string, tone: 'info' | 'error' = 'info'): void {
  if (!appNotice) {
    appNotice = el('div', 'app-notice notice');
    appNotice.setAttribute('role', 'status');
    document.body.appendChild(appNotice);
  }
  appNotice.className = `app-notice notice notice-${tone}`;
  appNotice.textContent = message;
  appNotice.style.display = '';
  if (appNoticeTimer) window.clearTimeout(appNoticeTimer);
  appNoticeTimer = window.setTimeout(() => {
    if (appNotice) appNotice.style.display = 'none';
    appNoticeTimer = 0;
  }, 8000);
}

function hideViewAsBanner(): void {
  viewAsBanner?.remove();
  viewAsBanner = null;
  viewAsText = null;
  document.body.classList.remove('has-view-as-banner');
}

function renderViewAsBanner(): void {
  if (!actAsPlayer) {
    hideViewAsBanner();
    return;
  }
  if (!viewAsBanner) {
    const banner = el('div', 'view-as-banner');
    banner.setAttribute('role', 'status');
    const text = el('span', 'view-as-text');
    const exitBtn = el('button', 'view-as-exit', 'Exit');
    exitBtn.type = 'button';
    exitBtn.addEventListener('click', () => {
      void exitViewAs();
    });
    banner.appendChild(text);
    banner.appendChild(exitBtn);
    document.body.appendChild(banner);
    viewAsBanner = banner;
    viewAsText = text;
  }
  if (viewAsText) {
    viewAsText.textContent = `Viewing as ${actAsPlayer.username} (read-only)`;
  }
  document.body.classList.add('has-view-as-banner');
}

function resetViewAs(): void {
  actAsPlayer = null;
  if (api) api.setActAsPlayer(null);
  hideViewAsBanner();
}

function renderLanding(message?: string): void {
  teardownViews();
  currentGameId = null;
  hideAppNotice();
  if (actAsPlayer) resetViewAs();
  window.history.replaceState(
    { view: 'landing' } satisfies ViewHistoryState,
    '',
    window.location.pathname + window.location.search,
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
    pendingUrlToken = value;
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
    renderLanding('Your sign-in link is no longer valid.');
    return;
  }
  window.history.replaceState(
    { view: 'folder' } satisfies ViewHistoryState,
    '',
    window.location.pathname + window.location.search,
  );
  renderViewAsBanner();
  folderView = new FolderView(app!, api, me, {
    onOpenGame: (gameId) => openGame(gameId, 'push'),
    refreshMe: async () => {
      me = await api!.getMe();
      return me;
    },
    onSelfNewToken: async (newToken) => {
      token = newToken;
      api!.setToken(newToken);
      saveStoredToken(newToken);
      me = await api!.getMe();
      return me;
    },
    getToken: () => token ?? '',
    onLogout: () => logout(),
    onViewAsPlayer: (playerId, username) => {
      void enterViewAs(playerId, username);
    },
  });
  folderView.mount();
}

function logout(): void {
  resetViewAs();
  clearStoredToken();
  hideAppNotice();
  token = null;
  api = null;
  me = null;
  shareToken = null;
  currentGameId = null;
  pendingUrlToken = '';
  renderLanding();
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
  if (!api) {
    renderLanding();
    return;
  }
  try {
    me = await api.getMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      clearStoredToken();
      renderLanding(
        'Your saved sign-in link no longer works. A new link may have been created for your account - paste your latest link to sign in.',
      );
      return;
    }
    renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
    return;
  }
  await showFolder();
}

async function enterViewAs(playerId: number, username: string): Promise<void> {
  if (!api || !me?.is_root) return;
  actAsPlayer = { id: playerId, username };
  api.setActAsPlayer(playerId);
  renderViewAsBanner();
  try {
    me = await api.getMe();
    await showFolder();
  } catch (err) {
    resetViewAs();
    if (api && me) {
      await showFolder();
    } else {
      renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
    }
    showAppNotice(apiErrorMessage(err), 'error');
  }
}

async function exitViewAs(): Promise<void> {
  if (!api) {
    resetViewAs();
    renderLanding();
    return;
  }
  const activeGame = gameView ? currentGameId : null;
  actAsPlayer = null;
  api.setActAsPlayer(null);
  hideViewAsBanner();
  try {
    me = await api.getMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      clearStoredToken();
      renderLanding(
        'Your saved sign-in link no longer works. A new link may have been created for your account - paste your latest link to sign in.',
      );
      return;
    }
    renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
    return;
  }
  if (activeGame !== null) {
    openGame(activeGame, 'replace');
  } else {
    await showFolder();
  }
}

function openGame(
  gameId: number,
  historyMode: 'none' | 'push' | 'replace' = 'none',
): void {
  if (!api || !me) return;
  teardownViews();
  currentGameId = gameId;
  renderViewAsBanner();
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

function enterInitialView(): void {
  if (!me) {
    renderLanding();
    return;
  }
  if (
    me.games.length === 1 &&
    me.games[0].role === 'painter' &&
    me.invitations.length === 0
  ) {
    openGame(me.games[0].id, 'replace');
  } else {
    void showFolder();
  }
}

function activatePlayerSession(
  newToken: string,
  sessionApi: ApiClient,
  freshMe: Me,
  notice?: string,
): void {
  token = newToken;
  shareToken = null;
  api = sessionApi;
  api.setToken(newToken);
  api.setActAsPlayer(actAsPlayer?.id ?? null);
  saveStoredToken(newToken);
  me = freshMe;
  pendingUrlToken = '';
  renderViewAsBanner();
  hideAppNotice();
  if (notice) {
    window.setTimeout(() => {
      void alertDialog({
        title: 'Sign-in link',
        message: notice,
        confirmLabel: 'Continue',
      });
    }, 0);
  }
  enterInitialView();
}

function enterShareSession(shareValue: string, gameId: number): void {
  token = shareValue;
  shareToken = shareValue;
  api = new ApiClient(shareValue, undefined, true);
  api.setActAsPlayer(null);
  me = {
    id: -1,
    username: 'Guest',
    is_root: false,
    games: [],
    invitations: [],
  };
  pendingUrlToken = '';
  hideAppNotice();
  hideViewAsBanner();
  openGame(gameId, 'replace');
}

async function bootstrap(): Promise<void> {
  const urlToken = pendingUrlToken;
  const savedToken = loadStoredToken();

  if (urlToken) {
    const urlApi = new ApiClient(urlToken);
    try {
      const freshMe = await urlApi.getMe();
      activatePlayerSession(urlToken, urlApi, freshMe);
      return;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
        return;
      }
    }

    // A share token also travels in the URL fragment; check it before falling
    // back to a saved player session.
    try {
      const shareMeta = await ApiClient.resolveShare(urlToken);
      enterShareSession(urlToken, shareMeta.id);
      return;
    } catch (shareErr) {
      if (!(shareErr instanceof ApiError && shareErr.status === 404)) {
        renderLanding(`Unable to connect: ${apiErrorMessage(shareErr)}`);
        return;
      }
    }

    if (savedToken) {
      const savedApi = new ApiClient(savedToken);
      try {
        const savedMe = await savedApi.getMe();
        activatePlayerSession(
          savedToken,
          savedApi,
          savedMe,
          `That sign-in link didn't work - you're still signed in as ${savedMe.username}.`,
        );
        return;
      } catch (savedErr) {
        if (savedErr instanceof ApiError && savedErr.status === 401) {
          clearStoredToken();
        } else {
          renderLanding(`Unable to connect: ${apiErrorMessage(savedErr)}`);
          return;
        }
      }
    }

    renderLanding(
      "This sign-in link didn't work. Check that you copied the full link, or ask for a new one.",
    );
    return;
  }

  if (savedToken) {
    const savedApi = new ApiClient(savedToken);
    try {
      const savedMe = await savedApi.getMe();
      activatePlayerSession(savedToken, savedApi, savedMe);
      return;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearStoredToken();
        renderLanding(
          'Your saved sign-in link no longer works. A new link may have been created for your account - paste your latest link to sign in.',
        );
        return;
      }
      renderLanding(`Unable to connect: ${apiErrorMessage(err)}`);
      return;
    }
  }

  renderLanding();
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
