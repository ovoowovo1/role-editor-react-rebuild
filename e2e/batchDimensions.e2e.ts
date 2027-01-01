import { expect, test } from '@playwright/test';
import type {} from '../src/batchRender';
import { makeEditorSmokeRole } from './editorSmoke.helpers';

test('batch PNGs honor each dimension independently and inherit missing dimensions', async ({ page }) => {
  await page.goto('/batch-render', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('body')).toHaveAttribute('data-twrole-batch-renderer', 'ready');
  const sizes = await page.evaluate(async payload => {
    const api = window.__TWROLE_RENDER_TO_DATA_URL__!;
    const result = await api.renderRoleBatch({
      width: 128,
      height: 96,
      items: [
        { id: 'width', payload, width: 144 },
        { id: 'height', payload, height: 160 },
        { id: 'both', payload, width: 180, height: 120 },
        { id: 'default', payload }
      ]
    });
    return result.items.map(item => {
      if (!item.ok) throw Error(item.error);
      const header = atob(item.pngBase64.slice(0, 32));
      const bytes = Uint8Array.from(header, c => c.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      return [item.id, view.getUint32(16), view.getUint32(20)];
    });
  }, makeEditorSmokeRole(2));
  expect(sizes).toEqual([
    ['width', 144, 96],
    ['height', 128, 160],
    ['both', 180, 120],
    ['default', 128, 96]
  ]);
});
