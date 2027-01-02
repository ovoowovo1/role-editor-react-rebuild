import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

interface NormalizedAutoCreateResult {
  exportJson: { deco: Array<{ c: string; x: number; y: number; sx: number; sy: number; r: number }> };
  mse: number;
  accepted: number;
  rejected: number;
  pruned: number;
  replaced: number;
  targetWidth: number;
  targetHeight: number;
  sourceCount: number;
}

test('real Chromium Worker stops and resumes final prune without duplicate checkpoints or result drift', async ({ page }) => {
  test.setTimeout(120_000);

  let dedicatedWorkers = 0;
  page.on('worker', () => {
    dedicatedWorkers += 1;
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const lifecycle = await page.evaluate(async () => {
    const [{ runAutoCreateTwroleInWorker }, { filterPartOptionsByCamp }] = await Promise.all([
      import('/src/lib/conversion/autoCreateTwroleWorkerClient.ts'),
      import('/src/data/options.ts')
    ]);

    const size = 32;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable in the final-prune E2E browser.');

    const rgba = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        const dx = x - (size - 1) / 2;
        const dy = y - (size - 1) / 2;
        const inside = dx * dx + dy * dy <= 13 * 13;
        rgba[offset] = (x * 17 + y * 3) & 0xff;
        rgba[offset + 1] = (x * 5 + y * 13) & 0xff;
        rgba[offset + 2] = (x * 7 + y * 11) & 0xff;
        rgba[offset + 3] = inside ? 255 : 0;
      }
    }
    context.putImageData(new ImageData(rgba, size, size), 0, 0);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(value => {
        if (value) resolve(value);
        else reject(new Error('Could not encode the final-prune E2E target.'));
      }, 'image/png');
    });
    const targetFile = new File([blob], 'auto-create-final-prune-e2e.png', {
      type: 'image/png',
      lastModified: 0
    });
    const decoOptions = filterPartOptionsByCamp('deco', 'skydow').filter(option => option.code === 'skydow_deco_25');
    const settings = {
      tiles: 24,
      tileBudget: 24,
      seed: 0x51a7c0de,
      logEvery: 1,
      // Keep the callback count isolated to the terminal final-prune stop.
      exportEvery: 0,
      candidateBatch: 24,
      replaceCandidateBatch: 8,
      colorTopk: 12,
      removeEvery: 100_000,
      replaceEvery: 100_000,
      finalPruneRounds: 8,
      // Make each final-prune round removable without changing add scoring.
      prunePenaltyFactor: 1.0e12,
      variantCacheItems: 256,
      experienceJson: 'auto-create-final-prune-e2e.json',
      resetExperience: true
    };

    const normalize = (result: Awaited<ReturnType<typeof runAutoCreateTwroleInWorker>>): NormalizedAutoCreateResult => ({
      exportJson: result.exportJson,
      mse: result.mse,
      accepted: result.accepted,
      rejected: result.rejected,
      pruned: result.pruned,
      replaced: result.replaced,
      targetWidth: result.targetWidth,
      targetHeight: result.targetHeight,
      sourceCount: result.sourceCount
    });

    const uninterrupted = await runAutoCreateTwroleInWorker({ targetFile, decoOptions, settings });
    if (uninterrupted.accepted <= 0) {
      throw new Error('The final-prune E2E fixture did not create a prunable decoration.');
    }

    const stopController = new AbortController();
    const callbackCheckpoints: Array<{
      stage: string;
      message?: string;
      snapshotStep: number;
      finalPruneStep: number;
    }> = [];
    const stoppedProgressMessages: string[] = [];
    let stoppedErrorName = '';
    type StoppedCheckpoint = {
      progress: { stage: string; message?: string };
      snapshot: NonNullable<Parameters<typeof runAutoCreateTwroleInWorker>[0]['resumeSnapshot']>;
    };
    let stoppedCheckpoint: StoppedCheckpoint | null = null;

    try {
      await runAutoCreateTwroleInWorker({
        targetFile,
        decoOptions,
        settings,
        signal: stopController.signal,
        onProgress(progress) {
          if (progress.message) stoppedProgressMessages.push(progress.message);
          if (progress.stage === 'final' && progress.message === 'final prune' && progress.step >= 1) {
            stopController.abort();
          }
        },
        onCheckpoint(checkpoint) {
          callbackCheckpoints.push({
            stage: checkpoint.progress.stage,
            message: checkpoint.progress.message,
            snapshotStep: checkpoint.snapshot.step,
            finalPruneStep: checkpoint.snapshot.finalPruneStep
          });
          stoppedCheckpoint = checkpoint;
        }
      });
      throw new Error('The final-prune stop run unexpectedly completed.');
    } catch (caught) {
      stoppedErrorName = caught instanceof Error ? caught.name : String(caught);
      stoppedCheckpoint = (caught as { checkpoint?: StoppedCheckpoint }).checkpoint ?? stoppedCheckpoint;
    }

    if (!stoppedCheckpoint) throw new Error('The final-prune stop did not produce a checkpoint.');
    const checkpoint = stoppedCheckpoint;
    const resumedProgressMessages: string[] = [];
    const resumed = await runAutoCreateTwroleInWorker({
      targetFile,
      decoOptions,
      settings,
      resumeSnapshot: checkpoint.snapshot,
      onProgress(progress) {
        if (progress.message) resumedProgressMessages.push(progress.message);
      }
    });

    return {
      uninterrupted: normalize(uninterrupted),
      resumed: normalize(resumed),
      stoppedErrorName,
      stoppedProgressMessages,
      resumedProgressMessages,
      callbackCheckpoints,
      terminalCheckpoint: {
        stage: checkpoint.progress.stage,
        message: checkpoint.progress.message,
        snapshotStep: checkpoint.snapshot.step,
        totalSteps: checkpoint.snapshot.totalSteps,
        finalPruneStep: checkpoint.snapshot.finalPruneStep
      }
    };
  });

  expect(dedicatedWorkers).toBeGreaterThanOrEqual(3);
  expect(lifecycle.stoppedErrorName).toBe('AutoCreateTwroleStoppedError');
  expect(lifecycle.stoppedProgressMessages).toContain('final prune');
  expect(lifecycle.callbackCheckpoints).toHaveLength(1);
  expect(lifecycle.callbackCheckpoints[0]).toMatchObject({
    stage: 'final',
    message: 'stopped',
    finalPruneStep: 1
  });
  expect(lifecycle.terminalCheckpoint).toMatchObject({
    stage: 'final',
    message: 'stopped',
    snapshotStep: 24,
    totalSteps: 24,
    finalPruneStep: 1
  });
  expect(lifecycle.resumedProgressMessages).toContain('resumed');
  expect(lifecycle.resumed).toEqual(lifecycle.uninterrupted);

  const uninterruptedHash = createHash('sha256').update(JSON.stringify(lifecycle.uninterrupted)).digest('hex');
  const resumedHash = createHash('sha256').update(JSON.stringify(lifecycle.resumed)).digest('hex');
  expect(resumedHash).toBe(uninterruptedHash);
});

test('real Chromium Worker serializes empty and no-placement target errors', async ({ page }) => {
  test.setTimeout(60_000);

  let dedicatedWorkers = 0;
  page.on('worker', () => {
    dedicatedWorkers += 1;
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const errors = await page.evaluate(async () => {
    const [{ runAutoCreateTwroleInWorker }, { filterPartOptionsByCamp }] = await Promise.all([
      import('/src/lib/conversion/autoCreateTwroleWorkerClient.ts'),
      import('/src/data/options.ts')
    ]);
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable in the E2E browser.');
    const decoOptions = filterPartOptionsByCamp('deco', 'skydow').filter(option => option.code === 'skydow_deco_25');

    const runInvalidTarget = async (name: string) => {
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(value => (value ? resolve(value) : reject(new Error(`Could not encode ${name}.`))), 'image/png');
      });
      const targetFile = new File([blob], `${name}.png`, { type: 'image/png', lastModified: 0 });
      try {
        await runAutoCreateTwroleInWorker({
          targetFile,
          decoOptions,
          settings: { tiles: 1, seed: 123, finalPruneRounds: 0, resetExperience: true }
        });
        return { name: '', message: 'unexpected success' };
      } catch (caught) {
        return {
          name: caught instanceof Error ? caught.name : '',
          message: caught instanceof Error ? caught.message : String(caught)
        };
      }
    };

    const transparent = await runInvalidTarget('fully-transparent');
    context.fillStyle = '#ffffff';
    context.fillRect(4, 4, 1, 1);
    const noPlacement = await runInvalidTarget('no-placement-area');
    return { transparent, noPlacement };
  });

  expect(dedicatedWorkers).toBe(2);
  expect(errors.transparent.name).toBe('AutoCreateEmptyTargetError');
  expect(errors.transparent.message).toMatch(/fully transparent/i);
  expect(errors.noPlacement.name).toBe('AutoCreateNoPlacementAreaError');
  expect(errors.noPlacement.message).toMatch(/safely contain/i);
});

test('native AutoCreate rasters match Pixi frame-one output for the three special GAF decorations', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const metrics = await page.evaluate(async () => {
    const [
      { partOptions },
      { optionToSourceTile },
      { DEFAULT_AUTO_CREATE_TWROLE_SETTINGS },
      { renderFullRoleToDataUrl },
      { makeDecorationLayer, makeRoleDocument },
      { resolveGafFrameOneDisplayList },
      { decorationRuntimeManifest }
    ] = await Promise.all([
      import('/src/data/options.ts'),
      import('/src/lib/conversion/auto-create-twrole/sourcePipeline.ts'),
      import('/src/lib/conversion/auto-create-twrole/contracts.ts'),
      import('/src/lib/stage/fullRoleRenderer.ts'),
      import('/src/test/roleFixtures.ts'),
      import('/src/lib/runtime/gafFrameDisplayList.ts'),
      import('/src/lib/runtime/gafRuntimeManifest.ts')
    ]);
    if (!decorationRuntimeManifest) throw new Error('Expected the GAF decoration runtime manifest.');

    const codes = ['third_deco_05', 'third_xmas_deco_05', 'royal_xmas_deco_06'];
    const output: Array<{
      code: string;
      displayItems: number;
      sourceAlphaPixels: number;
      pixiAlphaPixels: number;
      alphaIou: number;
      alphaSumRatio: number;
      meanPremultipliedError: number;
      sourceMaxAlpha: number;
      pixiMaxAlpha: number;
    }> = [];

    for (let sourceIndex = 0; sourceIndex < codes.length; sourceIndex += 1) {
      const code = codes[sourceIndex];
      const sourceOption = partOptions.deco.find(option => option.code === code);
      if (!sourceOption) throw new Error(`Missing special GAF option ${code}.`);
      const source = await optionToSourceTile(sourceOption, sourceIndex, {
        ...DEFAULT_AUTO_CREATE_TWROLE_SETTINGS,
        maxTileSize: 40
      });
      if (!source) throw new Error(`Could not rasterize special GAF option ${code}.`);
      const sourceContext = source.canvas.getContext('2d', { willReadFrequently: true });
      if (!sourceContext || !('getImageData' in sourceContext)) throw new Error(`Could not read source raster ${code}.`);
      const sourcePixels = sourceContext.getImageData(0, 0, source.thumbW, source.thumbH).data;

      const decoration = makeDecorationLayer(`special-${code}`, {
        code,
        assetId: sourceOption.id,
        name: sourceOption.label,
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        opacity: 1,
        visible: true
      });
      const canvasSize = 256;
      const rendered = await renderFullRoleToDataUrl(makeRoleDocument({ decorations: [decoration], groups: [] }), {
        width: canvasSize,
        height: canvasSize,
        background: 'transparent',
        stageScale: 1,
        includeImageData: true,
        debug: { onlyDecorations: true, hideHeadLayer: true }
      });
      if (!rendered.imageData) throw new Error(`Could not read Pixi output ${code}.`);

      const originX = source.localCenterX - source.thumbW / 2;
      const originY = source.localCenterY - source.thumbH / 2;
      const cropX = Math.round(canvasSize / 2 + originX);
      const cropY = Math.round(canvasSize / 2 + originY);
      let sourceAlphaPixels = 0;
      let pixiAlphaPixels = 0;
      let alphaIntersection = 0;
      let alphaUnion = 0;
      let sourceAlphaSum = 0;
      let pixiAlphaSum = 0;
      let premultipliedError = 0;
      let sourceMaxAlpha = 0;
      let pixiMaxAlpha = 0;

      for (let y = 0; y < source.thumbH; y += 1) {
        for (let x = 0; x < source.thumbW; x += 1) {
          const sourceOffset = (y * source.thumbW + x) * 4;
          const pixiOffset = ((cropY + y) * canvasSize + cropX + x) * 4;
          const sourceAlpha = sourcePixels[sourceOffset + 3];
          const pixiAlpha = rendered.imageData.data[pixiOffset + 3];
          const sourceVisible = sourceAlpha > 0;
          const pixiVisible = pixiAlpha > 0;
          if (sourceVisible) sourceAlphaPixels += 1;
          if (pixiVisible) pixiAlphaPixels += 1;
          if (sourceVisible && pixiVisible) alphaIntersection += 1;
          if (sourceVisible || pixiVisible) alphaUnion += 1;
          sourceAlphaSum += sourceAlpha;
          pixiAlphaSum += pixiAlpha;
          sourceMaxAlpha = Math.max(sourceMaxAlpha, sourceAlpha);
          pixiMaxAlpha = Math.max(pixiMaxAlpha, pixiAlpha);
          for (let channel = 0; channel < 3; channel += 1) {
            const sourcePremultiplied = (sourcePixels[sourceOffset + channel] * sourceAlpha) / 255;
            const pixiPremultiplied = (rendered.imageData.data[pixiOffset + channel] * pixiAlpha) / 255;
            premultipliedError += Math.abs(sourcePremultiplied - pixiPremultiplied);
          }
          premultipliedError += Math.abs(sourceAlpha - pixiAlpha);
        }
      }

      output.push({
        code,
        displayItems: resolveGafFrameOneDisplayList(decorationRuntimeManifest, code).length,
        sourceAlphaPixels,
        pixiAlphaPixels,
        alphaIou: alphaIntersection / Math.max(1, alphaUnion),
        alphaSumRatio: pixiAlphaSum / Math.max(1, sourceAlphaSum),
        meanPremultipliedError: premultipliedError / Math.max(1, source.thumbW * source.thumbH * 4),
        sourceMaxAlpha,
        pixiMaxAlpha
      });
    }
    return output;
  });

  expect(metrics.map(metric => metric.displayItems)).toEqual([1, 3, 3]);
  for (const metric of metrics) {
    expect(metric.sourceAlphaPixels, metric.code).toBeGreaterThan(0);
    expect(metric.pixiAlphaPixels, metric.code).toBeGreaterThan(0);
    expect(metric.alphaIou, metric.code).toBeGreaterThan(0.9);
    expect(metric.alphaSumRatio, metric.code).toBeGreaterThan(0.9);
    expect(metric.alphaSumRatio, metric.code).toBeLessThan(1.1);
    expect(metric.meanPremultipliedError, metric.code).toBeLessThan(12);
  }
  const halfAlpha = metrics.find(metric => metric.code === 'third_deco_05');
  expect(halfAlpha?.sourceMaxAlpha).toBeLessThanOrEqual(128);
  expect(halfAlpha?.pixiMaxAlpha).toBeLessThanOrEqual(128);
});
