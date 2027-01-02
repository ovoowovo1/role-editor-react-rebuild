import { expect, test } from '@playwright/test';
import type { ColorBlockPreset } from '../src/data/colorBlocks';
import { expectNoPageErrors, watchPageErrors } from './editorSmoke.helpers';

const colorBlockPresets: ColorBlockPreset[] = Array.from({ length: 6 }, (_, index) => ({
  id: `layout-color-${index + 1}`,
  camp: 'royal',
  name: `Layout Color ${index + 1}`,
  label: `Layout Color ${index + 1}`,
  color: index % 2 ? '#101010' : '#f7f7f7',
  deco: []
}));

test('color block choices wrap into the next row without large vertical gaps', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.route('**/api/color-block-presets**', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(colorBlockPresets)
    });
  });

  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tab-color-block-button').click();
  await page.locator('.choice-list').evaluate(element => {
    const panel = element as HTMLElement;
    panel.style.width = '430px';
    panel.style.minWidth = '430px';
    panel.style.maxWidth = '430px';
  });
  await expect(page.locator('.color-block-choice')).toHaveCount(colorBlockPresets.length);

  const boxes = await page.locator('.color-block-choice').evaluateAll(items =>
    items.map(item => {
      const rect = item.getBoundingClientRect();
      return { top: rect.top, height: rect.height };
    })
  );
  const firstRowTop = boxes[0].top;
  const nextRowTop = Math.min(
    ...boxes
      .slice(1)
      .map(box => box.top)
      .filter(top => top > firstRowTop + 1)
  );

  expect(nextRowTop - firstRowTop).toBeGreaterThanOrEqual(boxes[0].height);
  expect(nextRowTop - firstRowTop).toBeLessThanOrEqual(boxes[0].height + 16);
  expectNoPageErrors(monitor);
});

test('choice list honors a user-resized width', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const choiceList = page.locator('.choice-list');
  await choiceList.evaluate(element => {
    (element as HTMLElement).style.width = '430px';
  });

  const resized = await choiceList.evaluate(element => {
    const style = getComputedStyle(element);
    return {
      flexBasis: style.flexBasis,
      resize: style.resize,
      width: element.getBoundingClientRect().width
    };
  });

  expect(resized.flexBasis).toBe('auto');
  expect(resized.resize).toBe('horizontal');
  expect(resized.width).toBeGreaterThan(420);
  expect(resized.width).toBeLessThan(440);
  expectNoPageErrors(monitor);
});

test('editor content disables browser text selection', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const selectionStyles = await page.locator('#root').evaluate(root => {
    const button = root.querySelector('button');
    const input = root.querySelector('input');
    return {
      root: getComputedStyle(root).userSelect,
      button: button ? getComputedStyle(button).userSelect : null,
      input: input ? getComputedStyle(input).userSelect : null
    };
  });

  expect(selectionStyles).toEqual({ root: 'none', button: 'none', input: 'text' });
  expectNoPageErrors(monitor);
});

test('top bar only scrolls at mobile widths', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const topBar = page.locator('.top-bar');
  await expect(topBar).toHaveCSS('overflow-x', 'hidden');
  await expect(topBar).toHaveCSS('overflow-y', 'hidden');

  await page.setViewportSize({ width: 700, height: 760 });
  await expect(topBar).toHaveCSS('overflow-x', 'auto');
  await expect(topBar).toHaveCSS('overflow-y', 'hidden');
  expectNoPageErrors(monitor);
});

test('top bar keyboard navigation switches between editor modes', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const decoTab = page.locator('[data-tab-mode="deco"]');
  await decoTab.focus();
  await page.keyboard.press('End');
  await expect(page.locator('[data-tab-mode="extra"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.extra-panel')).toBeVisible();

  await page.keyboard.press('Home');
  await expect(decoTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.choice-list')).toBeVisible();
  expectNoPageErrors(monitor);
});

test('loads color block presets only on first use and reuses them after switching tabs', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/color-block-presets**', async route => {
    requests++;
    await route.fulfill({ json: colorBlockPresets });
  });
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(page.locator('.choice-list')).toBeVisible();
  expect(requests).toBe(0);

  const colorTab = page.getByTestId('tab-color-block-button');
  await colorTab.click();
  await expect(page.locator('.color-block-choice')).toHaveCount(colorBlockPresets.length);
  expect(requests).toBe(1);
  await page.locator('[data-tab-mode="deco"]').click();
  await colorTab.click();
  await expect(page.locator('.color-block-choice')).toHaveCount(colorBlockPresets.length);
  expect(requests).toBe(1);
});

test('inserting a color block creates one collapsed group, preserves later layer numbers, indents children, and blocks 1:1 re-grouping', async ({ page }) => {
  const monitor = watchPageErrors(page);
  const populatedPresets: ColorBlockPreset[] = [
    {
      id: 'cb-blue',
      camp: 'royal',
      name: 'Blue Color Block',
      label: 'royal Blue',
      color: '#1d4ed8',
      deco: [
        { c: '001', x: 0, y: 0, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 10, y: 0, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 20, y: 0, sx: 1, sy: 1, r: 0 }
      ]
    }
  ];

  await page.route('**/api/color-block-presets**', async route => {
    await route.fulfill({ json: populatedPresets });
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tab-color-block-button').click();
  await page.locator('.color-block-choice').first().click();

  const groupRows = page.locator('[data-testid^="group-row-"]');
  await expect(groupRows).toHaveCount(1);
  await expect(groupRows.first()).toContainText('royal Blue');
  await expect(page.getByTestId('layer-row-head').locator('.layer-badge')).toHaveText('4');

  await groupRows.first().click();
  await expect(page.getByTestId('group-selected-button')).toBeDisabled();

  await page.locator('[data-testid^="group-toggle-"]').first().click();
  await expect(page.locator('.layer-row.group-child')).toHaveCount(3);
  const groupLeft = await groupRows.first().evaluate(el => el.getBoundingClientRect().left);
  const childLeft = await page
    .locator('.layer-row.group-child')
    .first()
    .evaluate(el => el.getBoundingClientRect().left);
  expect(childLeft).toBeGreaterThan(groupLeft + 6);
  expectNoPageErrors(monitor);
});
