import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';

const db = process.env.OUTDRAW_E2E_DB || '/tmp/outdraw-e2e.db';
const rootToken = () => readFileSync(`${db}.token`, 'utf8').trim();
const apiBase = 'http://127.0.0.1:8080';

async function openRoot(page: Page): Promise<void> {
  await page.goto(`/#${rootToken()}`);
  await expect(page.locator('.folder-username')).toHaveText('admin');
}

async function createGame(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: 'New Game' }).click();
  await page.locator('.new-game-form input').fill(title);
  await page.getByRole('button', { name: 'Create Game' }).click();
  await expect(page.locator('.game-view')).not.toHaveClass(/game-loading/);
  await expect(page.locator('.draw-canvas')).toBeVisible();
}

test('login, create game, draw, undo/redo, finish and mural', async ({ page }) => {
  await openRoot(page);
  await createGame(page, 'E2E Drawing');
  const canvas = page.locator('.draw-canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');

  for (const y of [0.42, 0.55]) {
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * y + 15, { steps: 6 });
    await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);
  }
  await expect(page.locator('.top-finish-btn')).toBeVisible();

  const undo = page.locator('button[title^="Undo"]');
  const redo = page.locator('button[title^="Redo"]');
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(redo).toBeEnabled();
  await redo.click();
  await expect(undo).toBeEnabled();

  await expect(page.locator('.canvas-recenter-btn')).toHaveCount(0);
  await expect(page.locator('.canvas-zoom-btn')).toHaveCount(0);

  await page.locator('.top-finish-btn').click();
  await expect(page.locator('.viewfinder-frame')).toBeVisible();
  const cameraTools = page.locator('.toolbar.camera-mode .camera-tools button');
  await expect(cameraTools).toHaveCount(3);
  await expect(cameraTools.nth(0)).toHaveAttribute('title', 'Back to drawing');
  await expect(cameraTools.nth(1)).toContainText('Finish drawing');
  await expect(cameraTools.nth(2)).toContainText('Fit drawing');
  await expect(cameraTools.nth(2).locator('svg circle')).toHaveCount(0);
  await cameraTools.nth(2).click();
  await expect(page.locator('.viewfinder-frame')).toBeVisible();
  await page.getByRole('button', { name: 'Finish drawing' }).last().click();
  await expect(page.locator('.viewfinder-frame')).toBeHidden();
  await expect(page.locator('.top-finish-btn')).toBeHidden();

  await page.locator('button[title^="Mural"]').click();
  const card = page.locator('.mural-card');
  await expect(card).toHaveCount(1);
  await expect(card.locator('.mural-author')).toHaveText('admin');
  await expect(card.locator('.mural-card-download')).toBeVisible();
  await expect(page.locator('.mural-export-btn')).toHaveCount(0);
  await expect(page.locator('.mural-download-btn')).toBeVisible();

  // Card download opens the single-drawing panel with preview and formats.
  await card.locator('.mural-card-download').click();
  const downloadDialog = page.getByRole('dialog', { name: 'Download' });
  await expect(downloadDialog).toBeVisible();
  await expect(downloadDialog.locator('.download-scope-select')).toHaveValue('single');
  await expect(downloadDialog.locator('.download-drawing-field')).toBeVisible();
  await expect(downloadDialog.locator('.download-preview-canvas')).toBeVisible();
  expect(
    await downloadDialog.locator('.download-format-select option').allTextContents(),
  ).toEqual(['PNG', 'JPG', 'WebP', 'SVG']);
  await downloadDialog.locator('.download-format-select').selectOption('svg');
  const [singleDownload] = await Promise.all([
    page.waitForEvent('download'),
    downloadDialog.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(singleDownload.suggestedFilename()).toBe('outdraw-admin-1.svg');
  await expect(downloadDialog).toBeHidden();

  // Header download opens the panel in all-drawings mode.
  await page.locator('.mural-download-btn').click();
  await expect(downloadDialog).toBeVisible();
  await expect(downloadDialog.locator('.download-scope-select')).toHaveValue('all');
  await expect(downloadDialog.locator('.download-drawing-field')).toBeHidden();
  await expect(downloadDialog.locator('.download-preview-item')).toHaveCount(1);
  await downloadDialog.locator('.download-format-select').selectOption('jpg');
  const [allDownload] = await Promise.all([
    page.waitForEvent('download'),
    downloadDialog.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(allDownload.suggestedFilename()).toBe('outdraw-admin-1.jpg');
  await expect(downloadDialog).toBeHidden();

  // Comic scope previews and downloads one composed image.
  await page.locator('.mural-download-btn').click();
  await expect(downloadDialog).toBeVisible();
  await downloadDialog.locator('.download-scope-select').selectOption('comic');
  await expect(downloadDialog.locator('.download-preview-comic')).toBeVisible();
  await downloadDialog.locator('.download-format-select').selectOption('svg');
  const [comicDownload] = await Promise.all([
    page.waitForEvent('download'),
    downloadDialog.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(comicDownload.suggestedFilename()).toBe('outdraw-e2e-drawing-comic.svg');
  await expect(downloadDialog).toBeHidden();
});

test('share viewer is read-only and sees only its game', async ({ page, request }) => {
  const headers = { Authorization: `Bearer ${rootToken()}` };
  const gameA = await request.post(`${apiBase}/api/games`, {
    headers,
    data: { title: 'Shared Game' },
  });
  expect(gameA.ok()).toBeTruthy();
  const idA = (await gameA.json()).id as number;
  const gameB = await request.post(`${apiBase}/api/games`, {
    headers,
    data: { title: 'Private Game' },
  });
  expect(gameB.ok()).toBeTruthy();
  const metaA = await (await request.get(`${apiBase}/api/games/${idA}/meta`, { headers })).json();
  await page.goto(`/#${metaA.share_token}`);
  await expect(page.locator('.game-view')).not.toHaveClass(/game-loading/);
  await expect(page.locator('.top-title')).toHaveText('Shared Game');
  await expect(page.locator('.draw-canvas')).toBeVisible();
  await expect(page.locator('.canvas-recenter-btn')).toHaveCount(0);
  await expect(page.locator('.canvas-zoom-btn')).toHaveCount(0);
  await expect(page.locator('.game-top-left button[title="Settings"]')).toHaveCount(0);
  await expect(page.locator('.top-finish-btn')).toBeHidden();
  await expect(page.getByText('Private Game')).toHaveCount(0);
});

test('mobile 360x740 layout has no horizontal overflow', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const page = await context.newPage();
  await openRoot(page);
  await createGame(page, 'Mobile Game');
  await expect(page.locator('.draw-canvas')).toBeVisible();
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
  await expect(page.locator('.canvas-recenter-btn')).toHaveCount(0);
  await expect(page.locator('.canvas-zoom-btn')).toHaveCount(0);
  await context.close();
});

test('game loading uses a matching placeholder and delays loading text', async ({
  page,
  request,
}) => {
  const root = rootToken();
  const title = `Loading Game ${Date.now()}`;
  const created = await request.post(`${apiBase}/api/games`, {
    headers: { Authorization: `Bearer ${root}` },
    data: { title },
  });
  expect(created.ok()).toBeTruthy();
  const gameId = (await created.json()).id as number;

  await page.route(`**/api/games/${gameId}/meta`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.continue();
  });
  await openRoot(page);
  await page.locator('.game-card', { hasText: title }).click();
  const view = page.locator('.game-view');
  await expect(view).toHaveClass(/game-loading/);
  await expect(page.locator('.loading-top-left')).toBeVisible();
  await expect(page.locator('.loading-dock-shape')).toBeVisible();
  await page.waitForTimeout(250);
  await expect(page.locator('.game-loading-label')).toHaveCount(0);
  await expect(page.getByText('No drawings')).toHaveCount(0);
  await expect(page.locator('.game-loading-label')).toHaveText('Loading…');
  await expect(view).not.toHaveClass(/game-loading/);
  await expect(page.locator('.top-title')).toHaveText(title);
  await expect(page.locator('.game-loading-shell')).toHaveCount(0);
});
