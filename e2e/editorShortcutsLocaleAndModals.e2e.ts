import { expect, test } from '@playwright/test';
import { expectNoPageErrors, importRoleFile, makeEditorSmokeRole, watchPageErrors, writeRoleFixture } from './editorSmoke.helpers';

test('keyboard shortcuts run select-all, group, escape, copy/paste, delete, undo, and redo', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'shortcuts-flow', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  const layerCountBadge = page.locator('.layer-list-title span');
  await expect(layerCountBadge).toHaveText('3');

  // Ctrl+A selects all layers; Escape clears selection.
  await page.keyboard.press('ControlOrMeta+a');
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-2')).toHaveClass(/selected/);

  await page.keyboard.press('Escape');
  await expect(page.locator('.layer-row.selected')).toHaveCount(0);

  // Select two decoration layers and group them with Ctrl+G.
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.keyboard.press('ControlOrMeta+g');
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('.layer-row.selected')).toHaveCount(0);

  // Select one layer, copy/paste with Ctrl+C / Ctrl+V, then Delete and Undo/Redo.
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page.keyboard.press('ControlOrMeta+c');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(layerCountBadge).toHaveText('4');

  await page.keyboard.press('Delete');
  await expect(layerCountBadge).toHaveText('3');

  await page.keyboard.press('ControlOrMeta+z');
  await expect(layerCountBadge).toHaveText('4');

  await page.keyboard.press('ControlOrMeta+y');
  await expect(layerCountBadge).toHaveText('3');
  expectNoPageErrors(monitor);
});

test('switches locale between Traditional Chinese and English without losing role state', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'locale-flow', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  const titleHeading = page.locator('.layer-list-title strong');
  const initialTitle = (await titleHeading.textContent())?.trim();

  await page.getByTestId('menu-help').click();
  await page.locator('.vscode-menu-dropdown [role="menuitem"]').nth(1).click();

  const switchedTitle = (await titleHeading.textContent())?.trim();
  expect(switchedTitle).toBeTruthy();
  expect(switchedTitle).not.toBe(initialTitle);
  await expect(page.locator('.layer-list-title span')).toHaveText('3');

  await page.getByTestId('menu-help').click();
  await page.locator('.vscode-menu-dropdown [role="menuitem"]').nth(1).click();
  await expect(titleHeading).toHaveText(initialTitle ?? '');
  expectNoPageErrors(monitor);
});

test('opens and closes Shortcut Help modal and Weapon Animation modal cleanly', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  await page.getByTestId('menu-help').click();
  await page.locator('.vscode-menu-dropdown [role="menuitem"]').first().click();

  const shortcutModal = page.locator('#shortcut-modal-title');
  await expect(shortcutModal).toBeVisible();
  await expect(page.locator('.shortcut-row').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutModal).toBeHidden();

  await page.getByTestId('toolbar-weapon-animation-button').click();
  const weaponModal = page.locator('#weapon-modal-title');
  await expect(weaponModal).toBeVisible();
  const weaponOptions = page.locator('.weapon-animation-option');
  const optionCount = await weaponOptions.count();
  if (optionCount > 1) {
    await weaponOptions.nth(1).click();
  } else {
    await page.keyboard.press('Escape');
  }
  await expect(weaponModal).toBeHidden();
  expectNoPageErrors(monitor);
});

test('desktop workspace panels do not overlap or cause horizontal page overflow', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('.edit-list')).toBeVisible();
  const layout = await page.evaluate(() => {
    const header = document.querySelector('.menu-bar')?.getBoundingClientRect();
    const choiceList = document.querySelector('.choice-list')?.getBoundingClientRect();
    const stage = document.querySelector('.stage-panel, .center-panel, .stage-canvas')?.getBoundingClientRect();
    const editList = document.querySelector('.edit-list')?.getBoundingClientRect();
    return {
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      headerBottom: header?.bottom ?? 0,
      choiceTop: choiceList?.top ?? 0,
      choiceRight: choiceList?.right ?? 0,
      stageLeft: stage?.left ?? 0,
      stageRight: stage?.right ?? 0,
      editLeft: editList?.left ?? 0,
      editRight: editList?.right ?? 0,
      viewportWidth: window.innerWidth
    };
  });

  expect(layout.overflowX).toBeLessThanOrEqual(1);
  expect(layout.choiceTop).toBeGreaterThanOrEqual(layout.headerBottom - 1);
  expect(layout.stageLeft).toBeGreaterThanOrEqual(layout.choiceRight - 1);
  expect(layout.editLeft).toBeGreaterThanOrEqual(layout.stageRight - 1);
  expect(layout.editRight).toBeLessThanOrEqual(layout.viewportWidth + 1);
  expectNoPageErrors(monitor);
});
