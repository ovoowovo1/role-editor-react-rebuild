import type { FillResponse } from '../../workers/blackAreaFill.worker';
import { PreviewGate } from './black-fill-v2/previewProof';
import { whiteBaseScore } from './black-fill-v2/whiteVerify';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';
import type { FillSession } from './blackAreaFillWorkerClient';

export function hasRepairableDefects(result: BlackFillV2Result, targetCoverage: number): boolean {
  return (
    result.leakSamples > 0 ||
    (result.visibleColorSamples ?? 0) > 0 ||
    result.exposedSamples > 0 ||
    result.coveredRatio < targetCoverage
  );
}

export function isBetterRepair(candidate: BlackFillV2Result, current: BlackFillV2Result): boolean {
  if (candidate.coveredRatio < current.coveredRatio) return false;
  if (candidate.leakSamples > current.leakSamples) return false;
  const candVisible = candidate.visibleColorSamples ?? candidate.leakSamples;
  const currVisible = current.visibleColorSamples ?? current.leakSamples;
  if (candVisible > currVisible || candidate.exposedSamples > current.exposedSamples) return false;
  return (
    candVisible < currVisible ||
    candidate.leakSamples < current.leakSamples ||
    candidate.exposedSamples < current.exposedSamples ||
    candidate.coveredRatio > current.coveredRatio
  );
}

function resolveSearchWorkerCount(): number {
  const cores =
    typeof navigator === 'object' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 2;
  return Math.max(1, Math.min(4, cores - 2));
}

export function isBetterWhiteResult(
  incoming: BlackFillV2Result,
  current: BlackFillV2Result,
  penalizeColor: boolean,
  isThird = true,
): boolean {
  const scoreOf = (r: BlackFillV2Result) => {
    const base = whiteBaseScore(r.coveredRatio, r.leakRatio, penalizeColor, isThird);
    if (!penalizeColor) return base;
    return base - (isThird ? 0 : 10 * Math.max(0, r.leakRatio - 0.008));
  };
  const inScore = scoreOf(incoming);
  const curScore = scoreOf(current);
  if (inScore > curScore + 1e-6) return true;
  if (Math.abs(inScore - curScore) <= 1e-6) {
    if (incoming.leakRatio < current.leakRatio) return true;
    if (incoming.decorations.length < current.decorations.length && incoming.coveredRatio >= current.coveredRatio) {
      return true;
    }
  }
  return false;
}

export function startCoarseFill(
  request: FillRequest,
  onProgress: (progress: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void,
  awaitingVerifiedPreview?: () => boolean
): FillSession {
  const workerCount = resolveSearchWorkerCount();
  const penalizeWhiteColor =
    request.whiteCamp === 'third' ? request.options.concentrateCyan !== false : true;
  const searchWorkers: (Worker | undefined)[] = new Array(workerCount);
  const workerLayouts = new Array<number>(workerCount).fill(0);
  const workerPasses = new Array<number>(workerCount).fill(0);
  const workerDone = new Array<boolean>(workerCount).fill(false);
  let activeCount = workerCount;
  let searchError: string | null = null;
  let repairWorker: Worker | null = null;
  let lastProgress: BlackFillV2Progress | null = null;
  let best: BlackFillV2Result | null = null;
  let diagnostic: BlackFillV2Progress['diagnostic'];
  let repairedCoverage = -1;
  let closed = false;
  const gate = (request.experimentalV56 || request.experimentalV57)
    ? new PreviewGate(request.options.maxLayerCount ?? 160)
    : null;

  function stopRepair() {
    if (!repairWorker) return;
    repairWorker.terminate();
    repairWorker = null;
  }

  function stopSearchWorkers() {
    for (const w of searchWorkers) w?.terminate();
    searchWorkers.fill(undefined);
  }

  function cancel() {
    closed = true;
    stopRepair();
    stopSearchWorkers();
  }

  function fail(message: string | null) {
    if (closed) return;
    cancel();
    onFailure(message);
  }

  function totalLayouts(): number {
    let sum = 0;
    for (let i = 0; i < workerLayouts.length; i++) sum += workerLayouts[i];
    return sum;
  }

  function maxPass(): number {
    let m = 0;
    for (let i = 0; i < workerPasses.length; i++) if (workerPasses[i] > m) m = workerPasses[i];
    return m;
  }

  function maybeStartRepair(target: BlackFillV2Result) {
    if (closed) return;
    if (!hasRepairableDefects(target, request.options.targetCoverage)) {
      stopRepair();
      return;
    }
    if (target.coveredRatio < 0.6 && target.decorations.length < 8) return;
    // During initial verification, let one repair run instead of repeatedly
    // copying the atlas and restarting it for successive coarse previews.
    if (repairWorker && (awaitingVerifiedPreview?.() || target.coveredRatio <= repairedCoverage)) return;
    stopRepair();
    repairedCoverage = target.coveredRatio;
    let rw: Worker;
    try {
      rw = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      // The usable coarse preview still reaches the verifier.
      return;
    }
    repairWorker = rw;
    function finishRepair() {
      if (repairWorker !== rw) return;
      stopRepair();
      if (best && activeCount > 0 && !closed && awaitingVerifiedPreview?.() && best.coveredRatio > repairedCoverage) {
        maybeStartRepair(best);
      }
    }
    rw.onmessage = ({ data }: MessageEvent<FillResponse>) => {
      if (closed || repairWorker !== rw) return;
      if (data.type === 'error' || data.type === 'done') {
        const candidate = data.type === 'done' ? data.result : null;
        if (!gate && candidate && best && isBetterRepair(candidate, best)) {
          best = candidate;
          if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        }
        finishRepair();
        return;
      }
      const candidate = data.progress.best;
      if (candidate && best && (gate ? gate.publish(candidate, data.proof) : isBetterRepair(candidate, best))) {
        best = candidate;
        diagnostic = data.progress.diagnostic ?? diagnostic;
        if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        if (!hasRepairableDefects(best, request.options.targetCoverage)) stopRepair();
      }
    };
    rw.onerror = rw.onmessageerror = finishRepair;
    try {
      const rgba = request.atlas.rgba.slice();
      rw.postMessage(
        { ...request, mode: 'repair', seedDecorations: target.decorations, atlas: { ...request.atlas, rgba } },
        [rgba.buffer]
      );
    } catch {
      stopRepair();
    }
  }

  function finishWorker(idx: number) {
    if (closed || workerDone[idx]) return;
    workerDone[idx] = true;
    activeCount -= 1;
    searchWorkers[idx]?.terminate();
    searchWorkers[idx] = undefined;
  }

  function finishSearchIfIdle() {
    if (activeCount !== 0) return;
    if (!best) fail(searchError);
  }

  function handleWorkerError(idx: number, message: string | null) {
    if (closed || workerDone[idx]) return;
    searchError = message || searchError;
    finishWorker(idx);
    finishSearchIfIdle();
  }

  let startError: unknown;
  for (let i = 0; i < workerCount; i++) {
    try {
      const w = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
      searchWorkers[i] = w;
      w.onmessage = ({ data }: MessageEvent<FillResponse>) => {
        if (closed || workerDone[i]) return;
        if (data.type === 'error') {
          handleWorkerError(i, data.message);
          return;
        }
        if (data.type === 'done') {
          finishWorker(i);
          if (
            data.result &&
            !gate &&
            (!best ||
              (request.whiteCamp
                ? isBetterWhiteResult(data.result, best, penalizeWhiteColor, request.whiteCamp === 'third')
                : data.result.coveredRatio > best.coveredRatio || isBetterRepair(data.result, best)))
          ) {
            best = data.result;
            diagnostic = undefined;
            lastProgress = {
              phase: 'verify', elapsedMs: 0, ...lastProgress,
              layouts: totalLayouts(), pass: maxPass(), best, diagnostic
            };
            onProgress(lastProgress);
          }
          finishSearchIfIdle();
          return;
        }
        workerLayouts[i] = data.progress.layouts;
        workerPasses[i] = data.progress.pass;
        const incoming = data.progress.best;
        // White workers rank verified previews by purity + coverage.
        // A cleaner result can replace a higher-coverage dirty frame.
        const accept = incoming && (request.whiteCamp
          ? !best || workerCount === 1 || isBetterWhiteResult(incoming, best, penalizeWhiteColor, request.whiteCamp === 'third')
          : (gate
            ? gate.publish(incoming, data.proof)
            : !best || incoming.coveredRatio > best.coveredRatio || isBetterRepair(incoming, best)));
        if (accept) {
          best = incoming;
          diagnostic = data.progress.diagnostic ?? diagnostic;
          if (!request.whiteCamp) maybeStartRepair(best);
        } else if (!best || (!request.whiteCamp && !gate && workerCount === 1)) {
          diagnostic = data.progress.diagnostic ?? diagnostic;
        }
        lastProgress = {
          ...data.progress,
          layouts: totalLayouts(),
          pass: maxPass(),
          best,
          diagnostic
        };
        onProgress(lastProgress);
      };
      w.onmessageerror = () => handleWorkerError(i, 'Cannot decode search worker response.');
      w.onerror = event => handleWorkerError(i, event.message);
      const rgba = request.atlas.rgba.slice();
      w.postMessage(
        { ...request, mode: 'search', searchOffset: i, searchStride: workerCount, atlas: { ...request.atlas, rgba } },
        [rgba.buffer]
      );
    } catch (error) {
      startError ??= error;
      searchError ??= error instanceof Error ? error.message : String(error);
      finishWorker(i);
    }
  }
  if (activeCount === 0) {
    cancel();
    throw startError;
  }
  return {
    cancel,
    stopAndApply() {
      if (closed || !best) return null;
      cancel();
      return best;
    }
  };
}
