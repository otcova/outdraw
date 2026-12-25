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


test('stroke size presets, default, and extreme custom sizes draw with exact f32 width', async ({
  page,
}) => {
  await openRoot(page);
  await createGame(page, `Stroke Sizes ${Date.now()}`);
  const sizeBtn = page.locator('button[title^="Stroke size:"]');
  await expect(sizeBtn).toHaveAttribute('title', /^Stroke size: 4( |$)/);

  await sizeBtn.click();
  const options = page.locator('.size-option');
  await expect(options).toHaveCount(6);
  expect(
    await options.evaluateAll((els) => els.map((el) => el.getAttribute('title'))),
  ).toEqual([
    'Stroke size 1',
    'Stroke size 2',
    'Stroke size 4',
    'Stroke size 8',
    'Stroke size 16',
    'Stroke size 32',
  ]);

  // The tiny custom width must neither round nor clamp to a larger value.
  const input = page.locator('.size-current-input');
  await input.fill('0.0001');
  await input.press('Enter');
  await expect(sizeBtn).toHaveAttribute('title', /^Stroke size: 0\.0001( |$)/);

  const canvas = page.locator('.draw-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const actionPromise = page.waitForRequest(
    (req) => req.method() === 'POST' && /\/api\/games\/\d+\/actions$/.test(req.url()),
  );
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  const request = await actionPromise;
  const body = request.postDataBuffer();
  if (!body) throw new Error('Missing action request body');
  expect(body[0]).toBe(0);
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  expect(dv.getFloat32(5, true)).toBeCloseTo(0.0001, 9);

  // Twelve orders of magnitude in each direction remain available.
  await sizeBtn.click();
  await input.fill('1e-12');
  await input.press('Enter');
  await expect(sizeBtn).toHaveAttribute('title', /^Stroke size: 1e-12( |$)/);
  await sizeBtn.click();
  await input.fill('1e12');
  await input.press('Enter');
  await expect(sizeBtn).toHaveAttribute('title', /^Stroke size: 1000000000000( |$)/);

  await sizeBtn.click();
  await page.locator('.size-option[title="Stroke size 8"]').click();
  await expect(sizeBtn).toHaveAttribute('title', /^Stroke size: 8( |$)/);
});

test('selection transform undo and redo act on the whole batch with one click', async ({
  page,
}) => {
  await openRoot(page);
  await createGame(page, `Selection Undo ${Date.now()}`);
  const canvas = page.locator('.draw-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const y = box.y + box.height * 0.5;
  const x0 = box.x + box.width * 0.35;
  const x1 = box.x + box.width * 0.55;

  const drawRequest = page.waitForRequest(
    (req) => req.method() === 'POST' && /\/api\/games\/\d+\/actions$/.test(req.url()),
  );
  await page.mouse.move(x0, y);
  await page.mouse.down();
  await page.mouse.move(x1, y + 8, { steps: 8 });
  await page.mouse.up();
  await drawRequest;
  const undo = page.locator('button[title^="Undo"]');
  const redo = page.locator('button[title^="Redo"]');
  await expect(undo).toBeEnabled();

  await page.keyboard.press('v');
  const midX = (x0 + x1) / 2;
  await page.mouse.click(midX, y + 4);
  await expect(canvas).toHaveClass(/select-cursor/);

  const batchPromise = page.waitForResponse(
    (res) => res.url().endsWith('/actions/batch') && res.request().method() === 'POST',
  );
  await page.mouse.move(midX, y + 4);
  await page.mouse.down();
  await page.mouse.move(midX + 90, y + 4, { steps: 8 });
  await page.mouse.up();
  const batchRes = await batchPromise;
  expect(batchRes.ok()).toBeTruthy();
  const batch = await batchRes.json();
  expect(batch.last_seq - batch.first_seq + 1).toBe(2);
  expect(batch.first_seq).toBe(1);
  await expect(undo).toBeEnabled();

  const undoPromise = page.waitForResponse(
    (res) => res.url().endsWith('/undo') && res.request().method() === 'POST',
  );
  await undo.click();
  const undoBody = await (await undoPromise).json();
  expect(undoBody.deleted_from_seq).toBe(1);
  expect(undoBody.deleted_count).toBe(2);
  await expect(redo).toBeEnabled();

  const redoBatchPromise = page.waitForResponse(
    (res) => res.url().endsWith('/actions/batch') && res.request().method() === 'POST',
  );
  await redo.click();
  const redoRes = await redoBatchPromise;
  expect(redoRes.ok()).toBeTruthy();
  const redoBatch = await redoRes.json();
  expect(redoBatch.first_seq).toBe(1);
  expect(redoBatch.last_seq).toBe(2);
  await expect(undo).toBeEnabled();

  // A single undo still reverts the redone operation as one group.
  const undoAgainPromise = page.waitForResponse(
    (res) => res.url().endsWith('/undo') && res.request().method() === 'POST',
  );
  await undo.click();
  expect((await (await undoAgainPromise).json()).deleted_count).toBe(2);
});

test('mouse wheel zooms while trackpad scroll pans', async ({ page }) => {
  await openRoot(page);
  await createGame(page, `Wheel Input ${Date.now()}`);
  const canvas = page.locator('.draw-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas has no bounding box');
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;

  // Draw a thick stroke to the right of center, then switch to select mode so
  // no pointer cursor overlay interferes with locating the ink.
  await page.mouse.move(centerX + 60, centerY);
  await page.mouse.down();
  await page.mouse.move(centerX + 140, centerY, { steps: 8 });
  await page.mouse.up();
  await page.locator('button[title^="Undo"]').waitFor({ state: 'visible' });
  await expect(page.locator('button[title^="Undo"]')).toBeEnabled();
  await page.keyboard.press('v');
  await page.mouse.move(box.x + 4, box.y + 4);

  const inkCenter = () =>
    canvas.evaluate((el: HTMLCanvasElement) => {
      const ctx = el.getContext('2d');
      if (!ctx) throw new Error('Missing 2D context');
      const { width, height } = el;
      const data = ctx.getImageData(0, 0, width, height).data;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width; x += 2) {
          const i = (y * width + x) * 4;
          if (data[i] < 100 && data[i + 1] < 100 && data[i + 2] < 110) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < 0) return null;
      const rect = el.getBoundingClientRect();
      const scaleX = rect.width / width;
      const scaleY = rect.height / height;
      return {
        x: ((minX + maxX) / 2) * scaleX,
        y: ((minY + maxY) / 2) * scaleY,
        width: (maxX - minX) * scaleX,
      };
    });

  await page.waitForTimeout(80);
  const initial = await inkCenter();
  expect(initial).not.toBeNull();
  if (!initial) return;
  expect(initial.x).toBeGreaterThan(box.width / 2 + 50);

  // Plain mouse wheel zooms around the pointer, so the off-center ink moves
  // farther from the canvas center and grows.
  await page.mouse.move(centerX, centerY);
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(120);
  const zoomed = await inkCenter();
  expect(zoomed).not.toBeNull();
  if (!zoomed) return;
  expect(zoomed.x).toBeGreaterThan(initial.x + 10);
  expect(zoomed.width).toBeGreaterThan(initial.width + 2);

  // Wait past the gesture lock, then send a small trackpad delta. It pans
  // rather than zooms, moving the ink down without moving it horizontally.
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.waitForTimeout(220);
  await canvas.dispatchEvent('wheel', {
    deltaX: 0,
    deltaY: 30,
    deltaMode: 0,
    clientX: centerX,
    clientY: centerY,
    bubbles: true,
    cancelable: true,
  });
  await page.waitForTimeout(120);
  const panned = await inkCenter();
  expect(panned).not.toBeNull();
  if (!panned) return;
  expect(panned.y).toBeLessThan(zoomed.y - 10);
  expect(Math.abs(panned.x - zoomed.x)).toBeLessThan(3);
});
