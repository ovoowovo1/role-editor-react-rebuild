import { expect, test } from '@playwright/test';

test('fill exits after all search lanes are unavailable and can be retried', async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 5 });
    let run = 0;
    let lane = 0;
    class SimulatedFillWorker {
      onmessage?: (event: { data: unknown }) => void;
      private timeout?: ReturnType<typeof setTimeout>;
      private readonly lane: number;
      private readonly run: number;
      constructor(private readonly isVerifier: boolean) {
        if (isVerifier) {
          run++;
          lane = 0;
        }
        this.run = run;
        this.lane = isVerifier ? -1 : lane++;
        if (this.run === 1 && this.lane === 1) throw new Error('No worker slot');
      }
      postMessage(message: { request?: { parts: Array<{ code: string; label: string }> } }) {
        if (this.run === 1 && !this.isVerifier) {
          const data = this.lane === 0
            ? { type: 'done', result: null }
            : { type: 'error', message: 'Search worker could not start (test)' };
          this.timeout = setTimeout(() => this.onmessage?.({ data }), this.lane === 0 ? 1 : 30);
        } else if (this.run === 2 && this.isVerifier) {
          const part = message.request?.parts[0];
          if (!part) return;
          this.timeout = setTimeout(() => this.onmessage?.({ data: {
            stats: { seed: 1, branch: 'verify', attempts: 1, mode: 'coverage', paused: false },
            best: {
              decorations: [{ id: 'verified-retry', assetId: part.code, name: part.label,
                code: part.code, x: 0, y: 0, scaleX: 0.2, scaleY: 0.2, rotation: 0, visible: true, opacity: 1 }],
              verification: { scale: 8, covered: 91, total: 100 },
              originalLayerCount: 1, coveredRatio: 0.91, leakRatio: 0, leakSamples: 0,
              backgroundLoss: 0, exposedSamples: 0, spillSamples: 0, largestLeakArea: 0
            }
          } }), 20);
        }
      }
      terminate() { clearTimeout(this.timeout); }
    }
    window.Worker = new Proxy(NativeWorker, {
      construct(target, args) {
        const url = String(args[0]);
        if (/\/precisionFill\.worker\./.test(url)) return new SimulatedFillWorker(true);
        if (/\/blackAreaFill\.worker\./.test(url)) return new SimulatedFillWorker(false);
        return Reflect.construct(target, args);
      }
    });
  });
  await page.goto('/');
  await page.getByLabel('陣營').selectOption('third');
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  const canvas = page.locator('.pixi-host canvas');
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Expected a visible editor canvas');
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const polygon = async (zone: 'target' | 'dump', dx: number, dy: number) => {
    if (zone === 'dump') await page.getByTestId('black-fill-zone-dump').click();
    for (const [x, y] of [[-dx, -dy], [dx, -dy], [dx, dy], [-dx, dy]]) {
      await page.mouse.click(cx + x, cy + y);
    }
    await expect(page.getByTestId(`black-fill-zone-${zone}`)).toContainText('(4)');
  };
  await polygon('target', 65, 55);
  await polygon('dump', 21, 16);
  const generate = page.getByTestId('black-fill-generate-button');
  await expect(generate).toBeEnabled();
  await generate.click();
  const message = page.getByTestId('black-area-fill-panel').getByText('Search worker could not start (test)', { exact: false });
  await expect(message).toBeVisible({ timeout: 6_000 });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(message).toBeHidden();
  await expect(page.getByTestId('black-fill-stop-apply')).toBeEnabled();
  await page.getByTestId('black-fill-cancel').click();
  await expect(generate).toBeEnabled();
});
