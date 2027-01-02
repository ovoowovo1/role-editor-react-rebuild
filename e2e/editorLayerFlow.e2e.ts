import { expect, test } from '@playwright/test';
import {
  downloadJsonExport,
  expectNoPageErrors,
  firstGroupId,
  importRoleFile,
  makeEditorSmokeRole,
  nonHeadDecoCodes,
  readLegacyPayload,
  pointerDrag as sharedPointerDrag,
  visibleLayerIds,
  watchPageErrors,
  writeRoleFixture
} from './editorSmoke.helpers';

function pointerDrag(
  page: import('@playwright/test').Page,
  source: import('@playwright/test').Locator,
  target: import('@playwright/test').Locator,
  targetVerticalRatio = 0.5
): Promise<void> {
  return sharedPointerDrag(page, source, target, targetVerticalRatio, { steps: 4, release: false });
}

test('groups, ungroups, undoes, and redoes selected layers', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'group-history-source', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });

  await expect(page.getByTestId('group-selected-button')).toBeEnabled();
  await page.getByTestId('group-selected-button').click();
  const groupRows = page.locator('[data-testid^="group-row-"]');
  await expect(groupRows).toHaveCount(1);
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-2')).toHaveClass(/selected/);

  await page.getByTestId('undo-button').click();
  await expect(groupRows).toHaveCount(0);
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-2')).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect(groupRows).toHaveCount(1);
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-2')).toHaveClass(/selected/);

  await page.locator('[data-testid^="group-ungroup-"]').first().click();
  await expect(groupRows).toHaveCount(0);
  expectNoPageErrors(monitor);
});

test('pointer-drops an ungrouped deco into a group and restores membership through undo and redo', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'pointer-join-group-source', makeEditorSmokeRole(3));

  await importRoleFile(page, fixture, 3);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  const groupId = await firstGroupId(page);
  const groupRow = page.getByTestId(`group-row-${groupId}`);

  await pointerDrag(page, page.getByTestId('layer-drag-e2e-deco-3'), groupRow);
  await expect(groupRow).toHaveClass(/join-target/);
  await page.mouse.up();
  await expect(page.locator('.layer-row.group-child')).toHaveCount(3);
  await expect(page.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/group-child/);

  await page.getByTestId('undo-button').click();
  await expect(page.locator('.layer-row.group-child')).toHaveCount(2);
  await expect(page.getByTestId('layer-row-e2e-deco-3')).not.toHaveClass(/group-child/);

  await page.getByTestId('redo-button').click();
  await expect(page.locator('.layer-row.group-child')).toHaveCount(3);
  await expect(page.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/group-child/);
  expectNoPageErrors(monitor);
});

test('pointer-drops a group into another group and restores the nested group through undo and redo', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'pointer-nested-group-source', makeEditorSmokeRole(4));

  await importRoleFile(page, fixture, 4);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  const parentGroupId = await firstGroupId(page);

  await page.getByTestId('layer-row-e2e-deco-3').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-4')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  const groupIds = await page
    .locator('[data-group-id]')
    .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-group-id')).filter((id): id is string => Boolean(id)));
  const childGroupId = groupIds.find(id => id !== parentGroupId);
  if (!childGroupId) throw new Error('Expected a second group to be created.');

  const parentGroup = page.getByTestId(`group-row-${parentGroupId}`);
  const childGroup = page.getByTestId(`group-row-${childGroupId}`);
  await pointerDrag(page, page.getByTestId(`group-drag-${childGroupId}`), parentGroup);
  await expect(parentGroup).toHaveClass(/join-target/);
  await page.mouse.up();
  await expect(childGroup).toHaveAttribute('data-depth', '1');
  await expect(page.locator('.layer-row.group-child')).toHaveCount(4);
  const [parentLeft, childGroupLeft] = await Promise.all([
    parentGroup.evaluate(el => el.getBoundingClientRect().left),
    childGroup.evaluate(el => el.getBoundingClientRect().left)
  ]);
  expect(childGroupLeft).toBeGreaterThan(parentLeft + 10);

  await page.getByTestId('undo-button').click();
  await expect(childGroup).toHaveAttribute('data-depth', '0');
  await expect(page.locator('.layer-row.group-child')).toHaveCount(4);

  await page.getByTestId('redo-button').click();
  await expect(childGroup).toHaveAttribute('data-depth', '1');
  await expect(page.locator('.layer-row.group-child')).toHaveCount(4);
  const [redoParentLeft, redoChildGroupLeft] = await Promise.all([
    parentGroup.evaluate(el => el.getBoundingClientRect().left),
    childGroup.evaluate(el => el.getBoundingClientRect().left)
  ]);
  expect(redoChildGroupLeft).toBeGreaterThan(redoParentLeft + 10);
  expectNoPageErrors(monitor);
});

test('pointer-drags a multi-selection as one layer block and preserves it through undo and redo', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'pointer-multi-sort-source', makeEditorSmokeRole(4));

  await importRoleFile(page, fixture, 4);
  const initialOrder = await visibleLayerIds(page);
  const firstRow = page.getByTestId('layer-row-e2e-deco-1');
  const secondRow = page.getByTestId('layer-row-e2e-deco-2');
  await firstRow.locator('.layer-badge').click();
  await secondRow.locator('.layer-badge').click({ modifiers: ['ControlOrMeta'] });

  await pointerDrag(page, page.getByTestId('layer-drag-e2e-deco-1'), page.getByTestId('layer-row-e2e-deco-4'));
  await page.mouse.up();
  await expect.poll(() => visibleLayerIds(page)).not.toEqual(initialOrder);
  const movedOrder = await visibleLayerIds(page);
  expect(movedOrder).toEqual(expect.arrayContaining(initialOrder));
  await expect(firstRow).toHaveClass(/selected/);
  await expect(secondRow).toHaveClass(/selected/);

  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(initialOrder);
  await expect(firstRow).toHaveClass(/selected/);
  await expect(secondRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(movedOrder);
  await expect(firstRow).toHaveClass(/selected/);
  await expect(secondRow).toHaveClass(/selected/);
  expectNoPageErrors(monitor);
});

test('clears redo history when a new edit follows an undone group operation', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'history-branch-source', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(1);

  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(0);
  await expect(page.getByTestId('redo-button')).toBeEnabled();

  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(4);
  await expect(page.getByTestId('redo-button')).toBeDisabled();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(0);
  expectNoPageErrors(monitor);
});

test('clears selection from blank areas without clearing after stage drag', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'blank-clear-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);
  const row = page.getByTestId('layer-row-e2e-deco-1');
  await row.locator('.layer-badge').click();
  await expect(row).toHaveClass(/selected/);

  const layerList = page.getByTestId('layer-list-scroll');
  const listBox = await layerList.boundingBox();
  if (!listBox) throw new Error('Expected layer list scroll area to be visible.');
  await layerList.click({ position: { x: 8, y: Math.max(8, listBox.height - 8) } });
  await expect(row).not.toHaveClass(/selected/);

  await row.locator('.layer-badge').click();
  await expect(row).toHaveClass(/selected/);
  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  await canvas.click({ position: { x: 8, y: 8 } });
  await expect(row).not.toHaveClass(/selected/);

  await row.locator('.layer-badge').click();
  await expect(row).toHaveClass(/selected/);
  const canvasBox = await canvas.boundingBox();
  if (!canvasBox) throw new Error('Expected stage canvas to be visible.');
  await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + canvasBox.width / 2 + 24, canvasBox.y + canvasBox.height / 2 + 12);
  await page.mouse.up();
  await expect(row).toHaveClass(/selected/);
  expectNoPageErrors(monitor);
});

test('selects multiple layers from the layer-number dialog and rejects missing layers', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'layer-number-selection-source', makeEditorSmokeRole(3));

  await importRoleFile(page, fixture, 3);
  await page.locator('.layer-tools button').nth(1).click();
  const dialogInput = page.locator('.dialog-form input');
  await expect(dialogInput).toBeVisible();

  await dialogInput.fill('1, 99');
  await page.locator('.modal-footer .button--primary').click();
  await expect(page.locator('[role="alert"]')).toBeVisible();
  await expect(dialogInput).toBeVisible();

  await dialogInput.fill('1, 3');
  await page.locator('.modal-footer .button--primary').click();
  await expect(dialogInput).toHaveCount(0);
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-2')).not.toHaveClass(/selected/);
  await expect(page.getByTestId('group-selected-button')).toBeEnabled();
  expectNoPageErrors(monitor);
});

test('reorders a layer, exports JSON, and keeps order after import back', async ({ page, context }, testInfo) => {
  const monitor = watchPageErrors(page);
  const sourceRole = makeEditorSmokeRole(3);
  const fixture = await writeRoleFixture(testInfo, 'reorder-source', sourceRole);

  await importRoleFile(page, fixture, 3);
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);
  const reorderedRow = page.getByTestId('layer-row-e2e-deco-1');
  await reorderedRow.locator('.layer-badge').click();
  await expect(reorderedRow).toHaveClass(/selected/);

  await page.getByTestId('layer-drag-e2e-deco-1').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');

  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-2', 'e2e-deco-1', 'e2e-deco-3', 'head']);

  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);
  await expect(reorderedRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-2', 'e2e-deco-1', 'e2e-deco-3', 'head']);
  await expect(reorderedRow).toHaveClass(/selected/);

  const reorderedJsonPath = await downloadJsonExport(page, testInfo, 'reordered-export.json');
  const reorderedPayload = await readLegacyPayload(reorderedJsonPath);
  const reorderedCodes = nonHeadDecoCodes(reorderedPayload);
  expect(reorderedCodes).not.toEqual(sourceRole.decorations.map(deco => deco.code).reverse());

  const roundTripPage = await context.newPage();
  const roundTripMonitor = watchPageErrors(roundTripPage);
  await importRoleFile(roundTripPage, reorderedJsonPath, 3);
  const roundTripJsonPath = await downloadJsonExport(roundTripPage, testInfo, 'reordered-round-trip-export.json');
  const roundTripPayload = await readLegacyPayload(roundTripJsonPath);
  expect(nonHeadDecoCodes(roundTripPayload)).toEqual(reorderedCodes);
  expectNoPageErrors(monitor);
  expectNoPageErrors(roundTripMonitor);
});

test('undoes and redoes a deco reorder without removing a previously added deco', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'reorder-history-source', makeEditorSmokeRole(3));

  await importRoleFile(page, fixture, 3);
  const initialLayerIds = await visibleLayerIds(page);

  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(initialLayerIds.length + 1);
  const idsAfterInsert = await visibleLayerIds(page);
  const addedLayerId = idsAfterInsert.find(id => !initialLayerIds.includes(id));
  if (!addedLayerId) throw new Error('Expected choosing a palette option to add a deco layer.');
  const addedRow = page.getByTestId(`layer-row-${addedLayerId}`);
  await expect(addedRow).toHaveClass(/selected/);

  await page.getByTestId('layer-drag-e2e-deco-1').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const reorderedLayerIds = await visibleLayerIds(page);
  expect(reorderedLayerIds).not.toEqual(idsAfterInsert);

  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(idsAfterInsert);
  await expect(addedRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(reorderedLayerIds);
  expectNoPageErrors(monitor);
});

test('restores the recorded selection when undoing and redoing an inserted deco', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'insert-selection-history-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);
  const originalRow = page.getByTestId('layer-row-e2e-deco-1');
  await originalRow.locator('.layer-badge').click();
  await expect(originalRow).toHaveClass(/selected/);

  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  const insertedLayerId = (await visibleLayerIds(page)).find(id => id !== 'e2e-deco-1' && id !== 'head');
  if (!insertedLayerId) throw new Error('Expected choosing a palette option to add a deco layer.');
  const insertedRow = page.getByTestId(`layer-row-${insertedLayerId}`);
  await expect(insertedRow).toHaveClass(/selected/);

  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head']);
  await expect(originalRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toContain(insertedLayerId);
  await expect(insertedRow).toHaveClass(/selected/);
  expectNoPageErrors(monitor);
});

test('restores and clears the recorded selection when undoing and redoing a deleted deco', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'delete-selection-history-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);
  const deletedRow = page.getByTestId('layer-row-e2e-deco-1');
  await deletedRow.locator('.layer-badge').click();
  await expect(deletedRow).toHaveClass(/selected/);

  await page.getByTestId('layer-delete-e2e-deco-1').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['head']);

  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head']);
  await expect(deletedRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['head']);
  await expect(page.locator('.layer-row.selected')).toHaveCount(0);
  expectNoPageErrors(monitor);
});

test('preserves head selection when undoing and redoing head visibility', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'head-visibility-history-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);
  const headRow = page.getByTestId('layer-row-head');
  await headRow.locator('.layer-badge').click();
  await expect(headRow).toHaveClass(/selected/);

  await page.getByTestId('layer-visibility-head').click();
  await expect(headRow).toHaveClass(/muted/);

  await page.getByTestId('undo-button').click();
  await expect(headRow).not.toHaveClass(/muted/);
  await expect(headRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect(headRow).toHaveClass(/muted/);
  await expect(headRow).toHaveClass(/selected/);
  expectNoPageErrors(monitor);
});

test('preserves deco selection when undoing and redoing visibility', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'deco-visibility-history-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);
  const decoRow = page.getByTestId('layer-row-e2e-deco-1');
  await decoRow.locator('.layer-badge').click();
  await expect(decoRow).toHaveClass(/selected/);

  await page.getByTestId('layer-visibility-e2e-deco-1').click();
  await expect(decoRow).toHaveClass(/muted/);

  await page.getByTestId('undo-button').click();
  await expect(decoRow).not.toHaveClass(/muted/);
  await expect(decoRow).toHaveClass(/selected/);

  await page.getByTestId('redo-button').click();
  await expect(decoRow).toHaveClass(/muted/);
  await expect(decoRow).toHaveClass(/selected/);
  expectNoPageErrors(monitor);
});

test('layer visibility excludes hidden deco from legacy compact export', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const sourceRole = makeEditorSmokeRole(2);
  const fixture = await writeRoleFixture(testInfo, 'visibility-source', sourceRole);

  await importRoleFile(page, fixture, 2);
  await page.getByTestId('layer-visibility-e2e-deco-1').click();
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/muted/);

  const exportPath = await downloadJsonExport(page, testInfo, 'visibility-export.json');
  const payload = await readLegacyPayload(exportPath);
  expect(nonHeadDecoCodes(payload)).toEqual([sourceRole.decorations[1].code]);
  expectNoPageErrors(monitor);
});

test('renames, collapses, toggles visibility, and preserves group metadata', async ({ page, context }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'group-management-source', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();

  const groupId = await firstGroupId(page);
  await page.getByTestId(`group-edit-${groupId}`).click();
  await page.getByTestId(`group-name-input-${groupId}`).fill('Renamed E2E Group');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`group-row-${groupId}`)).toContainText('Renamed E2E Group');

  await page.getByTestId(`group-toggle-${groupId}`).click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['head']);
  await page.getByTestId(`group-toggle-${groupId}`).click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'head']);

  await page.getByTestId(`group-visibility-${groupId}`).click();
  await expect(page.getByTestId(`group-row-${groupId}`)).toHaveClass(/muted/);
  const hiddenExportPath = await downloadJsonExport(page, testInfo, 'group-hidden-export.json');
  expect(nonHeadDecoCodes(await readLegacyPayload(hiddenExportPath))).toEqual([]);

  await page.getByTestId(`group-visibility-${groupId}`).click();
  const exportPath = await downloadJsonExport(page, testInfo, 'group-visible-export.json');
  const payload = await readLegacyPayload(exportPath);
  expect(payload.decoGroups?.[0]?.name).toBe('Renamed E2E Group');

  const roundTripPage = await context.newPage();
  const roundTripMonitor = watchPageErrors(roundTripPage);
  await importRoleFile(roundTripPage, exportPath, 2);
  const roundTripPath = await downloadJsonExport(roundTripPage, testInfo, 'group-visible-round-trip.json');
  const roundTripPayload = await readLegacyPayload(roundTripPath);
  expect(roundTripPayload.decoGroups?.[0]?.name).toBe('Renamed E2E Group');
  expectNoPageErrors(monitor);
  expectNoPageErrors(roundTripMonitor);
});

test('toggles the always-on head green outline without requiring a layer selection', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'head-glow-toggle-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);
  const toggle = page.getByTestId('toolbar-head-glow-toggle-button');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expectNoPageErrors(monitor);
});

test('merges a file into a collapsed outer group and preserves selected members', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const baseFixture = await writeRoleFixture(testInfo, 'merge-group-base', makeEditorSmokeRole(1));
  const incomingFixture = await writeRoleFixture(testInfo, 'merge-group-incoming', {
    ...makeEditorSmokeRole(3),
    name: 'Merged Outfit'
  });

  await importRoleFile(page, baseFixture, 1);
  await page.getByTestId('merge-file-input').setInputFiles(incomingFixture);
  const groupRows = page.locator('[data-testid^="group-row-"]');
  await expect(groupRows).toHaveCount(1);
  const groupRow = groupRows.first();
  await expect(groupRow).toContainText('Merged Outfit');
  await expect(groupRow).toHaveClass(/selected/);
  await expect(page.locator('.layer-row.group-child')).toHaveCount(0);

  await groupRow.getByTestId(/group-toggle-/).click();
  await expect(page.locator('.layer-row.group-child')).toHaveCount(3);
  await expect(page.locator('.layer-row.group-child.selected')).toHaveCount(3);

  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(0);
  await page.getByTestId('redo-button').click();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(1);
  await expect(page.locator('[data-testid^="group-row-"]').first()).toHaveClass(/selected/);
  expectNoPageErrors(monitor);
});

test('imports, collapses and exports 3,500 nested groups without a call stack overflow', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const role = makeEditorSmokeRole(2);
  const depth = 3_500;
  const id = (i: number) => `deep-e2e-${String(i).padStart(5, '0')}`;
  role.groups = Array.from({ length: depth }, (_, i) => ({
    id: id(i),
    name: `Deep Group ${i + 1}`,
    visible: true,
    members: i + 1 < depth ? [{ type: 'group' as const, id: id(i + 1) }] : role.decorations.map(deco => ({ type: 'layer' as const, id: deco.id }))
  }));
  const fixture = await writeRoleFixture(testInfo, 'deep-group-stack', role);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('import-file-input')).toBeAttached();
  await page.getByTestId('import-file-input').setInputFiles(fixture);
  const root = page.getByTestId(`group-row-${id(0)}`);
  await expect(root).toBeVisible({ timeout: 20_000 });
  await expect(root).toContainText('Deep Group 1');
  await root.getByTestId(`group-toggle-${id(0)}`).click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['head']);
  const exported = await readLegacyPayload(await downloadJsonExport(page, testInfo, 'deep-group-export.json'));
  expect(exported.decoGroups).toHaveLength(depth);
  expect(exported.decoGroups?.find(g => g.id === id(0))?.members?.[0]?.id).toBe(id(1));
  expect(nonHeadDecoCodes(exported)).toEqual(role.decorations.map(deco => deco.code).reverse());
  expectNoPageErrors(monitor);
});

test('reference image remains below a group after collapsing and expanding it', async ({ page }, testInfo) => {
  const monitor = watchPageErrors(page);
  const role = makeEditorSmokeRole(4);
  role.groups = [
    {
      id: 'reference-order-group',
      name: 'Reference Order Group',
      visible: true,
      members: role.decorations.slice(1, 3).map(deco => ({ type: 'layer', id: deco.id }))
    }
  ];
  const fixture = await writeRoleFixture(testInfo, 'reference-order-collapse', role);
  await importRoleFile(page, fixture, 4);
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-reference-image-button').click();
  await page.locator('#extra-panel-reference-image input[type="file"]').setInputFiles({
    name: 'reference.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZckcAAAAASUVORK5CYII=', 'base64')
  });
  await expect(page.getByTestId('extra-add-reference-image-button')).toBeEnabled();
  await page.getByTestId('extra-add-reference-image-button').click();
  const group = page.getByTestId('group-row-reference-order-group');
  const ref = page.locator('[data-testid^="reference-image-row-"]');
  await expect(ref).toHaveCount(1);
  const topRowOrder = () =>
    page
      .locator('.layer-row:not(.group-child), [data-testid^="group-row-"]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid')).filter(Boolean));
  const refId = await ref.getAttribute('data-testid');
  await pointerDrag(page, page.locator('[data-testid^="reference-image-drag-"]'), group, 0.85);
  await page.mouse.up();
  await expect
    .poll(async () => {
      const order = await topRowOrder();
      return order.indexOf(refId) - order.indexOf('group-row-reference-order-group');
    })
    .toBe(1);
  const expected = await topRowOrder();
  await group.getByTestId('group-toggle-reference-order-group').click();
  await expect.poll(topRowOrder).toEqual(expected);
  await group.getByTestId('group-toggle-reference-order-group').click();
  await expect.poll(topRowOrder).toEqual(expected);
  expectNoPageErrors(monitor);
});
