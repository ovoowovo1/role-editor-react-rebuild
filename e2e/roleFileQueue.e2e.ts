import { expect, type Page, test } from '@playwright/test';
import { makeEditorSmokeRole, visibleLayerIds, writeRoleFixture } from './editorSmoke.helpers';

async function holdFirstRead(page: Page) {
  await page.goto('/');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      File.prototype.arrayBuffer = read;
      document.body.dataset.reading = 'yes';
      await new Promise<void>(resolve => window.addEventListener('allow-read', () => resolve(), { once: true }));
      return read.call(this);
    };
  });
  return () =>
    page.evaluate(() => {
      window.dispatchEvent(new Event('allow-read'));
    });
}

test('a slow replacement runs before the next merge and undo removes just the merge', async ({ page }, info) => {
  const release = await holdFirstRead(page);
  const a = await writeRoleFixture(info, 'slow', makeEditorSmokeRole(2));
  const b = await writeRoleFixture(info, 'merge', makeEditorSmokeRole(2));
  await page.getByTestId('import-file-input').setInputFiles(a);
  await expect(page.locator('body')).toHaveAttribute('data-reading', 'yes');
  await page.getByTestId('merge-file-input').setInputFiles(b);
  await release();
  await expect(page.getByTestId('layer-row-e2e-deco-2')).toBeVisible();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(1);
  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(0);
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
});

test('a failed import skips its dependent merge and allows a fresh import', async ({ page }, info) => {
  const release = await holdFirstRead(page);
  const valid = await writeRoleFixture(info, 'valid', makeEditorSmokeRole(2));
  await page.getByTestId('import-file-input').setInputFiles({
    name: 'broken.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{')
  });
  await expect(page.locator('body')).toHaveAttribute('data-reading', 'yes');
  await page.getByTestId('merge-file-input').setInputFiles(valid);
  await release();
  await expect(page.getByText(/已取消合併|preceding import failed/)).toBeVisible();
  expect(await visibleLayerIds(page)).toEqual(['head']);
  await page.getByTestId('import-file-input').setInputFiles(valid);
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
});

test('changing rooms invalidates both a pending read and its queued merge', async ({ page }, info) => {
  const release = await holdFirstRead(page);
  const valid = await writeRoleFixture(info, 'old', makeEditorSmokeRole(2));
  await page.getByTestId('import-file-input').setInputFiles(valid);
  await expect(page.locator('body')).toHaveAttribute('data-reading', 'yes');
  await page.getByTestId('merge-file-input').setInputFiles(valid);
  await page.getByTestId('collab-open-button').click();
  await page.getByTestId('collab-local-mode-checkbox').check();
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-connected-summary')).toBeVisible();
  await page.getByTestId('collab-dialog').locator('.modal-close').click();
  await release();
  await expect(page.getByText(/協作房間已切換|the room changed/)).toBeVisible();
  expect(await visibleLayerIds(page)).toEqual(['head']);
});
