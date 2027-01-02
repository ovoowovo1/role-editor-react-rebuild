import fs from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { expectNoPageErrors, importRoleFile, makeEditorSmokeRole, watchPageErrors, writeRoleFixture } from './editorSmoke.helpers';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

test('exports a valid PNG image with mode, scale, and background controls', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'export-png-source', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  await page.getByTestId('menu-file').click();
  await page.getByTestId('export-png-button').click();

  await expect(page.getByTestId('export-png-trim-checkbox')).toBeVisible();
  await page.getByTestId('export-png-bg-select').selectOption('dark');
  await expect(page.getByTestId('export-png-trim-checkbox')).toBeHidden();

  await page.getByTestId('export-png-bg-select').selectOption('transparent');
  await expect(page.getByTestId('export-png-trim-checkbox')).toBeVisible();
  await page.getByTestId('export-png-mode-select').selectOption('showcase');
  await expect(page.getByTestId('export-png-trim-checkbox')).toBeHidden();

  await page.getByTestId('export-png-mode-select').selectOption('single');
  await page.getByTestId('export-png-scale-select').selectOption('1');

  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('export-png-submit-button').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.png$/i);

  const filePath = testInfo.outputPath('exported-role.png');
  await download.saveAs(filePath);
  const bytes = await fs.readFile(filePath);
  expect(bytes.length).toBeGreaterThan(100);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expectNoPageErrors(monitor);
});

test('converts an uploaded PNG in Extra Image-to-TWRole, inserts layers, and undoes cleanly', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const pngPath = path.join(testInfo.outputDir, 'solid-red-8x8.png');
  await fs.mkdir(testInfo.outputDir, { recursive: true });
  await fs.writeFile(pngPath, makeSolidPng(8, 8, 220, 40, 40));

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-image-to-twrole-button').click();

  const fileInput = page.locator('#extra-panel-image-to-twrole input[type="file"]');
  await fileInput.setInputFiles(pngPath);

  const convertButton = page.locator('#extra-panel-image-to-twrole .extra-actions button.save');
  await expect(convertButton).toBeEnabled();
  await convertButton.click();

  const insertButton = page.locator('#extra-panel-image-to-twrole .extra-actions button').nth(1);
  await expect(insertButton).toBeEnabled({ timeout: 20000 });
  await insertButton.click();

  const layerCountBadge = page.locator('.layer-list-title span');
  await expect.poll(async () => Number((await layerCountBadge.textContent())?.trim() ?? '0')).toBeGreaterThan(1);

  await page.getByTestId('undo-button').click();
  await expect(layerCountBadge).toHaveText('1');
  expectNoPageErrors(monitor);
});

test('draws a brush fill stroke on stage, fills into layers, and clears brush points', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-image-to-twrole-button').click();

  await page.locator('.extra-mode-switch button').nth(1).click();
  const drawButton = page.locator('.extra-brush-actions button').first();
  const clearButton = page.locator('.extra-brush-actions button').nth(1);
  await expect(clearButton).toBeDisabled();
  await drawButton.click();

  const canvas = page.locator('.pixi-host canvas').first();
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Expected stage canvas bounding box.');

  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - 20, cy - 10);
  await page.mouse.down();
  await page.mouse.move(cx + 20, cy + 10, { steps: 6 });
  await page.mouse.up();

  await expect(clearButton).toBeEnabled();
  const fillButton = page.locator('#extra-panel-image-to-twrole .extra-actions button.save').last();
  await expect(fillButton).toBeEnabled();
  await fillButton.click();

  const layerCountBadge = page.locator('.layer-list-title span');
  await expect.poll(async () => Number((await layerCountBadge.textContent())?.trim() ?? '0'), { timeout: 20000 }).toBeGreaterThan(1);

  await clearButton.click();
  await expect(clearButton).toBeDisabled();
  expectNoPageErrors(monitor);
});

test('adds a reference image, adjusts opacity/scale/position, toggles visibility/lock, and deletes it', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const pngPath = path.join(testInfo.outputDir, 'ref-blue-16x16.png');
  await fs.mkdir(testInfo.outputDir, { recursive: true });
  await fs.writeFile(pngPath, makeSolidPng(16, 16, 40, 120, 220));

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-reference-image-button').click();

  await page.locator('#extra-panel-reference-image input[type="file"]').setInputFiles(pngPath);
  await page.getByTestId('extra-add-reference-image-button').click();

  const refRow = page.locator('.layer-row.reference-image-row').first();
  await expect(refRow).toBeVisible();
  await refRow.click();

  const opacityInput = page.getByTestId('reference-image-opacity-number');
  const scaleInput = page.getByTestId('reference-image-scale-number');
  const posXInput = page.getByTestId('reference-image-pos-x-number');
  await expect(opacityInput).toBeVisible();

  await opacityInput.fill('0.5');
  await opacityInput.press('Enter');
  await scaleInput.fill('1.5');
  await scaleInput.press('Enter');
  await posXInput.fill('12');
  await posXInput.press('Enter');

  const visibilityBtn = refRow.locator('[data-testid^="reference-image-visibility-"]');
  const lockBtn = refRow.locator('[data-testid^="reference-image-lock-"]');
  const deleteBtn = refRow.locator('[data-testid^="reference-image-delete-"]');

  await visibilityBtn.click();
  await expect(refRow).toHaveClass(/muted/);
  await visibilityBtn.click();
  await expect(refRow).not.toHaveClass(/muted/);

  await lockBtn.click();
  await expect(deleteBtn).toBeDisabled();
  await expect(opacityInput).toBeDisabled();

  await lockBtn.click();
  await expect(deleteBtn).toBeEnabled();
  await deleteBtn.click();
  await expect(page.locator('.layer-row.reference-image-row')).toHaveCount(0);
  expectNoPageErrors(monitor);
});
