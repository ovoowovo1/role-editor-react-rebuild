import { expect, test } from '@playwright/test';
import { expectNoPageErrors, watchPageErrors } from './editorSmoke.helpers';

test('black area fill workflow: 4-strategy parallel race with 2x2 live left-panel preview and stop-and-apply', async ({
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

  // Verify targetCoverage slider defaults to 100% and old precision controls are absent
  await expect(page.getByTestId('black-fill-target-coverage')).toHaveValue('100');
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

  // 5. Start 4-strategy parallel fill
  await page.getByTestId('black-fill-generate-button').click();

  // 6. Verify 2x2 live preview grid renders all 4 strategy cards and 4 canvases
  await expect(page.getByTestId('black-fill-preview-grid')).toBeVisible({ timeout: 20_000 });
  for (const id of ['edge-flush', 'block-tiling', 'outside-in', 'wavefront-lns']) {
    await expect(page.getByTestId(`black-fill-strategy-card-${id}`)).toBeVisible();
  }

  const stopApplyBtn = page.getByTestId('black-fill-stop-apply');
  await expect(stopApplyBtn).toBeEnabled({ timeout: 25_000 });

  // Right-side LayerList stays unpolluted while running
  const layerRows = page.locator('[data-testid^="layer-row-"]');
  expect(await layerRows.count()).toBe(1);

  // Clicking a strategy tile switches manual selection; clicking Auto Champion re-enables auto mode
  await page.getByTestId('black-fill-strategy-card-block-tiling').click();
  await expect(page.getByTestId('black-fill-strategy-card-block-tiling')).toHaveAttribute('data-selected', 'true');
  await page.getByTestId('black-fill-auto-champion').click();

  // 7. Stop & Apply current best result
  await stopApplyBtn.click();

  await expect(page.getByTestId('black-fill-stats')).toBeVisible({ timeout: 20_000 });
  const layerCountText = await page.getByTestId('black-fill-stat-layers').textContent();
  expect(Number(layerCountText?.replace(/,/g, '') ?? 0)).toBeGreaterThan(0);
  await expect(page.getByTestId('black-fill-stat-spill')).toHaveText('0 px');
  await expect(page.getByTestId('black-fill-stat-leak')).toHaveText('0 px');

  // 8. Verify layers were inserted into the right-side LayerList
  expect(await layerRows.count()).toBeGreaterThan(1);

  expectNoPageErrors(monitor);
});
