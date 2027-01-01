import { test, expect } from '@playwright/test';
import { openBlackFillPanel, pinOffsets } from './blackFill.helpers';

test('verified layouts update the center canvas before apply and clear on cancel', async ({ page }) => {
  test.setTimeout(60000);
  const byId = (id: string) => page.getByTestId('black-fill-' + id);
  const center = await openBlackFillPanel(page, { addInitialDeco: true });
  const { cx, cy } = center;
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
  const dark = async () => {
    const image = await page.screenshot({ clip: { x: cx - 75, y: cy - 60, width: 150, height: 120 } });
    const base64 = image.toString('base64');
    return page.evaluate(async b64 => {
      const res = await fetch('data:image/png;base64,' + b64);
      const bitmap = await createImageBitmap(await res.blob());
      const c = document.createElement('canvas');
      c.width = bitmap.width;
      c.height = bitmap.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) if (Math.max(data[i], data[i + 1], data[i + 2]) < 36) count++;
      return count;
    }, base64);
  };
  const base = await dark();
  await byId('generate-button').click();
  await expect(byId('stop-apply')).toBeEnabled({ timeout: 20000 });
  await expect.poll(dark, { timeout: 15000 }).toBeGreaterThan(base + 600);
  await sync.uncheck();
  await expect.poll(dark).toBeLessThan(base + 300);
  await sync.check();
  await expect.poll(dark).toBeGreaterThan(base + 600);
  await byId('cancel').click();
  await expect.poll(dark).toBeLessThan(base + 300);
});

test('partial verified fill resumes its search after pause and mode changes', async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    const counters = { started: 0, stopped: 0 };
    let verifier: FakeFillWorker | undefined;
    Object.assign(window, {
      fillSearchCounters: counters,
      sendStaleCompact: () => verifier?.sendStaleCompact()
    });
    Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 2 });
    class FakeFillWorker {
      onmessage?: (event: { data: unknown }) => void;
      private readonly precision: boolean;
      private mode = 'coverage';
      private paused = false;
      private revision = 0;
      constructor(url: string) {
        this.precision = url.includes('precisionFill.worker');
        if (this.precision) verifier = this;
      }
      sendStaleCompact() {
        this.onmessage?.({
          data: {
            revision: this.revision - 1,
            stats: { seed: 1, branch: 'verify', attempts: 2, mode: 'compact', paused: false }
          }
        });
      }
      postMessage(message: {
        request?: { parts: Array<{ code: string; assetId?: string; name?: string }> };
        mode?: string;
        control?: string;
        revision?: number;
      }) {
        if (!this.precision) {
          if (message.mode === 'search') counters.started++;
          return;
        }
        const part = message.request?.parts[0];
        if (message.control === 'setMode' && message.mode) {
          this.mode = message.mode;
          this.revision = message.revision ?? 0;
        }
        if (message.control === 'pause' || message.control === 'resume') this.paused = message.control === 'pause';
        setTimeout(
          () =>
            this.onmessage?.({
              data: {
                revision: this.revision,
                stats: {
                  seed: 1,
                  branch: 'verify',
                  attempts: 1,
                  outside: 0,
                  color: 0,
                  noGain: 0,
                  limit: 0,
                  empty: 0,
                  mode: this.mode,
                  paused: this.paused
                },
                ...(part && {
                  best: {
                    decorations: [
                      {
                        ...part,
                        id: 'verified-preview',
                        assetId: part.assetId ?? part.code,
                        name: part.name ?? part.code,
                        x: 0,
                        y: 0,
                        scaleX: 0.2,
                        scaleY: 0.2,
                        rotation: 0,
                        visible: true,
                        opacity: 1
                      }
                    ],
                    verification: { scale: 8, covered: 91, total: 100 },
                    originalLayerCount: 1,
                    coveredRatio: 0.91,
                    leakRatio: 0,
                    leakSamples: 0,
                    backgroundLoss: 0,
                    exposedSamples: 0,
                    spillSamples: 0,
                    largestLeakArea: 0
                  }
                })
              }
            }),
          0
        );
      }
      terminate() {
        if (!this.precision) counters.stopped++;
      }
    }
    window.Worker = new Proxy(NativeWorker, {
      construct(target, args) {
        const url = String(args[0]);
        if (/\/(?:precisionFill|blackAreaFill)\.worker\./.test(url)) return new FakeFillWorker(url);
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
  const box = (await canvas.boundingBox())!;
  const cx = box.x + box.width / 2,
    cy = box.y + box.height / 2;
  for (const [x, y] of [
    [-65, -55],
    [65, -55],
    [65, 55],
    [-65, 55]
  ]) {
    await page.mouse.click(cx + x, cy + y);
  }
  await expect(page.getByTestId('black-fill-zone-target')).toContainText('(4)');
  await page.getByTestId('black-fill-zone-dump').click();
  for (const [x, y] of [
    [-24, -15],
    [12, -15],
    [12, 15],
    [-24, 15]
  ]) {
    await page.mouse.click(cx + x, cy + y);
  }
  await expect(page.getByTestId('black-fill-zone-dump')).toContainText('(4)');
  const generate = page.getByTestId('black-fill-generate-button');
  await expect(generate).toBeEnabled({ timeout: 10_000 });
  await generate.click();
  const apply = page.getByTestId('black-fill-stop-apply');
  await expect(apply).toBeEnabled();
  const workerCounts = () => page.evaluate(() => (window as Window & { fillSearchCounters?: { started: number; stopped: number } }).fillSearchCounters);
  await expect.poll(workerCounts).toEqual({ started: 1, stopped: 0 });
  const pause = page.getByTestId('black-fill-toggle-pause');
  await pause.click();
  await expect.poll(workerCounts).toEqual({ started: 1, stopped: 1 });
  await expect(apply).toBeEnabled();
  await pause.click();
  await expect.poll(workerCounts).toEqual({ started: 2, stopped: 1 });
  const mode = page.getByTestId('black-fill-toggle-mode');
  await mode.click();
  await expect.poll(workerCounts).toEqual({ started: 2, stopped: 2 });
  await mode.click();
  await expect.poll(workerCounts).toEqual({ started: 3, stopped: 2 });
  await page.evaluate(() => {
    const { sendStaleCompact } = window as Window & { sendStaleCompact?: () => void };
    if (!sendStaleCompact) throw new Error('Missing sendStaleCompact');
    sendStaleCompact();
  });
  await expect.poll(workerCounts).toEqual({ started: 3, stopped: 2 });
  await expect(apply).toBeEnabled();
  await page.getByTestId('black-fill-cancel').click();
  await expect.poll(workerCounts).toEqual({ started: 3, stopped: 3 });
});
