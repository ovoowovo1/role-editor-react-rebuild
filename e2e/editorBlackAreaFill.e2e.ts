import { expect, test } from '@playwright/test';
import { expectNoPageErrors, watchPageErrors } from './editorSmoke.helpers';

test('black area fill workflow: V3 verified preview, cancel, apply and replace', async ({
  page
}) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  // 1. Open Extra -> Black Area Fill
  await page.locator('[data-tab-mode="extra"]').click();
  await expect(page.getByTestId('extra-entry-chooser')).toBeVisible();
  await page.getByTestId('extra-entry-black-area-fill-button').click();

  const panel = page.getByTestId('black-area-fill-panel');
  await expect(panel).toBeVisible();

  // Verify targetCoverage slider defaults to 99% and old precision controls are absent
  await expect(page.getByTestId('black-fill-target-coverage')).toHaveValue('99');
  const budget = page.getByTestId('black-fill-preferred-layers');
  await expect(budget).toHaveValue('40');
  await page.getByTestId('black-fill-target-coverage').press('End');
  await expect(budget).toBeDisabled();
  await page.getByTestId('black-fill-target-coverage').press('ArrowLeft');
  await expect(budget).toBeEnabled();
  await expect(page.getByTestId('black-fill-precision-coarse')).toHaveCount(0);

  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }

  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  // 2. Pin 4 corners for outer Black Target zone (large blue polygon)
  const targetCorners: Array<[number, number]> = [
    [cx - 75, cy - 60],
    [cx + 75, cy - 60],
    [cx + 75, cy + 60],
    [cx - 75, cy + 60]
  ];
  for (const [x, y] of targetCorners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-zone-target')).toContainText('(4)');

  // 3. Switch to Non-Black Dump zone: clicking OUTSIDE the blue polygon must be ignored!
  await page.getByTestId('black-fill-zone-dump').click();
  await page.mouse.click(cx - 120, cy - 100);
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(0)');

  // 4. Pin 4 corners STRICTLY INSIDE the blue polygon for the orange dump pocket
  const dumpCorners: Array<[number, number]> = [
    [cx - 44, cy - 20],
    [cx - 10, cy - 20],
    [cx - 10, cy + 20],
    [cx - 44, cy + 20]
  ];
  for (const [x, y] of dumpCorners) {
    await page.mouse.click(x, y);
  }
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(4)');

  // Nothing should appear in the document until a verified layout is applied.
  await page.getByTestId('black-fill-generate-button').click();
  await expect(page.getByTestId('black-fill-v2-preview')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('black-fill-preview-grid')).toHaveCount(0);
  const stopApplyBtn = page.getByTestId('black-fill-stop-apply');
  await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
  await expect(page.getByTestId('black-fill-original-layers')).toBeVisible();
  await expect(page.getByTestId('black-fill-saved-layers')).toBeVisible();

  // Right-side LayerList stays unpolluted while running
  const layerRows = page.locator('[data-testid^="layer-row-"]');
  expect(await layerRows.count()).toBe(1);

  await page.getByTestId('black-fill-highlight-gaps').uncheck();
  await page.getByTestId('black-fill-cancel').click();
  await expect(page.getByTestId('black-fill-v2-preview')).toHaveCount(0);
  await expect(layerRows).toHaveCount(1);
  // Apply the last verified result while exact-mode search is still running.
  await page.getByTestId('black-fill-target-coverage').press('End');
  await expect(budget).toBeDisabled();
  await page.getByTestId('black-fill-generate-button').click();
  await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
  await stopApplyBtn.click();

  await expect(page.getByTestId('black-fill-stats')).toBeVisible({ timeout: 20_000 });
  const layerCountText = await page.getByTestId('black-fill-stat-layers').textContent();
  expect(Number(layerCountText?.replace(/,/g, '') ?? 0)).toBeGreaterThan(0);
  const original = Number(await page.getByTestId('black-fill-original-layers').textContent());
  const saved = Number(await page.getByTestId('black-fill-saved-layers').textContent());
  expect(original - saved).toBe(Number(layerCountText));
  expect(saved).toBeGreaterThanOrEqual(0);
  await expect(page.getByTestId('black-fill-stat-spill')).toHaveText('0 px');
  const leak = await page.getByTestId('black-fill-stat-leak').textContent();
  expect(parseFloat(leak!)).toBeLessThanOrEqual(0.5);

  // 8. Verify layers were inserted into the right-side LayerList
  expect(await layerRows.count()).toBeGreaterThan(1);

  if (Number(layerCountText) > 1) {
    await page.getByTestId('black-fill-generate-button').click();
    await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });
    await stopApplyBtn.click();
    const newCount = Number(await page.getByTestId('black-fill-stat-layers').textContent());
    await expect(layerRows).toHaveCount(newCount + 1);
  }
  expectNoPageErrors(monitor);
});
