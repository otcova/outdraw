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
  await expect(page.locator('.app-notice')).toContainText(
    `still signed in as ${first.username}`,
  );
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
  await expect(page.getByRole('button', { name: 'New Game' })).toHaveCount(0);
  await expect(page.locator('.root-panel')).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem('outdraw.playerToken')),
  ).toBe(root);

  await page.locator('.game-card', { hasText: gameTitle }).click();
  await expect(page.locator('.draw-canvas')).toBeVisible();
  await expect(page.locator('.top-finish-btn')).toBeHidden();
  await expect(
    page.locator('.game-top-left button[title^="Settings"]'),
  ).toBeHidden();
  await expect(page.locator('.bottom-bar .toolbar')).toBeHidden();
  expect(
    await page
      .locator('.draw-canvas')
      .evaluate((el) => getComputedStyle(el).cursor),
  ).toBe('grab');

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
  await expect(page.getByRole('button', { name: 'New Game' })).toBeVisible();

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
  const canvas = page.locator('.draw-canvas');
  await expect(canvas).toBeVisible();
  await expect(canvas).toHaveClass(/brush-cursor/);

  await page.locator('.game-top-left button[title^="Settings"]').click();
  const gameSettings = page.getByRole('dialog', { name: 'Game Settings' });
  await expect(gameSettings).toBeVisible();
  await expect(
    gameSettings.getByText('Show erased strokes in animations'),
  ).toHaveCount(0);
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
