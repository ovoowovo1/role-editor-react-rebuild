import { expect, type Page } from '@playwright/test';

export async function openBlackFillPanel(page: Page, options: { camp?: string; addInitialDeco?: boolean } = {}): Promise<{ cx: number; cy: number }> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  if (options.camp) {
    await page.getByLabel('陣營').selectOption(options.camp, { timeout: 15_000 });
  }
  if (options.addInitialDeco) {
    await page.locator('[data-tab-mode="deco"]').click();
    await page.locator('.choice-block').first().click();
  }
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  return stageCenter(page);
}

export async function stageCenter(page: Page): Promise<{ cx: number; cy: number }> {
  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }
  return { cx: box.x + box.width / 2, cy: box.y + box.height / 2 };
}

export async function pinOffsets(page: Page, center: { cx: number; cy: number }, offsets: ReadonlyArray<readonly [number, number]>): Promise<void> {
  for (const [dx, dy] of offsets) {
    await page.mouse.click(center.cx + dx, center.cy + dy);
  }
}

export async function pinRectZone(
  page: Page,
  center: { cx: number; cy: number },
  zone: 'target' | 'dump',
  dx: number,
  dy: number,
  expectCount = true
): Promise<void> {
  if (zone === 'dump') await page.getByTestId('black-fill-zone-dump').click();
  await pinOffsets(page, center, [
    [-dx, -dy],
    [dx, -dy],
    [dx, dy],
    [-dx, dy]
  ]);
  if (expectCount) {
    await expect(page.getByTestId(`black-fill-zone-${zone}`)).toContainText('(4)');
  }
}
