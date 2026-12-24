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

  await page.locator('.top-finish-btn').click();
  await expect(page.locator('.viewfinder-frame')).toBeVisible();
  await page.getByRole('button', { name: 'Finish drawing' }).last().click();
  await expect(page.locator('.viewfinder-frame')).toBeHidden();
  await expect(page.locator('.top-finish-btn')).toBeHidden();

  await page.locator('button[title^="Mural"]').click();
  await expect(page.locator('.mural-card')).toHaveCount(1);
  await expect(page.locator('.mural-export-btn', { hasText: 'PNG' })).toBeVisible();
  await expect(page.locator('.mural-export-btn', { hasText: 'SVG' })).toBeVisible();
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
  await expect(page.locator('.top-title')).toHaveText('Shared Game');
  await expect(page.locator('.draw-canvas')).toBeVisible();
  await expect(page.locator('.canvas-recenter-btn')).toBeVisible();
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
  await expect(page.locator('.canvas-recenter-btn')).toBeVisible();
  await context.close();
});
