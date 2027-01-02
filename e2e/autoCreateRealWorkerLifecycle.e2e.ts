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

interface RealWorkerLifecycleResult {
  uninterrupted: NormalizedAutoCreateResult;
  resumed: NormalizedAutoCreateResult;
  stopped: {
    errorName: string;
    checkpointStep: number;
    checkpointVersion: number;
    checkpointTotalSteps: number;
    progressMessage?: string;
    callbackCheckpointSteps: number[];
  };
  pixels: {
    previewHash: string;
    insertedHash: string;
    outsideAlphaPixels: number;
    renderedAlphaPixels: number;
    rotatedDecorationCount: number;
  };
}

test('real Chromium Worker completes, checkpoints on stop, and resumes deterministically', async ({ page }) => {
  test.setTimeout(120_000);

  let dedicatedWorkers = 0;
  page.on('worker', () => {
    dedicatedWorkers += 1;
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const lifecycle = await page.evaluate(async (): Promise<RealWorkerLifecycleResult> => {
    const [
      { runAutoCreateTwroleInWorker },
      { filterPartOptionsByCamp },
      { renderAutoCreateWorkspacePreview },
      { renderFullRoleToDataUrl },
      { insertDecorationBatchIntoRole },
      { DEFAULT_INSERT_SETTINGS },
      { makeRoleDocument }
    ] = await Promise.all([
      import('/src/lib/conversion/autoCreateTwroleWorkerClient.ts'),
      import('/src/data/options.ts'),
      import('/src/components/auto-create/autoCreateWorkspacePreview.ts'),
      import('/src/lib/stage/fullRoleRenderer.ts'),
      import('/src/lib/editor/editorImportMerge.ts'),
      import('/src/lib/editor/editorInsertSettings.ts'),
      import('/src/test/roleFixtures.ts')
    ]);

    const size = 32;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable in the E2E browser.');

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
        else reject(new Error('Could not encode the E2E target.'));
      }, 'image/png');
    });
    const targetFile = new File([blob], 'auto-create-worker-e2e.png', {
      type: 'image/png',
      lastModified: 0
    });
    // Two known-good atlas frames ensure checkpoint determinism also covers
    // the adaptive ExperienceMemory source/color statistics.
    const decoOptions = filterPartOptionsByCamp('deco', 'skydow').filter(option => option.code === 'skydow_deco_25' || option.code === 'skydow_deco_26');
    const settings = {
      tiles: 24,
      tileBudget: 24,
      seed: 0x51a7c0de,
      logEvery: 1,
      exportEvery: 4,
      candidateBatch: 24,
      replaceCandidateBatch: 8,
      colorTopk: 12,
      finalPruneRounds: 0,
      variantCacheItems: 256,
      experienceJson: 'auto-create-real-worker-e2e.json',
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

    const uninterrupted = await runAutoCreateTwroleInWorker({
      targetFile,
      decoOptions,
      settings
    });
    if (uninterrupted.engine !== 'wasm') {
      throw new Error(`Expected AutoCreate worker to use Wasm engine, got ${String(uninterrupted.engine)}.`);
    }

    const blankRole = makeRoleDocument({ decorations: [], groups: [] });
    const preview = await renderAutoCreateWorkspacePreview({ role: blankRole, result: uninterrupted });
    const inserted = insertDecorationBatchIntoRole(blankRole, uninterrupted.decorations, 'AutoCreate E2E', DEFAULT_INSERT_SETTINGS);
    if (!inserted) throw new Error('AutoCreate E2E did not produce any insertable decorations.');
    const workspaceRender = await renderFullRoleToDataUrl(inserted.role, {
      width: uninterrupted.targetWidth,
      height: uninterrupted.targetHeight,
      background: 'transparent',
      stageScale: 1 / uninterrupted.insertScale,
      includeImageData: true,
      debug: { onlyDecorations: true, hideHeadLayer: true }
    });
    if (!workspaceRender.imageData) throw new Error('Could not read the inserted workspace pixels.');

    const previewImage = new Image();
    previewImage.src = preview.dataUrl;
    await previewImage.decode();
    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = uninterrupted.targetWidth;
    previewCanvas.height = uninterrupted.targetHeight;
    const previewContext = previewCanvas.getContext('2d');
    if (!previewContext) throw new Error('Could not decode the workspace preview pixels.');
    previewContext.drawImage(previewImage, 0, 0);
    const previewPixels = previewContext.getImageData(0, 0, uninterrupted.targetWidth, uninterrupted.targetHeight).data;
    const insertedPixels = workspaceRender.imageData.data;
    const hashPixels = async (pixels: Uint8ClampedArray): Promise<string> => {
      const bytes = new Uint8Array(pixels);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    };
    let outsideAlphaPixels = 0;
    let renderedAlphaPixels = 0;
    for (let pixel = 0; pixel < size * size; pixel += 1) {
      const outputAlpha = insertedPixels[pixel * 4 + 3];
      if (outputAlpha > 0) renderedAlphaPixels += 1;
      if (rgba[pixel * 4 + 3] === 0 && outputAlpha > 0) outsideAlphaPixels += 1;
    }
    const pixels = {
      previewHash: await hashPixels(previewPixels),
      insertedHash: await hashPixels(insertedPixels),
      outsideAlphaPixels,
      renderedAlphaPixels,
      rotatedDecorationCount: uninterrupted.decorations.filter(decoration => Math.abs(decoration.rotation) > 1.0e-6).length
    };

    const controller = new AbortController();
    const callbackCheckpointSteps: number[] = [];
    type StoppedCheckpoint = {
      progress: { message?: string };
      snapshot: { step: number; version: number; totalSteps: number };
    };
    let stoppedCheckpoint: StoppedCheckpoint | null = null;
    let errorName = '';

    try {
      await runAutoCreateTwroleInWorker({
        targetFile,
        decoOptions,
        settings,
        signal: controller.signal,
        onProgress(progress) {
          if (progress.stage === 'run' && progress.step >= 1) controller.abort();
        },
        onCheckpoint(checkpoint) {
          callbackCheckpointSteps.push(checkpoint.snapshot.step);
          stoppedCheckpoint = checkpoint;
        }
      });
      throw new Error('The stopped Worker run unexpectedly completed.');
    } catch (error) {
      errorName = error instanceof Error ? error.name : String(error);
      const stoppedError = error as {
        checkpoint?: {
          progress: { message?: string };
          snapshot: { step: number; version: number; totalSteps: number };
        };
      };
      stoppedCheckpoint = stoppedError.checkpoint ?? stoppedCheckpoint;
    }

    if (!stoppedCheckpoint) throw new Error('The stopped Worker run did not return a checkpoint.');
    const checkpoint = stoppedCheckpoint;
    const resumed = await runAutoCreateTwroleInWorker({
      targetFile,
      decoOptions,
      settings,
      resumeSnapshot: checkpoint.snapshot as Parameters<typeof runAutoCreateTwroleInWorker>[0]['resumeSnapshot']
    });

    return {
      uninterrupted: normalize(uninterrupted),
      resumed: normalize(resumed),
      stopped: {
        errorName,
        checkpointStep: checkpoint.snapshot.step,
        checkpointVersion: checkpoint.snapshot.version,
        checkpointTotalSteps: checkpoint.snapshot.totalSteps,
        progressMessage: checkpoint.progress.message,
        callbackCheckpointSteps
      },
      pixels
    };
  });

  expect(dedicatedWorkers).toBeGreaterThanOrEqual(3);
  expect(lifecycle.uninterrupted.targetWidth).toBe(32);
  expect(lifecycle.uninterrupted.targetHeight).toBe(32);
  expect(lifecycle.uninterrupted.sourceCount).toBeGreaterThan(0);
  expect(lifecycle.stopped).toMatchObject({
    errorName: 'AutoCreateTwroleStoppedError',
    checkpointVersion: 4,
    checkpointTotalSteps: 24,
    progressMessage: 'stopped'
  });
  expect(lifecycle.stopped.checkpointStep).toBeGreaterThanOrEqual(1);
  expect(lifecycle.stopped.checkpointStep).toBeLessThan(24);
  expect(lifecycle.stopped.callbackCheckpointSteps).toContain(lifecycle.stopped.checkpointStep);
  expect(lifecycle.uninterrupted.accepted).toBeGreaterThan(0);
  expect(lifecycle.pixels.renderedAlphaPixels).toBeGreaterThan(0);
  expect(lifecycle.pixels.rotatedDecorationCount).toBeGreaterThan(0);
  expect(lifecycle.pixels.outsideAlphaPixels).toBe(0);
  expect(lifecycle.pixels.previewHash).toBe(lifecycle.pixels.insertedHash);

  // Decoration layer IDs and PNG bytes are intentionally excluded. The legacy
  // export, scores and counters are the deterministic engine contract.
  expect(lifecycle.resumed).toEqual(lifecycle.uninterrupted);
  const normalizedHash = createHash('sha256').update(JSON.stringify(lifecycle.uninterrupted)).digest('hex');
  expect(normalizedHash).toBe('1be9b22fe9c518f2454f19957d0342c8c6b288e9088e416daefc2a4b157310f0');
});

test('real Chromium Worker resumes v4 but safely restarts v1-v3 and malformed v4 snapshots', async ({ page }) => {
  test.setTimeout(120_000);

  let dedicatedWorkers = 0;
  page.on('worker', () => {
    dedicatedWorkers += 1;
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const comparison = await page.evaluate(async () => {
    const [{ runAutoCreateTwroleInWorker }, { filterPartOptionsByCamp }] = await Promise.all([
      import('/src/lib/conversion/autoCreateTwroleWorkerClient.ts'),
      import('/src/data/options.ts')
    ]);

    const size = 24;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable in the E2E browser.');

    const rgba = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        rgba[offset] = (x * 19 + y * 7) & 0xff;
        rgba[offset + 1] = (x * 3 + y * 23) & 0xff;
        rgba[offset + 2] = (x * 11 + y * 5) & 0xff;
        rgba[offset + 3] = 255;
      }
    }
    context.putImageData(new ImageData(rgba, size, size), 0, 0);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(value => {
        if (value) resolve(value);
        else reject(new Error('Could not encode the v4 snapshot E2E target.'));
      }, 'image/png');
    });
    const targetFile = new File([blob], 'auto-create-v4-snapshot-e2e.png', {
      type: 'image/png',
      lastModified: 0
    });

    const goodSource = filterPartOptionsByCamp('deco', 'skydow').find(option => option.code === 'skydow_deco_25');
    if (!goodSource) throw new Error('The known-good AutoCreate E2E source is missing.');
    const badSource = {
      ...goodSource,
      id: 'auto-create-e2e-broken-source',
      code: 'auto_create_e2e_broken_source',
      label: 'Broken E2E source',
      icon: '/__auto_create_e2e_missing_source__.png',
      atlas: undefined,
      source: 'mock' as const
    };
    const decoOptions = [goodSource, badSource];
    const settings = {
      tiles: 12,
      tileBudget: 12,
      seed: 0x13579bdf,
      logEvery: 1,
      exportEvery: 4,
      candidateBatch: 16,
      replaceCandidateBatch: 8,
      colorTopk: 8,
      finalPruneRounds: 1,
      variantCacheItems: 128,
      experienceJson: 'auto-create-v4-snapshot-e2e.json',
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

    const fresh = await runAutoCreateTwroleInWorker({ targetFile, decoOptions, settings });
    const stopController = new AbortController();
    type ResumeCheckpoint = {
      snapshot: NonNullable<Parameters<typeof runAutoCreateTwroleInWorker>[0]['resumeSnapshot']>;
    };
    let validV4Checkpoint: ResumeCheckpoint | null = null;
    try {
      await runAutoCreateTwroleInWorker({
        targetFile,
        decoOptions,
        settings,
        signal: stopController.signal,
        onCheckpoint(checkpoint) {
          if (validV4Checkpoint) return;
          validV4Checkpoint = checkpoint;
          stopController.abort();
        }
      });
    } catch (stopped) {
      validV4Checkpoint = validV4Checkpoint ?? (stopped as { checkpoint?: ResumeCheckpoint })?.checkpoint ?? null;
    }
    if (!validV4Checkpoint) throw new Error('Could not create a valid v4 checkpoint for resume testing.');

    const resumedProgressMessages: string[] = [];
    const resumedV4 = await runAutoCreateTwroleInWorker({
      targetFile,
      decoOptions,
      settings,
      resumeSnapshot: validV4Checkpoint.snapshot,
      onProgress(progress) {
        if (progress.message) resumedProgressMessages.push(progress.message);
      }
    });

    const legacyRuns = [];
    for (const version of [1, 2, 3]) {
      const progressMessages: string[] = [];
      const legacySnapshot = {
        ...validV4Checkpoint.snapshot,
        version
      } as NonNullable<Parameters<typeof runAutoCreateTwroleInWorker>[0]['resumeSnapshot']>;
      const result = await runAutoCreateTwroleInWorker({
        targetFile,
        decoOptions,
        settings,
        resumeSnapshot: legacySnapshot,
        onProgress(progress) {
          if (progress.message) progressMessages.push(progress.message);
        }
      });
      legacyRuns.push({ version, result: normalize(result), progressMessages });
    }

    const malformedV4Snapshot = {
      ...validV4Checkpoint.snapshot,
      tiles: [null]
    } as unknown as NonNullable<Parameters<typeof runAutoCreateTwroleInWorker>[0]['resumeSnapshot']>;
    const malformedV4ProgressMessages: string[] = [];
    const fromMalformedV4 = await runAutoCreateTwroleInWorker({
      targetFile,
      decoOptions,
      settings,
      resumeSnapshot: malformedV4Snapshot,
      onProgress(progress) {
        if (progress.message) malformedV4ProgressMessages.push(progress.message);
      }
    });

    const missingFinalPruneStepSnapshot = {
      ...validV4Checkpoint.snapshot
    } as Partial<ResumeCheckpoint['snapshot']>;
    delete missingFinalPruneStepSnapshot.finalPruneStep;
    const missingFinalPruneStepProgressMessages: string[] = [];
    const fromMissingFinalPruneStep = await runAutoCreateTwroleInWorker({
      targetFile,
      decoOptions,
      settings,
      resumeSnapshot: missingFinalPruneStepSnapshot as NonNullable<Parameters<typeof runAutoCreateTwroleInWorker>[0]['resumeSnapshot']>,
      onProgress(progress) {
        if (progress.message) missingFinalPruneStepProgressMessages.push(progress.message);
      }
    });

    const invalidStateSnapshots = [
      {
        kind: 'fractional-step',
        snapshot: {
          ...validV4Checkpoint.snapshot,
          step: validV4Checkpoint.snapshot.step + 0.5
        }
      },
      {
        kind: 'final-prune-before-run-finished',
        snapshot: {
          ...validV4Checkpoint.snapshot,
          step: Math.min(validV4Checkpoint.snapshot.step, validV4Checkpoint.snapshot.totalSteps - 1),
          finalPruneStep: 1
        }
      },
      {
        kind: 'invalid-rng-state',
        snapshot: {
          ...validV4Checkpoint.snapshot,
          rngState: 0
        }
      },
      {
        kind: 'inconsistent-counters',
        snapshot: {
          ...validV4Checkpoint.snapshot,
          accepted: validV4Checkpoint.snapshot.accepted + 1
        }
      },
      {
        kind: 'settings-signature-mismatch',
        snapshot: {
          ...validV4Checkpoint.snapshot,
          settingsSignature: `${validV4Checkpoint.snapshot.settingsSignature}:changed`
        }
      },
      {
        kind: 'malformed-experience-state',
        snapshot: {
          ...validV4Checkpoint.snapshot,
          experienceState: '{bad'
        }
      }
    ];
    const invalidStateRuns = [];
    for (const invalid of invalidStateSnapshots) {
      const progressMessages: string[] = [];
      const result = await runAutoCreateTwroleInWorker({
        targetFile,
        decoOptions,
        settings,
        resumeSnapshot: invalid.snapshot,
        onProgress(progress) {
          if (progress.message) progressMessages.push(progress.message);
        }
      });
      invalidStateRuns.push({
        kind: invalid.kind,
        result: normalize(result),
        progressMessages
      });
    }

    return {
      fresh: normalize(fresh),
      checkpointVersion: validV4Checkpoint.snapshot.version,
      resumedV4: normalize(resumedV4),
      legacyRuns,
      fromMalformedV4: normalize(fromMalformedV4),
      resumedProgressMessages,
      malformedV4ProgressMessages,
      fromMissingFinalPruneStep: normalize(fromMissingFinalPruneStep),
      missingFinalPruneStepProgressMessages,
      invalidStateRuns,
      warnings: fromMalformedV4.warnings
    };
  });

  expect(dedicatedWorkers).toBeGreaterThanOrEqual(10);
  expect(comparison.checkpointVersion).toBe(4);
  expect(comparison.resumedProgressMessages).toContain('resumed');
  expect(comparison.resumedV4).toEqual(comparison.fresh);
  for (const legacy of comparison.legacyRuns) {
    expect(legacy.progressMessages).not.toContain('resumed');
    expect(legacy.result).toEqual(comparison.fresh);
  }
  expect(comparison.legacyRuns.map(legacy => legacy.version)).toEqual([1, 2, 3]);
  expect(comparison.malformedV4ProgressMessages).not.toContain('resumed');
  expect(comparison.fromMalformedV4).toEqual(comparison.fresh);
  expect(comparison.missingFinalPruneStepProgressMessages).not.toContain('resumed');
  expect(comparison.fromMissingFinalPruneStep).toEqual(comparison.fresh);
  expect(comparison.invalidStateRuns.map(run => run.kind)).toEqual([
    'fractional-step',
    'final-prune-before-run-finished',
    'invalid-rng-state',
    'inconsistent-counters',
    'settings-signature-mismatch',
    'malformed-experience-state'
  ]);
  for (const invalid of comparison.invalidStateRuns) {
    expect(invalid.progressMessages).not.toContain('resumed');
    expect(invalid.result).toEqual(comparison.fresh);
  }
  expect(comparison.fromMalformedV4.sourceCount).toBe(1);
  expect(comparison.warnings.some(warning => warning.includes('Broken E2E source'))).toBe(true);
});
