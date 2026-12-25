import { readFileSync } from 'node:fs';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

const db = process.env.OUTDRAW_E2E_DB || '/tmp/outdraw-e2e.db';
const rootToken = () => readFileSync(`${db}.token`, 'utf8').trim();
const apiBase = 'http://127.0.0.1:8080';

async function bootUrl(page: Page, url: string): Promise<void> {
  await page.goto('about:blank');
  await page.goto(url);
}

async function createPlayer(
  request: APIRequestContext,
  root: string,
  prefix: string,
): Promise<{ id: number; username: string; token: string }> {
  const username = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const res = await request.post(`${apiBase}/api/players`, {
    headers: { Authorization: `Bearer ${root}` },
    data: { username, is_root: false },
  });
  expect(res.ok()).toBeTruthy();
  const body = await res.json();
  return { id: body.id, username, token: body.secret_token };
}

async function createGame(
  request: APIRequestContext,
  token: string,
  title: string,
): Promise<number> {
  const res = await request.post(`${apiBase}/api/games`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { title },
  });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).id;
}

test('session persistence, URL scrubbing, clear errors and forget device', async ({
  page,
  request,
  browser,
}) => {
  const root = rootToken();
  const first = await createPlayer(request, root, 'session-one');
  const base = 'http://localhost:3000';

  await page.goto(`/#${first.token}`);
  await expect(page.locator('.folder-username')).toHaveText(first.username);
  expect(page.url()).not.toContain(first.token);
  expect(new URL(page.url()).hash).toBe('');
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBe(first.token);

  await page.reload();
  await expect(page.locator('.folder-username')).toHaveText(first.username);
  expect(page.url()).not.toContain(first.token);

  // Legacy query-string token links are ignored.
  const queryContext = await browser.newContext();
  const queryPage = await queryContext.newPage();
  await queryPage.goto(`${base}/?${first.token}`);
  await expect(queryPage.locator('.landing-card')).toBeVisible();
  await expect(queryPage.locator('.folder-username')).toHaveCount(0);
  await queryContext.close();

  // An invalid URL token preserves a valid saved session and explains why.
  await bootUrl(page, `${base}/#aaaaaaaaaaaaaaaaaaaaaa`);
  await expect(page.locator('.folder-username')).toHaveText(first.username);
  const signInPrompt = page.getByRole('alertdialog', { name: 'Sign-in link' });
  await expect(signInPrompt).toBeVisible();
  await expect(signInPrompt).toContainText(
    `That sign-in link didn't work - you're still signed in as ${first.username}.`,
  );
  const promptBox = await signInPrompt.boundingBox();
  const viewport = page.viewportSize();
  if (!promptBox || !viewport) throw new Error('Prompt or viewport missing');
  expect(Math.abs(promptBox.x + promptBox.width / 2 - viewport.width / 2)).toBeLessThan(4);
  expect(Math.abs(promptBox.y + promptBox.height / 2 - viewport.height / 2)).toBeLessThan(4);
  await signInPrompt.getByRole('button', { name: 'Continue' }).click();
  await expect(signInPrompt).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('');
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBe(first.token);

  // A valid URL token replaces the stored session.
  const second = await createPlayer(request, root, 'session-two');
  await bootUrl(page, `${base}/#${second.token}`);
  await expect(page.locator('.folder-username')).toHaveText(second.username);
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBe(second.token);
  await page.reload();
  await expect(page.locator('.folder-username')).toHaveText(second.username);

  // A revoked saved token is wiped and shows the saved-link error.
  const newLink = await request.post(`${apiBase}/api/players/${second.id}/new-token`, {
    headers: { Authorization: `Bearer ${root}` },
  });
  expect(newLink.ok()).toBeTruthy();
  await page.reload();
  await expect(page.locator('.landing-card')).toBeVisible();
  await expect(
    page.getByText('Your saved sign-in link no longer works.'),
  ).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBeNull();

  // Forget this device clears the saved token and returns to the landing page.
  const third = await createPlayer(request, root, 'session-three');
  await bootUrl(page, `${base}/#${third.token}`);
  await expect(page.locator('.folder-username')).toHaveText(third.username);
  await page.locator('button[title="Player settings"]').click();
  await expect(page.getByRole('dialog', { name: 'Player Settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Forget this device' }).click();
  await expect(page.locator('.landing-card')).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBeNull();
});

test('root view-as is read-only and Exit restores the root session', async ({
  page,
  request,
}) => {
  const root = rootToken();
  const bob = await createPlayer(request, root, 'view-bob');
  const gameTitle = `Bob Game ${Date.now()}`;
  const gameId = await createGame(request, bob.token, gameTitle);
  expect(gameId).toBeGreaterThan(0);

  await page.goto(`/#${root}`);
  await expect(page.locator('.folder-username')).toHaveText('admin');
  await expect(page.locator('.root-panel')).toBeVisible();

  await page.locator(`button[title="Settings for ${bob.username}"]`).click();
  await page.getByRole('button', { name: `View as ${bob.username}` }).click();
  const banner = page.locator('.view-as-banner');
  await expect(banner).toContainText(`Viewing as ${bob.username} (read-only)`);
  await expect(page.locator('.folder-username')).toHaveText(bob.username);
  const newGameBtn = page.getByRole('button', { name: 'New Game' });
  await expect(newGameBtn).toBeVisible();
  await expect(newGameBtn).toBeDisabled();
  await expect(page.locator('.root-panel')).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBe(root);

  // Settings are visible in view-as mode, but all editing controls are locked.
  await page.locator('button[title="Player settings"]').click();
  const playerSettings = page.getByRole('dialog', { name: 'Player Settings' });
  await expect(playerSettings).toBeVisible();
  await expect(playerSettings.locator('input.text-input')).toHaveAttribute('readonly', '');
  await expect(playerSettings.locator('button[title="Save username"]')).toBeDisabled();
  await expect(playerSettings.getByRole('button', { name: 'Copy my sign-in link' })).toBeDisabled();
  await expect(playerSettings.getByRole('button', { name: 'Create new link' })).toBeDisabled();
  await expect(playerSettings.getByRole('button', { name: 'Forget this device' })).toBeDisabled();
  await playerSettings.locator('button[title="Close"]').click();

  await page.locator('.game-card', { hasText: gameTitle }).click();
  await expect(page.locator('.draw-canvas')).toBeVisible();
  await expect(page.locator('.top-finish-btn')).toBeHidden();
  const gameSettingsBtn = page.locator('.game-top-left button[title^="Settings"]');
  await expect(gameSettingsBtn).toBeVisible();
  const readOnlyToolbar = page.locator('.bottom-bar .toolbar');
  await expect(readOnlyToolbar).toBeVisible();
  await expect(readOnlyToolbar.getByRole('button', { name: /^Pen/ })).toBeDisabled();
  await expect(readOnlyToolbar.getByRole('button', { name: /^Eraser/ })).toBeDisabled();
  expect(
    await page
      .locator('.draw-canvas')
      .evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('grab');

  await gameSettingsBtn.click();
  const readOnlySettings = page.getByRole('dialog', { name: 'Game Settings' });
  await expect(readOnlySettings).toBeVisible();
  await expect(readOnlySettings.locator('input.text-input').first()).toHaveAttribute('readonly', '');
  await expect(
    readOnlySettings.getByRole('button', { name: 'Create new spectator link' }),
  ).toBeDisabled();
  await expect(
    readOnlySettings.getByRole('button', { name: 'Delete Game' }),
  ).toBeDisabled();
  await expect(
    readOnlySettings.getByRole('button', { name: 'Copy spectator link' }),
  ).toBeEnabled();
  await readOnlySettings.locator('button[title="Close"]').click();

  // Exiting from the game reloads the current game as Root.
  await banner.getByRole('button', { name: 'Exit' }).click();
  await expect(page.locator('.view-as-banner')).toHaveCount(0);
  await expect(page.locator('.draw-canvas')).toBeVisible();
  await expect(page.locator('.top-title')).toHaveText(gameTitle);
  await expect(page.locator('.game-top-left button[title^="Settings"]')).toBeVisible();
  await page.locator('.game-top-left button[title="Your games"]').click();
  await expect(page.locator('.folder-username')).toHaveText('admin');

  // Exiting from the lobby returns to the Root folder.
  await page.locator(`button[title="Settings for ${bob.username}"]`).click();
  await page.getByRole('button', { name: `View as ${bob.username}` }).click();
  await expect(page.locator('.view-as-banner')).toBeVisible();
  await page.locator('.view-as-banner').getByRole('button', { name: 'Exit' }).click();
  await expect(page.locator('.view-as-banner')).toHaveCount(0);
  await expect(page.locator('.folder-username')).toHaveText('admin');
  await expect(page.locator('.root-panel')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New Game' })).toBeEnabled();

  // View-as state is in memory only; reloading returns to Root.
  await page.locator(`button[title="Settings for ${bob.username}"]`).click();
  await page.getByRole('button', { name: `View as ${bob.username}` }).click();
  await expect(page.locator('.view-as-banner')).toBeVisible();
  await page.reload();
  await expect(page.locator('.folder-username')).toHaveText('admin');
  await expect(page.locator('.view-as-banner')).toHaveCount(0);
});

test('non-root host settings gate and canvas cursor modes', async ({
  page,
  request,
}) => {
  const root = rootToken();
  const host = await createPlayer(request, root, 'host');
  await createGame(request, host.token, `Host Game ${Date.now()}`);

  await page.goto(`/#${host.token}`);
  const warnings: string[] = [];
  page.on('console', (msg) => {
    if (msg.text().includes('willReadFrequently')) warnings.push(msg.text());
  });
  const canvas = page.locator('.draw-canvas');
  await expect(page.locator('.game-view')).not.toHaveClass(/game-loading/);
  await expect(canvas).toBeVisible();
  await expect(canvas).toHaveClass(/brush-cursor/);

  await page.locator('.game-top-left button[title^="Settings"]').click();
  const gameSettings = page.getByRole('dialog', { name: 'Game Settings' });
  await expect(gameSettings).toBeVisible();
  await expect(
    gameSettings.getByText('Show erased strokes in animations'),
  ).toHaveCount(0);
  await expect(
    gameSettings.getByRole('heading', { name: 'Spectator Link' }),
  ).toBeVisible();
  await expect(
    gameSettings.getByRole('heading', { name: 'Sharing' }),
  ).toHaveCount(0);
  await expect(gameSettings.locator('.spectator-link-section input')).toHaveCount(0);
  await expect(
    gameSettings.getByRole('button', { name: 'Copy spectator link' }),
  ).toBeVisible();
  const createSpectatorBtn = gameSettings.getByRole('button', {
    name: 'Create new spectator link',
  });
  await expect(createSpectatorBtn).toBeVisible();
  await expect(createSpectatorBtn.locator('svg polyline')).not.toHaveCount(0);
  await createSpectatorBtn.click();
  const createConfirm = page.getByRole('dialog', {
    name: 'Create new spectator link',
  });
  await expect(createConfirm).toBeVisible();
  await createConfirm.getByRole('button', { name: 'Cancel' }).click();
  const transferBtn = gameSettings.getByRole('button', { name: 'Transfer Host' });
  await expect(transferBtn).toBeDisabled();
  await expect(transferBtn).toHaveAttribute(
    'title',
    'Invite another member to the game before transferring host.',
  );
  await gameSettings.locator('button[title="Close"]').click();

  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(center.x, center.y);
  expect(
    await canvas.evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('none');

  await page.keyboard.press('v');
  await expect(canvas).toHaveClass(/select-cursor/);
  expect(
    await canvas.evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('default');

  await page.keyboard.press('i');
  await expect(canvas).toHaveClass(/picker-cursor/);
  expect(
    await canvas.evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('none');
  await page.mouse.move(center.x + 8, center.y + 4);
  await page.mouse.move(center.x + 10, center.y + 6);

  // Middle-button drag repeatedly picks without triggering readback warnings.
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(center.x + 60, center.y + 20, { steps: 12 });
  await page.mouse.move(center.x - 50, center.y - 20, { steps: 12 });
  await page.mouse.up({ button: 'middle' });
  expect(warnings).toEqual([]);

  // Standalone zoom-reset and fit buttons stay removed; wheel zoom is handled
  // by the canvas without changing cursor mode.
  await expect(page.locator('.canvas-zoom-btn')).toHaveCount(0);
  await expect(page.locator('.canvas-recenter-btn')).toHaveCount(0);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await expect(canvas).toHaveClass(/picker-cursor/);

  await page.keyboard.press('b');
  await expect(canvas).toHaveClass(/brush-cursor/);
  await page.keyboard.down('Space');
  await page.mouse.down();
  await expect(canvas).toHaveClass(/is-panning/);
  expect(
    await canvas.evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('grabbing');
  await page.mouse.up();
  await page.keyboard.up('Space');
  await expect(canvas).not.toHaveClass(/is-panning/);
  expect(
    await canvas.evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('none');
});

test('root transfers host from game settings using only members', async ({
  page,
  request,
}) => {
  const root = rootToken();
  const bob = await createPlayer(request, root, 'transfer-bob');
  const carol = await createPlayer(request, root, 'transfer-carol');
  await createPlayer(request, root, 'transfer-nonmember');
  const title = `Transfer Game ${Date.now()}`;
  const gameId = await createGame(request, bob.token, title);
  const invite = await request.post(`${apiBase}/api/games/${gameId}/invite`, {
    headers: { Authorization: `Bearer ${bob.token}` },
    data: { username: carol.username, role: 'painter', create_if_missing: false },
  });
  expect(invite.ok()).toBeTruthy();
  const accept = await request.post(
    `${apiBase}/api/games/${gameId}/invitations/accept`,
    { headers: { Authorization: `Bearer ${carol.token}` } },
  );
  expect(accept.ok()).toBeTruthy();

  await page.goto(`/#${root}`);
  await expect(page.locator('.root-panel')).toBeVisible();
  const row = page.locator('.root-row', { hasText: title });
  await expect(row).toBeVisible();
  await expect(row.locator('button[title^="Transfer host"]')).toHaveCount(0);
  await row.locator('button[title="Open game"]').click();
  await expect(page.locator('.game-view')).not.toHaveClass(/game-loading/);
  await expect(page.locator('.top-title')).toHaveText(title);
  await page.locator('.game-top-left button[title^="Settings"]').click();
  const settings = page.getByRole('dialog', { name: 'Game Settings' });
  const transferBtn = settings.getByRole('button', { name: 'Transfer Host' });
  await expect(transferBtn).toBeEnabled();
  await transferBtn.click();

  const modal = page.getByRole('dialog', { name: 'Transfer Host' });
  await expect(modal).toBeVisible();
  const options = await modal.locator('select option').allTextContents();
  expect(options).toEqual([carol.username]);
  await modal.locator('select').selectOption(String(carol.id));
  await modal.getByRole('button', { name: 'Confirm Transfer' }).click();
  await expect(modal).toHaveCount(0);

  const metaRes = await request.get(`${apiBase}/api/games/${gameId}/meta`, {
    headers: { Authorization: `Bearer ${carol.token}` },
  });
  expect(metaRes.ok()).toBeTruthy();
  expect((await metaRes.json()).is_host).toBe(true);
});
