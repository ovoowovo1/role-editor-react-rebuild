import { expect, test } from '@playwright/test';
import { expectNoPageErrors, watchPageErrors } from './editorSmoke.helpers';

/**
 * Real-browser quality gate mirroring a user pinning an angled multi-pin outline
 * (diagonal edges + interior dump pocket), running the real Web Worker + WASM
 * solver through coverage >= 99.0%, toggling Reduce Deco mode, live-adjusting the
 * micro-drop budget, and applying back to the editor with zero spills and zero errors.
 */
test('black fill quality gate: angled multi-pin reaches >=99.0%, reduces cleanly, zero spill', async ({ page }) => {
  test.setTimeout(300_000);
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  await page.getByLabel('陣營').selectOption('third', { timeout: 15_000 });
  await page.locator('[data-tab-mode="extra"]').click();
  await expect(page.getByTestId('extra-entry-chooser')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  await expect(page.getByTestId('black-area-fill-panel')).toBeVisible();

  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  // 1. Pin a realistic-scale angled 6-pin hexagon (~60px spacing so pins never collide on click).
  const targetPins: Array<[number, number]> = [
    [0, -62],
    [54, -31],
    [54, 31],
    [0, 62],
    [-54, 31],
    [-54, -31]
  ];
  for (const [dx, dy] of targetPins) {
    await page.mouse.click(cx + dx, cy + dy);
  }
  await expect(page.getByTestId('black-fill-zone-target')).toContainText('(6)');

  // 2. Pin an interior 4-pin dump pocket.
  await page.getByTestId('black-fill-zone-dump').click();
  for (const [dx, dy] of [[-14, -14], [14, -14], [14, 14], [-14, 14]]) {
    await page.mouse.click(cx + dx, cy + dy);
  }
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(4)');

  // 3. Start real Worker + WASM solver.
  await page.getByTestId('black-fill-generate-button').click();
  const stopApplyBtn = page.getByTestId('black-fill-stop-apply');
  await expect(stopApplyBtn).toBeEnabled({ timeout: 30_000 });
  const covStat = page.getByTestId('black-fill-stat-coverage');
  const layerStat = page.getByTestId('black-fill-stat-layers');
  const spillStat = page.getByTestId('black-fill-stat-spill');
  await expect(covStat).toBeVisible();

  const readNumber = async (locator: typeof covStat) => {
    const raw = (await locator.textContent()) ?? '0';
    return parseFloat(raw.replace(/[^0-9.]/g, '')) || 0;
  };

  // HARD GATE 1: Coverage MUST climb past 99.0% (catches 94% stall regressions!).
  await expect
    .poll(async () => {
      const cov = await readNumber(covStat);
      const layers = await readNumber(layerStat);
      console.log(`[E2E progress] cov=${cov.toFixed(2)}% layers=${layers}`);
      return cov;
    }, { timeout: 120_000, intervals: [3000] })
    .toBeGreaterThanOrEqual(99.0);
  await expect(spillStat).toHaveText('0 px');
  const covAtGate1 = await readNumber(covStat);
  const layersAtGate1 = await readNumber(layerStat);
  expect(layersAtGate1).toBeGreaterThan(0);
  expect(layersAtGate1).toBeLessThanOrEqual(240);

  // HARD GATE 2: Switch to Reduce Deco mode + live-adjust micro-drop budget to 0.15%.
  const toggleModeBtn = page.getByTestId('black-fill-toggle-mode');
  if (await toggleModeBtn.isEnabled()) {
    const label = (await toggleModeBtn.textContent()) ?? '';
    if (label.includes('精簡') || label.includes('Reduce')) {
      await toggleModeBtn.click();
    }
  }
  await page.waitForTimeout(3_000);
  await expect(spillStat).toHaveText('0 px');
  // Snapshot baseline AFTER mode switch settles so an in-flight coverage win isn't miscounted as compact growth.
  const covBeforeCompact = await readNumber(covStat);
  const layersBeforeCompact = await readNumber(layerStat);
  console.log(`[E2E compact start] cov=${covBeforeCompact.toFixed(2)}% layers=${layersBeforeCompact} (gate1: ${covAtGate1.toFixed(2)}% / ${layersAtGate1})`);

  const compactDropInput = page.getByTestId('black-fill-compact-drop');
  await compactDropInput.fill('0.15');
  const layerTarget = Math.max(50, Math.min(85, layersBeforeCompact - 5));
  await expect
    .poll(async () => {
      const cov = await readNumber(covStat);
      const layers = await readNumber(layerStat);
      console.log(`[E2E compact progress] cov=${cov.toFixed(2)}% layers=${layers} (target <= ${layersBeforeCompact - 5} or <= 85)`);
      return layers <= layersBeforeCompact - 5 || layers <= 85;
    }, { timeout: 45_000, intervals: [3000] })
    .toBe(true);

  await expect(spillStat).toHaveText('0 px');
  const covAfterCompact = await readNumber(covStat);
  const layersAfterCompact = await readNumber(layerStat);
  console.log(`[E2E compact final] cov=${covAfterCompact.toFixed(2)}% layers=${layersAfterCompact} (target ref <= ${layerTarget})`);
  expect(covAfterCompact).toBeGreaterThanOrEqual(covBeforeCompact - 0.2);
  expect(layersAfterCompact <= layersBeforeCompact - 5 || layersAfterCompact <= 85).toBe(true);

  // HARD GATE 3: Apply cleanly to editor & confirm post-apply resume UI.
  await stopApplyBtn.click();
  await expect(page.getByTestId('black-fill-stats')).toBeVisible({ timeout: 20_000 });
  await expect(spillStat).toHaveText('0 px');
  expect(await page.locator('[data-testid^="layer-row-"]').count()).toBeGreaterThan(1);
  await expect(page.getByTestId('black-fill-resume-compact')).toBeVisible();
  expectNoPageErrors(monitor);
});
