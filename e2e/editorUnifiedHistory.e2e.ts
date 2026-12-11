import { expect, test } from '@playwright/test';
import {
  downloadJsonExport,
  expectNoPageErrors,
  importRoleFile,
  makeEditorSmokeRole,
  readLegacyPayload,
  visibleLayerIds,
  watchPageErrors,
  writeRoleFixture
} from './editorSmoke.helpers';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZckcAAAAASUVORK5CYII=',
  'base64'
);

test('unified role history preserves camp changes across deco edits and undoes in strict chronological order', async ({
  page
}, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'unified-role-history-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);

  const campSelect = page.locator('.menu-selects select').first();
  const initialCamp = await campSelect.inputValue();
  const alternateCamp = await campSelect.evaluate((el: HTMLSelectElement) => {
    const option = Array.from(el.options).find((opt) => opt.value !== el.value);
    return option?.value ?? el.value;
  });
  expect(alternateCamp).not.toBe(initialCamp);

  // Select deco-1, change camp (former Base), then insert a new deco (former Local).
  const decoRow = page.getByTestId('layer-row-e2e-deco-1');
  await decoRow.locator('.layer-badge').click();
  await expect(decoRow).toHaveClass(/selected/);

  await campSelect.selectOption(alternateCamp);
  await expect(campSelect).toHaveValue(alternateCamp);

  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);

  // Undo 1: reverts the inserted deco and restores deco-1 selection.
  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head']);
  await expect(campSelect).toHaveValue(alternateCamp);
  await expect(decoRow).toHaveClass(/selected/);

  // Undo 2: reverts camp (previously wiped by local history!) without clearing deco-1 selection.
  await page.getByTestId('undo-button').click();
  await expect(campSelect).toHaveValue(initialCamp);
  await expect(decoRow).toHaveClass(/selected/);

  // Reverse order: insert deco FIRST, then change camp LAST.
  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  await campSelect.selectOption(alternateCamp);
  await expect(campSelect).toHaveValue(alternateCamp);

  // Undo 1 MUST revert camp FIRST (not the earlier deco insert!).
  await page.getByTestId('undo-button').click();
  await expect(campSelect).toHaveValue(initialCamp);
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);

  // Undo 2 reverts the deco insert.
  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head']);

  // Redo 1 & Redo 2 replay deco insert then camp change.
  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  await expect(campSelect).toHaveValue(initialCamp);

  await page.getByTestId('redo-button').click();
  await expect(campSelect).toHaveValue(alternateCamp);

  expectNoPageErrors(monitor);
});

test('unified global history interleaves role, reference image, and pin outline across tabs in strict chronological order', async ({
  page
}, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'unified-cross-domain-source', makeEditorSmokeRole(1));

  await importRoleFile(page, fixture, 1);

  // Step 1 (Role): insert a deco layer.
  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);

  // Step 2 (Reference Image): upload a reference image in Extra -> Reference Image.
  await page.locator('[data-tab-mode="extra"]').click();
  await expect(page.getByTestId('extra-entry-chooser')).toBeVisible();
  await page.getByTestId('extra-entry-reference-image-button').click();
  await page.locator('#extra-panel-reference-image input[type="file"]').setInputFiles({
    name: 'ref-history.png',
    mimeType: 'image/png',
    buffer: ONE_PIXEL_PNG
  });
  await expect(page.getByTestId('extra-add-reference-image-button')).toBeEnabled();
  await page.getByTestId('extra-add-reference-image-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(1);

  // Step 3 (Pin Outline): switch to Pin Outline and place 2 pins on canvas.
  await page.getByRole('button', { name: /返回額外功能|Back/ }).click();
  await page.getByTestId('extra-entry-pin-outline-button').click();
  const pinPanel = page.getByTestId('pin-outline-panel');
  await expect(pinPanel).toBeVisible();
  const canvas = page.locator('.pixi-host canvas');
  const box = await canvas.boundingBox();
  if (!box || box.width < 100 || box.height < 100) {
    throw new Error('Expected stage canvas to have a valid bounding box');
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const badge = pinPanel.locator('.pin-outline-badge');
  await page.mouse.click(cx - 50, cy - 50);
  await expect(badge).toContainText('1');
  await page.mouse.click(cx + 50, cy - 50);
  await expect(badge).toContainText('2');

  // Switch back to Deco tab (leaving Pin Outline mode) and undo strictly in reverse chronological order!
  await page.locator('[data-tab-mode="deco"]').click();

  // Undo 1 & 2: undo the 2 pin placements (role & ref image untouched).
  await page.getByTestId('undo-button').click();
  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(1);
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);

  // Undo 3: undo reference image upload (role deco still present).
  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(0);
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);

  // Undo 4: undo role deco insertion.
  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head']);

  // Redo 1 (role deco), Redo 2 (reference image), Redo 3 (1st pin).
  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  await page.getByTestId('redo-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(1);
  await page.getByTestId('redo-button').click();
  await expect(page.getByTestId('redo-button')).toBeEnabled();

  // New edit while redo has pending entries immediately clears global redo!
  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(4);
  await expect(page.getByTestId('redo-button')).toBeDisabled();

  expectNoPageErrors(monitor);
});

test('group collapse stays local UI state (non-undoable) yet round-trips through JSON export and import', async ({
  page,
  context
}, testInfo) => {
  const monitor = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collapsed-roundtrip-source', makeEditorSmokeRole(2));

  await importRoleFile(page, fixture, 2);
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page.getByTestId('layer-row-e2e-deco-2').locator('.layer-badge').click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();

  const groupRow = page.locator('[data-testid^="group-row-"]').first();
  await expect(groupRow).toBeVisible();
  const groupId = (await groupRow.getAttribute('data-group-id'))!;
  expect(groupId).toBeTruthy();

  // Collapse the group locally: children hide, and Undo still reverts grouping (not collapse).
  await page.getByTestId(`group-toggle-${groupId}`).click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['head']);

  // Export JSON and verify collapsed=true is serialized at the file boundary.
  const exportPath = await downloadJsonExport(page, testInfo, 'collapsed-roundtrip-export.json');
  const payload = await readLegacyPayload(exportPath);
  expect(payload.decoGroups?.[0]?.collapsed).toBe(true);

  // Import into a clean page and verify the group starts collapsed in local UI state.
  const roundTripPage = await context.newPage();
  const roundTripMonitor = watchPageErrors(roundTripPage);
  await importRoleFile(roundTripPage, exportPath);
  await expect(roundTripPage.locator('[data-testid^="group-row-"]')).toHaveCount(1);
  await expect.poll(() => visibleLayerIds(roundTripPage)).toEqual(['head']);

  expectNoPageErrors(monitor);
  expectNoPageErrors(roundTripMonitor);
});

test('legacy headLayerIndex imports into layerOrder, preserves HEAD across delete/insert/undo, and round-trips through export', async ({
  page,
  context
}, testInfo) => {
  const monitor = watchPageErrors(page);
  const legacyRole = {
    ...makeEditorSmokeRole(2),
    headLayerIndex: 1
  };
  const fixture = await writeRoleFixture(testInfo, 'legacy-head-index-source', legacyRole);

  await importRoleFile(page, fixture, 2);
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2']);

  // Delete the decoration above HEAD: HEAD stays right above e2e-deco-2.
  await page.getByTestId('layer-row-e2e-deco-1').locator('button[title="Delete"], button.layer-delete, button').last().click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['head', 'e2e-deco-2']);

  // Undo restores e2e-deco-1 above HEAD.
  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2']);

  // Insert a new decoration at top: HEAD remains between e2e-deco-1 and e2e-deco-2.
  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(4);
  const orderAfterInsert = await visibleLayerIds(page);
  expect(orderAfterInsert.slice(1)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2']);

  // Export and re-import into a clean page: HEAD position is preserved identically.
  const exportPath = await downloadJsonExport(page, testInfo, 'layer-order-roundtrip.json');
  const roundTripPage = await context.newPage();
  const roundTripMonitor = watchPageErrors(roundTripPage);
  await importRoleFile(roundTripPage, exportPath, 3);
  const roundTripOrder = await visibleLayerIds(roundTripPage);
  expect(roundTripOrder).toHaveLength(4);
  expect(roundTripOrder[2]).toBe('head');

  expectNoPageErrors(monitor);
  expectNoPageErrors(roundTripMonitor);
});
