import { expect, test } from '@playwright/test';
import { openBlackFillPanel, pinOffsets } from './blackFill.helpers';

test('a real precision worker receives pause and resume at its task boundaries', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    const observations: boolean[] = [];
    Object.assign(window, { checkpointObservations: observations });
    window.Worker = new Proxy(NativeWorker, {
      construct(target, args) {
        const worker: Worker = Reflect.construct(target, args);
        if (String(args[0]).includes('precisionFill.worker')) {
          worker.addEventListener('message', ({ data }) => {
            if (typeof data?.stats?.paused === 'boolean') observations.push(data.stats.paused);
          });
        }
        return worker;
      }
    });
  });
  const byId = (id: string) => page.getByTestId(`black-fill-${id}`);
  const center = await openBlackFillPanel(page, { addInitialDeco: true });
  await pinOffsets(page, center, [
    [-75, -60],
    [75, -60],
    [75, 60],
    [-75, 60]
  ]);
  await byId('zone-dump').click();
  await pinOffsets(page, center, [
    [-44, -20],
    [-10, -20],
    [-10, 20],
    [-44, 20]
  ]);
  await page.locator('[data-testid="black-area-fill-panel"] details.pin-outline-disclosure').last().locator('summary').click();
  const sync = byId('sync-stage');
  await expect(sync).toBeChecked();
  await byId('generate-button').click();
  await expect(byId('stop-apply')).toBeEnabled({ timeout: 55_000 });
  const latest = () => page.evaluate(() => (window as Window & { checkpointObservations?: boolean[] }).checkpointObservations?.at(-1));
  await byId('toggle-pause').click();
  await expect.poll(latest, { timeout: 8_000 }).toBe(true);
  await byId('toggle-pause').click();
  await expect.poll(latest, { timeout: 8_000 }).toBe(false);
  await byId('cancel').click();
  await expect(byId('stop-apply')).toHaveCount(0);
});
