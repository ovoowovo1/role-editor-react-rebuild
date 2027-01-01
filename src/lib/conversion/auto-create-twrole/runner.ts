import type { DecorationLayer } from '../../../types/role';
import { roleExportScaleForTarget } from './candidateSearch';
import { ColorLearningCollage } from './collageEngine';
import {
  AUTO_CREATE_SNAPSHOT_VERSION,
  type AutoCreateTwroleCheckpoint,
  type AutoCreateTwroleLegacyDecoEntry,
  type AutoCreateTwroleProgress,
  type AutoCreateTwroleProgressStage,
  type AutoCreateTwroleResult,
  type AutoCreateTwroleSettings,
  type AutoCreateTwroleSnapshot,
  AutoCreateTwroleStoppedError,
  autoCreateSnapshotSettingsSignature,
  DEFAULT_AUTO_CREATE_TWROLE_SETTINGS,
  type RunAutoCreateTwroleOptions
} from './contracts';
import type { AutoCreateDiagnosticsCollector } from './diagnostics';
import type { TargetImageData } from './internalTypes';
import { SeededRandom } from './numericCore';
import { nextFrame, throwIfAborted } from './platform';
import { loadSourceTiles, loadTargetImage, sourceSignatureForTiles, targetSignatureForImage } from './sourcePipeline';
import { loadAutoCreateWasmExports, WasmCollageEngine } from './wasmCollageEngine';

function hasValidSnapshotState(snapshot: NonNullable<RunAutoCreateTwroleOptions['resumeSnapshot']>): boolean {
  const counters = [snapshot.accepted, snapshot.rejected, snapshot.pruned, snapshot.replaced];
  return (
    Number.isInteger(snapshot.step) &&
    Number.isInteger(snapshot.totalSteps) &&
    Number.isInteger(snapshot.seed) &&
    Number.isInteger(snapshot.rngState) &&
    snapshot.rngState >= 1 &&
    snapshot.rngState <= 0xffffffff &&
    (snapshot.rngSpareNormal === null || Number.isFinite(snapshot.rngSpareNormal)) &&
    counters.every(value => Number.isInteger(value) && value >= 0) &&
    Number.isFinite(snapshot.mse) &&
    snapshot.mse >= 0 &&
    Number.isInteger(snapshot.finalPruneStep) &&
    snapshot.finalPruneStep >= 0 &&
    typeof snapshot.settingsSignature === 'string' &&
    snapshot.settingsSignature.length > 0 &&
    typeof snapshot.experienceState === 'string' &&
    snapshot.experienceState.length > 0 &&
    Array.isArray(snapshot.tiles) &&
    snapshot.accepted - snapshot.pruned === snapshot.tiles.length &&
    Array.isArray(snapshot.warnings) &&
    snapshot.warnings.every(warning => typeof warning === 'string')
  );
}

type CollageProgressSource = Pick<ColorLearningCollage, 'currentMse' | 'activeCount' | 'accepted' | 'rejected' | 'pruned' | 'replaced'>;

interface CollageEngine extends CollageProgressSource {
  readonly kind: 'wasm' | 'ts';
  runStep(step: number, totalSteps: number): boolean;
  tryPruneOnce(): boolean;
  recomputeErrors(): void;
  previewDataUrl(): Promise<string>;
  exportResultTiles(): { decorations: DecorationLayer[]; legacy: AutoCreateTwroleLegacyDecoEntry[] };
  exportCheckpointTiles(): {
    decorations: DecorationLayer[];
    legacy: AutoCreateTwroleLegacyDecoEntry[];
    snapshotTiles: AutoCreateTwroleSnapshot['tiles'];
  };
  restoreFromSnapshot(snapshot: AutoCreateTwroleSnapshot): boolean;
  createSnapshot(
    step: number,
    totalSteps: number,
    finalPruneStep: number,
    seed: number,
    target: Pick<TargetImageData, 'width' | 'height' | 'sourceWidth' | 'sourceHeight'>,
    targetSignature: string,
    warnings: string[],
    signatures?: Pick<AutoCreateTwroleSnapshot, 'sourceSignature' | 'settingsSignature'>,
    precomputedTiles?: AutoCreateTwroleSnapshot['tiles']
  ): AutoCreateTwroleSnapshot;
  saveMemory?(): void;
  syncDiagnostics?(): void;
  destroy?(): void;
}

export function createProgress(
  collage: CollageProgressSource,
  stage: AutoCreateTwroleProgressStage,
  step: number,
  total: number,
  message?: string,
  engine?: 'wasm' | 'ts'
): AutoCreateTwroleProgress {
  return {
    stage,
    step,
    total,
    mse: collage.currentMse(),
    active: collage.activeCount(),
    accepted: collage.accepted,
    rejected: collage.rejected,
    pruned: collage.pruned,
    replaced: collage.replaced,
    message,
    ...(engine ? { engine } : {})
  };
}

export async function runAutoCreateTwrole(options: RunAutoCreateTwroleOptions): Promise<AutoCreateTwroleResult> {
  return runAutoCreateTwroleInternal(options, null);
}

export async function runAutoCreateTwroleWithDiagnostics(
  options: RunAutoCreateTwroleOptions,
  diagnostics: AutoCreateDiagnosticsCollector
): Promise<AutoCreateTwroleResult> {
  return runAutoCreateTwroleInternal(options, diagnostics);
}

async function runAutoCreateTwroleInternal(
  { targetFile, decoOptions, settings: rawSettings, resumeSnapshot, signal, onProgress, onCheckpoint }: RunAutoCreateTwroleOptions,
  diagnostics: AutoCreateDiagnosticsCollector | null
): Promise<AutoCreateTwroleResult> {
  const settings: AutoCreateTwroleSettings = { ...DEFAULT_AUTO_CREATE_TWROLE_SETTINGS, ...rawSettings };
  throwIfAborted(signal);

  const target = diagnostics
    ? await diagnostics.measureAsync('targetLoad', () => loadTargetImage(targetFile, settings))
    : await loadTargetImage(targetFile, settings);
  throwIfAborted(signal);

  const loadSources = () =>
    loadSourceTiles(decoOptions, settings, signal, (done, total) => {
      onProgress?.({
        stage: 'sources',
        step: done,
        total,
        mse: 0,
        active: 0,
        accepted: 0,
        rejected: 0,
        pruned: 0,
        replaced: 0,
        message: 'sources ' + done + '/' + total
      });
    });
  const sourceLoad = diagnostics ? await diagnostics.measureAsync('sourceLoad', loadSources) : await loadSources();

  if (!sourceLoad.sources.length) {
    throw new Error('No usable deco sources were found. Check the current deco palette and atlas PNG assets.');
  }

  const totalSteps = Math.max(1, Math.round(settings.tiles));
  const logEvery = Math.max(1, Math.round(settings.logEvery));
  const exportEvery = Math.round(settings.exportEvery);
  const sourceSignature = sourceSignatureForTiles(sourceLoad.sources);
  const targetSignature = targetSignatureForImage(target);
  const settingsSignature = autoCreateSnapshotSettingsSignature(settings);
  // The loaded source catalog and normalized settings stay fixed for a run.
  // Published checkpoints reuse the exact identities verified at resume.
  const checkpointSignatures = { sourceSignature, settingsSignature };
  const canResume = Boolean(
    resumeSnapshot &&
      hasValidSnapshotState(resumeSnapshot) &&
      resumeSnapshot.version === AUTO_CREATE_SNAPSHOT_VERSION &&
      resumeSnapshot.targetWidth === target.width &&
      resumeSnapshot.targetHeight === target.height &&
      resumeSnapshot.sourceWidth === target.sourceWidth &&
      resumeSnapshot.sourceHeight === target.sourceHeight &&
      resumeSnapshot.sourceCount === sourceLoad.sources.length &&
      resumeSnapshot.sourceSignature === sourceSignature &&
      resumeSnapshot.targetSignature === targetSignature &&
      resumeSnapshot.settingsSignature === settingsSignature &&
      resumeSnapshot.totalSteps === totalSteps &&
      resumeSnapshot.step >= 0 &&
      resumeSnapshot.step <= totalSteps &&
      resumeSnapshot.finalPruneStep <= Math.max(0, Math.round(settings.finalPruneRounds)) &&
      (resumeSnapshot.finalPruneStep === 0 || resumeSnapshot.step === totalSteps)
  );

  const fallbackSeed = settings.seed > 0 ? settings.seed : Math.floor(Date.now() % 2147483647);
  let seed = canResume && resumeSnapshot ? resumeSnapshot.seed : fallbackSeed;
  const wasmExports = await loadAutoCreateWasmExports();
  let rng = new SeededRandom(seed);

  const createEngine = (engineSeed: number, collageRng: SeededRandom): CollageEngine =>
    wasmExports
      ? new WasmCollageEngine(
          wasmExports,
          sourceLoad.sources,
          target.straight,
          target.mask,
          target.placementMask,
          target.width,
          target.height,
          engineSeed,
          settings,
          diagnostics
        )
      : new ColorLearningCollage(
          sourceLoad.sources,
          target.straight,
          target.premult,
          target.mask,
          target.placementMask,
          target.width,
          target.height,
          collageRng,
          settings,
          diagnostics
        );
  const initEngine = (engineSeed: number, collageRng: SeededRandom): CollageEngine =>
    diagnostics ? diagnostics.measure('engineInit', () => createEngine(engineSeed, collageRng)) : createEngine(engineSeed, collageRng);

  let engine: CollageEngine = initEngine(seed, rng);

  // Snapshot restore may throw after the native engine has been created.
  try {
    let didResume = false;
    if (canResume && resumeSnapshot) {
      if (engine.restoreFromSnapshot(resumeSnapshot)) {
        if (engine.kind === 'ts') {
          rng.restore(resumeSnapshot.rngState, resumeSnapshot.rngSpareNormal);
        }
        didResume = true;
      } else {
        engine.destroy?.();
        seed = fallbackSeed;
        rng = new SeededRandom(seed);
        engine = initEngine(seed, rng);
      }
    }

    const buildResultFromTiles = (
      previewDataUrl: string,
      tiles: { decorations: DecorationLayer[]; legacy: AutoCreateTwroleLegacyDecoEntry[] }
    ): AutoCreateTwroleResult => ({
      decorations: tiles.decorations,
      exportJson: { deco: tiles.legacy },
      previewDataUrl,
      targetWidth: target.width,
      targetHeight: target.height,
      sourceWidth: target.sourceWidth,
      sourceHeight: target.sourceHeight,
      sourceCount: sourceLoad.sources.length,
      insertScale: roleExportScaleForTarget(target.width, target.height),
      mse: engine.currentMse(),
      accepted: engine.accepted,
      rejected: engine.rejected,
      pruned: engine.pruned,
      replaced: engine.replaced,
      warnings: sourceLoad.warnings,
      engine: engine.kind
    });
    const renderPreview = (): Promise<string> =>
      diagnostics ? diagnostics.measureAsync('workerPreview', () => engine.previewDataUrl()) : engine.previewDataUrl();
    const createResult = async (): Promise<AutoCreateTwroleResult> => {
      const previewDataUrl = await renderPreview();
      return diagnostics
        ? diagnostics.measure('resultBuild', () => buildResultFromTiles(previewDataUrl, engine.exportResultTiles()))
        : buildResultFromTiles(previewDataUrl, engine.exportResultTiles());
    };

    const makeSnapshot = (snapshotStep: number, finalPruneStep: number, precomputedTiles?: AutoCreateTwroleSnapshot['tiles']) =>
      engine.createSnapshot(
        snapshotStep,
        totalSteps,
        finalPruneStep,
        seed,
        target,
        targetSignature,
        sourceLoad.warnings,
        checkpointSignatures,
        precomputedTiles
      );

    const publishCheckpoint = async (
      stage: AutoCreateTwroleProgressStage,
      progressStep: number,
      progressTotal: number,
      snapshotStep: number,
      finalPruneStep = 0,
      message?: string
    ): Promise<AutoCreateTwroleCheckpoint> => {
      const buildCheckpoint = async (): Promise<AutoCreateTwroleCheckpoint> => {
        const progress = createProgress(engine, stage, progressStep, progressTotal, message, engine.kind);
        const previewDataUrl = await renderPreview();
        const exported = diagnostics ? diagnostics.measure('resultBuild', () => engine.exportCheckpointTiles()) : engine.exportCheckpointTiles();
        const result = buildResultFromTiles(previewDataUrl, exported);
        return {
          progress,
          result,
          snapshot: makeSnapshot(snapshotStep, finalPruneStep, exported.snapshotTiles)
        };
      };
      const checkpoint = diagnostics ? await diagnostics.measureAsync('checkpoint', buildCheckpoint) : await buildCheckpoint();
      diagnostics?.add('checkpointsBuilt');
      onCheckpoint?.(checkpoint);
      return checkpoint;
    };
    const publishStoppedCheckpointWithResult = (
      result: AutoCreateTwroleResult,
      stage: AutoCreateTwroleProgressStage,
      progressStep: number,
      progressTotal: number,
      snapshotStep: number,
      finalPruneStep: number
    ): AutoCreateTwroleCheckpoint => {
      const buildCheckpoint = (): AutoCreateTwroleCheckpoint => ({
        progress: createProgress(engine, stage, progressStep, progressTotal, 'stopped', engine.kind),
        result,
        snapshot: makeSnapshot(snapshotStep, finalPruneStep)
      });
      const checkpoint = diagnostics ? diagnostics.measure('checkpoint', buildCheckpoint) : buildCheckpoint();
      diagnostics?.add('checkpointsBuilt');
      onCheckpoint?.(checkpoint);
      return checkpoint;
    };

    let startStep = 1;
    if (didResume && resumeSnapshot) {
      const restoredStep = Math.min(totalSteps, Math.max(0, Math.round(resumeSnapshot.step)));
      startStep = Math.min(totalSteps + 1, restoredStep + 1);
      onProgress?.(createProgress(engine, 'run', restoredStep, totalSteps, 'resumed', engine.kind));
    }

    const finishRunDiagnostics = diagnostics?.begin('run');
    try {
      for (let step = startStep; step <= totalSteps; step += 1) {
        if (signal?.aborted) {
          const stoppedStep = Math.max(0, step - 1);
          const checkpoint = await publishCheckpoint('run', stoppedStep, totalSteps, stoppedStep, 0, 'stopped');
          throw new AutoCreateTwroleStoppedError({ result: checkpoint.result, checkpoint });
        }

        const didWork = engine.runStep(step, totalSteps);

        if (step === 1 || step % logEvery === 0 || step === totalSteps) {
          onProgress?.(createProgress(engine, 'run', step, totalSteps, didWork ? 'accepted/refined' : 'searched', engine.kind));
          await nextFrame();
        }

        if (exportEvery > 0 && (step === 1 || step % exportEvery === 0 || step === totalSteps)) {
          engine.saveMemory?.();
          await publishCheckpoint('run', step, totalSteps, step, 0, 'checkpoint');
          await nextFrame();
        }
      }
    } finally {
      finishRunDiagnostics?.();
    }

    const finalRounds = Math.max(0, Math.round(settings.finalPruneRounds));
    let completedFinalPruneRounds = didResume && resumeSnapshot ? Math.min(finalRounds, Math.max(0, Math.round(resumeSnapshot.finalPruneStep))) : 0;
    const finishFinalPruneDiagnostics = diagnostics?.begin('finalPrune');
    try {
      if (finalRounds > 0) {
        for (let i = completedFinalPruneRounds; i < finalRounds; i += 1) {
          if (signal?.aborted) {
            const checkpoint = await publishCheckpoint('final', completedFinalPruneRounds, finalRounds, totalSteps, completedFinalPruneRounds, 'stopped');
            throw new AutoCreateTwroleStoppedError({ result: checkpoint.result, checkpoint });
          }
          const pruned = engine.tryPruneOnce();
          if (!pruned) {
            completedFinalPruneRounds = finalRounds;
            break;
          }
          completedFinalPruneRounds = i + 1;
          if (i % 10 === 0) {
            onProgress?.(createProgress(engine, 'final', i + 1, finalRounds, 'final prune', engine.kind));
            await nextFrame();
          }
        }
      }
    } finally {
      finishFinalPruneDiagnostics?.();
    }

    if (signal?.aborted) {
      const checkpoint = await publishCheckpoint('final', completedFinalPruneRounds, finalRounds || 1, totalSteps, completedFinalPruneRounds, 'stopped');
      throw new AutoCreateTwroleStoppedError({ result: checkpoint.result, checkpoint });
    }

    engine.recomputeErrors();
    engine.syncDiagnostics?.();
    engine.saveMemory?.();
    onProgress?.(createProgress(engine, 'final', finalRounds, finalRounds || 1, 'done', engine.kind));

    const result = await createResult();
    if (signal?.aborted) {
      const checkpoint = publishStoppedCheckpointWithResult(result, 'final', finalRounds, finalRounds || 1, totalSteps, finalRounds);
      throw new AutoCreateTwroleStoppedError({ result, checkpoint });
    }
    return result;
  } finally {
    engine.destroy?.();
  }
}
