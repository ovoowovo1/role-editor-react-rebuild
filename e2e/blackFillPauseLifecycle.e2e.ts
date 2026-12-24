import { expect, test } from '@playwright/test';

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
          worker.addEventListener('message', ({data}) => {
            if (typeof data?.stats?.paused === 'boolean') observations.push(data.stats.paused);
          });
        }
        return worker;
      }
    });
  });
  await page.goto('/');
  await page.locator('[data-tab-mode="deco"]').click();
  await page.locator('.choice-block').first().click();
  const byId=(id:string)=>page.getByTestId(`black-fill-${id}`);
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  const canvas=page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box=await canvas.boundingBox();
  if(!box)throw new Error('No canvas bounds');
  const cx=box.x+box.width/2,cy=box.y+box.height/2;
  for(const [x,y] of [[-75,-60],[75,-60],[75,60],[-75,60]])await page.mouse.click(cx+x,cy+y);
  await byId('zone-dump').click();
  for(const [x,y] of [[-44,-20],[-10,-20],[-10,20],[-44,20]])await page.mouse.click(cx+x,cy+y);
  await page.locator('[data-testid="black-area-fill-panel"] details.pin-outline-disclosure').last().locator('summary').click();
  const sync=byId('sync-stage');
  await expect(sync).toBeChecked();
  await byId('generate-button').click();
  await expect(byId('stop-apply')).toBeEnabled({ timeout: 55_000 });
  const latest = () => page.evaluate(() => (window as Window & { checkpointObservations: boolean[] }).checkpointObservations.at(-1));
  await byId('toggle-pause').click();
  await expect.poll(latest, { timeout: 8_000 }).toBe(true);
  await byId('toggle-pause').click();
  await expect.poll(latest, { timeout: 8_000 }).toBe(false);
  await byId('cancel').click();
  await expect(byId('stop-apply')).toHaveCount(0);
});
