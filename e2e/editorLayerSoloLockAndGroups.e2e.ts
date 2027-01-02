import { expect, test } from '@playwright/test';
import type { ColorBlockPreset } from '../src/data/colorBlocks';
import {
  downloadJsonExport,
  expectNoPageErrors,
  firstGroupId,
  importRoleFile,
  makeEditorSmokeRole,
  readLegacyPayload,
  watchPageErrors,
  writeRoleFixture
} from './editorSmoke.helpers';

test('solo mode isolates layers and groups, shows PNG export solo notice, and clears via banner', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'solo-flow', makeEditorSmokeRole(3));

  await importRoleFile(page, fixture, 3);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  const groupId = await firstGroupId(page);

  await page.getByTestId('layer-solo-e2e-deco-3').click();
  await expect(page.getByTestId('layer-solo-e2e-deco-3')).toHaveClass(/active/);
  await expect(page.getByTestId(`group-row-${groupId}`)).toHaveClass(/solo-dimmed/);
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/solo-dimmed/);
  await expect(page.getByTestId('clear-all-solo-button')).toBeVisible();

  await page.getByTestId('menu-file').click();
  await page.getByTestId('export-png-button').click();
  await expect(page.getByTestId('export-png-solo-notice')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('export-png-submit-button')).toBeHidden();

  await page.getByTestId('clear-all-solo-button').click();
  await expect(page.getByTestId('clear-all-solo-button')).toBeHidden();
  await expect(page.locator('.solo-dimmed')).toHaveCount(0);

  await page.getByTestId(`group-solo-${groupId}`).click();
  await expect(page.getByTestId(`group-solo-${groupId}`)).toHaveClass(/active/);
  await expect(page.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/solo-dimmed/);
  await page.getByTestId('clear-all-solo-button').click();
  await expect(page.locator('.solo-dimmed')).toHaveCount(0);
  expectNoPageErrors(monitor);
});

test('lock mode blocks deletion, rename, and ungroup, inherits to group children, and round-trips through JSON', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'lock-flow', makeEditorSmokeRole(3));

  await importRoleFile(page, fixture, 3);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  const groupId = await firstGroupId(page);

  await page.getByTestId('layer-lock-e2e-deco-3').click();
  await expect(page.getByTestId('layer-drag-e2e-deco-3')).toBeDisabled();
  await expect(page.getByTestId('layer-delete-e2e-deco-3')).toBeDisabled();
  await expect(page.getByTestId('unlock-all-layers-button')).toBeVisible();

  await page.getByTestId('layer-row-e2e-deco-3').locator('.layer-badge').click();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('layer-row-e2e-deco-3')).toBeVisible();

  await page.getByTestId(`group-lock-${groupId}`).click();
  await expect(page.getByTestId(`group-edit-${groupId}`)).toBeDisabled();
  await expect(page.getByTestId(`group-ungroup-${groupId}`)).toBeDisabled();
  await expect(page.getByTestId(`group-drag-${groupId}`)).toBeDisabled();
  await expect(page.getByTestId('layer-lock-e2e-deco-1')).toHaveClass(/inherited/);

  const exportedPath = await downloadJsonExport(page, testInfo, 'lock-roundtrip.json');
  await importRoleFile(page, exportedPath, 3);
  await expect(page.getByTestId('unlock-all-layers-button')).toBeVisible();
  const reimportedGroupId = await firstGroupId(page);
  await expect(page.getByTestId(`group-edit-${reimportedGroupId}`)).toBeDisabled();

  await page.getByTestId('unlock-all-layers-button').click();
  await expect(page.getByTestId('unlock-all-layers-button')).toBeHidden();
  await expect(page.getByTestId(`group-edit-${reimportedGroupId}`)).toBeEnabled();
  expectNoPageErrors(monitor);
});

test('multiple color blocks keep one collapsed group each, support collapsed select-by-number, group transform, subgroup indentation, and non-overlapping actions', async ({
  page
}, testInfo) => {
  const monitor = watchPageErrors(page);
  const presets: ColorBlockPreset[] = [
    {
      id: 'cb-1',
      camp: 'royal',
      name: 'Black Color Block',
      label: 'royal Black',
      color: '#111111',
      deco: [
        { c: '001', x: 0, y: 0, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 10, y: 0, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 20, y: 0, sx: 1, sy: 1, r: 0 }
      ]
    },
    {
      id: 'cb-2',
      camp: 'royal',
      name: 'Blue Color Block',
      label: 'royal Blue',
      color: '#1d4ed8',
      deco: [
        { c: '001', x: 0, y: 10, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 10, y: 10, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 20, y: 10, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 30, y: 10, sx: 1, sy: 1, r: 0 }
      ]
    },
    {
      id: 'cb-3',
      camp: 'royal',
      name: 'White Color Block',
      label: 'royal White',
      color: '#f8fafc',
      deco: [
        { c: '001', x: 0, y: 20, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 10, y: 20, sx: 1, sy: 1, r: 0 },
        { c: '001', x: 20, y: 20, sx: 1, sy: 1, r: 0 }
      ]
    }
  ];

  await page.route('**/api/color-block-presets**', async route => {
    await route.fulfill({ json: presets });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tab-color-block-button').click();
  await expect(page.locator('.color-block-choice')).toHaveCount(3);

  for (let index = 0; index < 3; index += 1) {
    await page.locator('.color-block-choice').nth(index).click();
  }

  const groupRows = page.locator('[data-testid^="group-row-"]');
  await expect(groupRows).toHaveCount(3);
  await expect(page.getByTestId('layer-row-head').locator('.layer-badge')).toHaveText('11');

  // Select two layers inside the first collapsed group by number and transform them.
  await page.locator('.layer-tools button').nth(1).click();
  const selectDialog = page.getByRole('dialog');
  await selectDialog.locator('input').fill('1-2');
  await selectDialog.locator('button.button--primary').click();
  await expect(page.getByTestId('group-selected-button')).toBeEnabled();

  const posXInput = page.getByTestId('transform-pos-x-number');
  await posXInput.fill('25');
  await posXInput.press('Enter');

  const exportedPath = await downloadJsonExport(page, testInfo, 'color-block-transform.json');
  const exportedPayload = await readLegacyPayload(exportedPath);
  const nonHeadDecos = exportedPayload.data.cr.deco.filter(item => item.c !== 'head');
  expect(nonHeadDecos).toHaveLength(10);
  // Legacy export stores decorations bottom-to-top; top-2 layers (originally x=10, x=20)
  // shift by +5 when setting the anchor layer's Pos X from 20 to 25.
  const topTwo = nonHeadDecos.slice(-2);
  expect(topTwo[0].x).toBeCloseTo(15, 1);
  expect(topTwo[1].x).toBeCloseTo(25, 1);

  // Create a nested subgroup from that 2-layer subset, then expand the parent and verify visual geometry.
  await page.getByTestId('group-selected-button').click();
  const firstToggle = page.locator('[data-testid^="group-toggle-"]').first();
  await firstToggle.click();

  const subgroup = page.locator('.layer-group[data-depth="1"]').first();
  await expect(subgroup).toBeVisible();
  const firstChildRow = page.locator('.layer-row.group-child').first();
  await expect(firstChildRow).toBeVisible();

  const geometry = await page.evaluate(() => {
    const listRect = document.querySelector('.edit-list')?.getBoundingClientRect();
    const parentEl = document.querySelector('.layer-group[data-depth="0"]');
    const subEl = document.querySelector('.layer-group[data-depth="1"]');
    const childEl = document.querySelector('.layer-row.group-child[data-depth="2"], .layer-row.group-child');
    const subButtons = Array.from(subEl?.querySelectorAll('.group-row-actions button') ?? []).map(el => el.getBoundingClientRect());
    return {
      listRight: listRect?.right ?? 0,
      parentLeft: parentEl?.getBoundingClientRect().left ?? 0,
      subLeft: subEl?.getBoundingClientRect().left ?? 0,
      childLeft: childEl?.getBoundingClientRect().left ?? 0,
      subButtons: subButtons.map(rect => ({ left: rect.left, right: rect.right }))
    };
  });

  expect(geometry.subLeft).toBeGreaterThan(geometry.parentLeft + 10);
  expect(geometry.childLeft).toBeGreaterThan(geometry.subLeft + 4);
  for (let i = 0; i < geometry.subButtons.length; i += 1) {
    expect(geometry.subButtons[i].right).toBeLessThanOrEqual(geometry.listRight + 1);
    if (i > 0) {
      expect(geometry.subButtons[i].left).toBeGreaterThanOrEqual(geometry.subButtons[i - 1].right - 1);
    }
  }

  // Selecting the entire subgroup disables redundant 1:1 re-grouping.
  await subgroup.click();
  await expect(page.getByTestId('group-selected-button')).toBeDisabled();
  expectNoPageErrors(monitor);
});
