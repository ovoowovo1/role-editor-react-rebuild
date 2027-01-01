import { expect, test } from '@playwright/test';
import { makeEditorSmokeRole } from '../e2e/editorSmoke.helpers';
import type {} from '../src/batchRender';

test('report repeated PNG batch throughput and retained JS heap', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route(
    url => /^https?:$/.test(url.protocol) && url.origin !== origin,
    route => route.abort()
  );
  const cdp = await page.context().newCDPSession(page);
  await page.goto('/batch-render.html');
  await expect(page.locator('body')).toHaveAttribute('data-twrole-batch-renderer', 'ready');
  const payload = makeEditorSmokeRole(8);
  const samples = [];
  for (let pass = 0; pass < 4; pass++) {
    const elapsed = await page.evaluate(async role => {
      const items = Array.from({ length: 6 }, (_, id) => ({ id: String(id), payload: role }));
      const start = performance.now();
      const result = await window.__TWROLE_RENDER_TO_DATA_URL__!.renderRoleBatch({ items, width: 256, height: 256 });
      if (result.items.length !== items.length || result.items.some(item => !item.ok || !item.pngBase64)) {
        throw new Error('Incomplete batch');
      }
      return performance.now() - start;
    }, payload);
    await cdp.send('HeapProfiler.collectGarbage');
    const heap = await cdp.send('Runtime.getHeapUsage');
    samples.push({ elapsed, pngPerSecond: 6000 / elapsed, jsBytes: heap.usedSize, buffers: heap.backingStorageSize });
  }
  console.log('Batch (first pass warms up)', JSON.stringify(samples));
});
