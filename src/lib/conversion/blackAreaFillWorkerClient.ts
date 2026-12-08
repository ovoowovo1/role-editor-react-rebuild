import {
  BLACK_AREA_FILL_STRATEGIES,
  type BlackAreaFillDraft,
  type BlackAreaFillOptions,
  type BlackAreaFillStrategyId,
  type BlackAreaFillStrategySnapshot
} from '../../types/blackAreaFill';
import type { PartOption } from '../../types/role';
import type { DecodedAtlasRgba } from './blackAreaFillMaterials';
import {
  compareBlackAreaFillCandidates,
  generateBlackAreaFillDecos,
  type BlackAreaFillProgress,
  type BlackAreaFillResult
} from './blackAreaFillToDeco';
import type {
  BlackAreaFillWorkerRequest,
  BlackAreaFillWorkerResponse
} from '../../workers/blackAreaFill.worker';

export interface BlackAreaFillSessionHandle {
  promise: Promise<BlackAreaFillResult>;
  skipToOptimize(): void;
  stopAndApply(): void;
  cancel(): void;
}

export interface StartBlackAreaFillSessionOptions extends BlackAreaFillOptions {
  strategy?: BlackAreaFillStrategyId;
  onProgress?: (progress: BlackAreaFillProgress) => void;
  maxOptimizeRounds?: number;
  maxOptimizeMs?: number;
}

export interface BlackAreaFillPortfolioUpdate {
  snapshots: Record<BlackAreaFillStrategyId, BlackAreaFillStrategySnapshot>;
  championId: BlackAreaFillStrategyId | null;
}

export interface BlackAreaFillPortfolioHandle {
  skipToOptimize(strategy?: BlackAreaFillStrategyId): void;
  stopAndApply(strategy?: BlackAreaFillStrategyId): Promise<BlackAreaFillResult>;
  cancelAll(): void;
}

export interface StartBlackAreaFillPortfolioOptions extends BlackAreaFillOptions {
  onUpdate?: (update: BlackAreaFillPortfolioUpdate) => void;
  maxOptimizeRounds?: number;
  maxOptimizeMs?: number;
}

const MIN_HEARTBEAT_INTERVAL_MS = 120;
let runCounter = 0;

function makeRunId(): string {
  runCounter += 1;
  return `black_fill_${Date.now().toString(36)}_${runCounter.toString(36)}`;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function createInitialSnapshot(
  strategy: BlackAreaFillStrategyId,
  targetCoverage: number
): BlackAreaFillStrategySnapshot {
  return {
    strategy,
    phase: 'cover',
    layerCount: 0,
    phase1LayerCount: null,
    phase1Saturated: false,
    bestLayerCount: 0,
    coveredRatio: 0,
    targetCoverage,
    outsideSpillPixels: 0,
    nonBlackLeakPixels: 0,
    elapsedMs: 0,
    trials: 0,
    lastImprovementMs: 0,
    decorations: [],
    preview: null,
    done: false,
    error: null
  };
}

export function startBlackAreaFillSession(
  draft: BlackAreaFillDraft,
  decoOptions: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  options: StartBlackAreaFillSessionOptions
): BlackAreaFillSessionHandle {
  const strategy: BlackAreaFillStrategyId = options.strategy ?? 'edge-flush';

  if (typeof Worker === 'undefined') {
    const controller = new AbortController();
    let stopAndApplyFlag = false;
    let skipToOptimizeFlag = false;
    const promise = generateBlackAreaFillDecos(draft, decoOptions, atlas, {
      strategy,
      blackThreshold: options.blackThreshold,
      targetCoverage: options.targetCoverage,
      positionRange: options.positionRange,
      maxOptimizeRounds: options.maxOptimizeRounds,
      maxOptimizeMs: options.maxOptimizeMs,
      signal: controller.signal,
      shouldStopAndApply: () => stopAndApplyFlag,
      shouldSkipToOptimize: () => skipToOptimizeFlag,
      onProgress: options.onProgress,
      asyncYield: true
    });
    return {
      promise,
      skipToOptimize: () => {
        skipToOptimizeFlag = true;
      },
      stopAndApply: () => {
        stopAndApplyFlag = true;
      },
      cancel: () => {
        stopAndApplyFlag = false;
        controller.abort();
      }
    };
  }

  const id = makeRunId();
  const worker = new Worker(
    new URL('../../workers/blackAreaFill.worker.ts', import.meta.url),
    { type: 'module' }
  );

  let settled = false;
  let lastHeartbeatAt = 0;
  let lastPhase: BlackAreaFillProgress['phase'] | null = null;

  const cleanup = () => {
    worker.terminate();
  };

  let resolvePromise!: (result: BlackAreaFillResult) => void;
  let rejectPromise!: (err: Error) => void;

  const promise = new Promise<BlackAreaFillResult>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const finishResolve = (result: BlackAreaFillResult) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(result);
  };

  const finishReject = (err: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectPromise(err);
  };

  worker.addEventListener('message', (event: MessageEvent<BlackAreaFillWorkerResponse>) => {
    const msg = event.data;
    if (!msg || msg.id !== id) return;

    if (msg.type === 'progress') {
      const progress = msg.progress;
      const isImportant =
        progress.phase !== lastPhase ||
        Boolean(progress.decorations) ||
        Boolean(progress.preview);
      const now = nowMs();
      if (isImportant || now - lastHeartbeatAt >= MIN_HEARTBEAT_INTERVAL_MS) {
        lastPhase = progress.phase;
        lastHeartbeatAt = now;
        options.onProgress?.(progress);
      }
      return;
    }

    if (msg.type === 'done') {
      finishResolve(msg.result);
      return;
    }

    if (msg.type === 'error') {
      finishReject(new Error(msg.message || 'Black area fill worker failed.'));
    }
  });

  worker.addEventListener('error', (event) => {
    finishReject(new Error(event.message || 'Black area fill worker crashed.'));
  });

  // Clone atlas.rgba before transferring so the main-thread cached RGBA buffer stays intact.
  const rgbaCopy = new Uint8Array(atlas.rgba);
  const startMsg: BlackAreaFillWorkerRequest = {
    type: 'start',
    id,
    draft,
    decoOptions: [...decoOptions],
    atlas: {
      width: atlas.width,
      height: atlas.height,
      rgba: rgbaCopy
    },
    options: {
      strategy,
      blackThreshold: options.blackThreshold,
      targetCoverage: options.targetCoverage,
      positionRange: options.positionRange,
      maxOptimizeRounds: options.maxOptimizeRounds,
      maxOptimizeMs: options.maxOptimizeMs
    }
  };
  worker.postMessage(startMsg, [rgbaCopy.buffer]);

  return {
    promise,
    skipToOptimize: () => {
      if (settled) return;
      worker.postMessage({ type: 'skipToOptimize', id } satisfies BlackAreaFillWorkerRequest);
    },
    stopAndApply: () => {
      if (settled) return;
      worker.postMessage({ type: 'stopAndApply', id } satisfies BlackAreaFillWorkerRequest);
    },
    cancel: () => {
      if (settled) return;
      try {
        worker.postMessage({ type: 'cancel', id } satisfies BlackAreaFillWorkerRequest);
      } catch {
        // Ignore postMessage failure on already-closing worker.
      }
      finishResolve({
        strategy,
        decorations: [],
        coveredRatio: 0,
        targetPixels: 0,
        coveredPixels: 0,
        outsideSpillPixels: 0,
        nonBlackLeakPixels: 0,
        phase1LayerCount: 0,
        phase1Saturated: false,
        trials: 0,
        elapsedMs: 0,
        preview: null,
        cancelled: true,
        warnings: []
      });
    }
  };
}

function pickChampion(
  snapshots: Record<BlackAreaFillStrategyId, BlackAreaFillStrategySnapshot>,
  targetCoverage: number
): BlackAreaFillStrategyId | null {
  let champion: BlackAreaFillStrategyId | null = null;
  for (const id of BLACK_AREA_FILL_STRATEGIES) {
    const snap = snapshots[id];
    if (snap.bestLayerCount <= 0) continue;
    if (!champion) {
      champion = id;
      continue;
    }
    if (compareBlackAreaFillCandidates(snap, snapshots[champion], targetCoverage) < 0) {
      champion = id;
    }
  }
  return champion;
}

/**
 * Spawns all 4 complementary strategies in parallel Web Workers, tracks per-strategy
 * live previews & metrics, automatically ranks the Champion, and allows stopping &
 * applying either the Champion or any user-selected strategy tile.
 */
export function startBlackAreaFillPortfolioSession(
  draft: BlackAreaFillDraft,
  decoOptions: readonly PartOption[],
  atlas: DecodedAtlasRgba,
  options: StartBlackAreaFillPortfolioOptions
): BlackAreaFillPortfolioHandle {
  const snapshots: Record<BlackAreaFillStrategyId, BlackAreaFillStrategySnapshot> = {
    'edge-flush': createInitialSnapshot('edge-flush', options.targetCoverage),
    'block-tiling': createInitialSnapshot('block-tiling', options.targetCoverage),
    'outside-in': createInitialSnapshot('outside-in', options.targetCoverage),
    'wavefront-lns': createInitialSnapshot('wavefront-lns', options.targetCoverage)
  };
  const settledResults: Partial<Record<BlackAreaFillStrategyId, BlackAreaFillResult>> = {};
  const sessions: Partial<Record<BlackAreaFillStrategyId, BlackAreaFillSessionHandle>> = {};
  let championId: BlackAreaFillStrategyId | null = null;
  let closed = false;

  const notify = () => {
    if (closed) return;
    championId = pickChampion(snapshots, options.targetCoverage);
    options.onUpdate?.({
      snapshots: {
        'edge-flush': snapshots['edge-flush'],
        'block-tiling': snapshots['block-tiling'],
        'outside-in': snapshots['outside-in'],
        'wavefront-lns': snapshots['wavefront-lns']
      },
      championId
    });
  };

  for (const strategy of BLACK_AREA_FILL_STRATEGIES) {
    const handle = startBlackAreaFillSession(draft, decoOptions, atlas, {
      strategy,
      blackThreshold: options.blackThreshold,
      targetCoverage: options.targetCoverage,
      positionRange: options.positionRange,
      maxOptimizeRounds: options.maxOptimizeRounds,
      maxOptimizeMs: options.maxOptimizeMs,
      onProgress: (progress) => {
        const prev = snapshots[strategy];
        snapshots[strategy] = {
          ...prev,
          phase: progress.phase,
          layerCount: progress.layerCount,
          phase1LayerCount: progress.phase1LayerCount,
          phase1Saturated: progress.phase1Saturated,
          bestLayerCount: progress.bestLayerCount,
          coveredRatio: progress.coveredRatio,
          outsideSpillPixels: progress.outsideSpillPixels,
          nonBlackLeakPixels: progress.nonBlackLeakPixels,
          elapsedMs: progress.elapsedMs,
          trials: progress.trials,
          lastImprovementMs: progress.lastImprovementMs,
          decorations: progress.decorations ?? prev.decorations,
          preview: progress.preview ?? prev.preview
        };
        notify();
      }
    });
    sessions[strategy] = handle;

    void handle.promise
      .then((result) => {
        settledResults[strategy] = result;
        const prev = snapshots[strategy];
        if (!result.cancelled) {
          snapshots[strategy] = {
            ...prev,
            bestLayerCount: result.decorations.length,
            layerCount: result.decorations.length,
            phase1LayerCount: result.phase1LayerCount,
            phase1Saturated: result.phase1Saturated,
            coveredRatio: result.coveredRatio,
            outsideSpillPixels: result.outsideSpillPixels,
            nonBlackLeakPixels: result.nonBlackLeakPixels,
            elapsedMs: result.elapsedMs,
            trials: result.trials,
            decorations: result.decorations,
            preview: result.preview ?? prev.preview,
            done: true
          };
          notify();
        }
      })
      .catch((err) => {
        const prev = snapshots[strategy];
        snapshots[strategy] = {
          ...prev,
          done: true,
          error: err instanceof Error ? err.message : String(err)
        };
        notify();
      });
  }

  // Emit initial empty 2x2 grid state immediately.
  notify();

  return {
    skipToOptimize: (strategy?: BlackAreaFillStrategyId) => {
      if (closed) return;
      if (strategy) {
        sessions[strategy]?.skipToOptimize();
        return;
      }
      for (const id of BLACK_AREA_FILL_STRATEGIES) {
        sessions[id]?.skipToOptimize();
      }
    },
    stopAndApply: async (strategy?: BlackAreaFillStrategyId): Promise<BlackAreaFillResult> => {
      const target: BlackAreaFillStrategyId = strategy ?? championId ?? 'edge-flush';
      closed = true;

      for (const id of BLACK_AREA_FILL_STRATEGIES) {
        if (id !== target) {
          sessions[id]?.cancel();
        }
      }

      const cached = settledResults[target];
      if (cached && !cached.cancelled) {
        return cached;
      }

      const targetSession = sessions[target];
      if (!targetSession) {
        return {
          strategy: target,
          decorations: [],
          coveredRatio: 0,
          targetPixels: 0,
          coveredPixels: 0,
          outsideSpillPixels: 0,
          nonBlackLeakPixels: 0,
          phase1LayerCount: 0,
          phase1Saturated: false,
          trials: 0,
          elapsedMs: 0,
          preview: null,
          cancelled: true,
          warnings: []
        };
      }

      targetSession.stopAndApply();
      return targetSession.promise;
    },
    cancelAll: () => {
      if (closed) return;
      closed = true;
      for (const id of BLACK_AREA_FILL_STRATEGIES) {
        sessions[id]?.cancel();
      }
    }
  };
}
