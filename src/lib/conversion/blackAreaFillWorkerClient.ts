import type { FillResponse } from '../../workers/blackAreaFill.worker';
import {PreviewGate} from './black-fill-v2/previewProof';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';

export interface FillSession {
  cancel(): void;
  stopAndApply(): BlackFillV2Result | null;
}

function hasRepairableDefects(result: BlackFillV2Result, targetCoverage: number): boolean {
  return (
    result.leakSamples > 0 ||
    (result.visibleColorSamples ?? 0) > 0 ||
    result.exposedSamples > 0 ||
    result.coveredRatio < targetCoverage
  );
}

function isBetterRepair(candidate: BlackFillV2Result, current: BlackFillV2Result): boolean {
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

export function startBlackFillV2(
  request: FillRequest,
  onProgress: (progress: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void
): FillSession {
  const workerCount = resolveSearchWorkerCount();
  const searchWorkers: Worker[] = [];
  const workerLayouts = new Array<number>(workerCount).fill(0);
  const workerPasses = new Array<number>(workerCount).fill(0);
  const workerDone = new Array<boolean>(workerCount).fill(false);
  let activeCount = workerCount;
  let failedCount = 0;
  let repairWorker: Worker | null = null;
  let lastProgress: BlackFillV2Progress | null = null;
  let best: BlackFillV2Result | null = null;
  let diagnostic: BlackFillV2Progress['diagnostic'];
  let repairedCoverage = -1;
  let closed = false;
  const gate=(request.experimentalV56||request.experimentalV57)?new PreviewGate(request.options.maxLayerCount??160):null;

  function stopRepair() {
    if (!repairWorker) return;
    repairWorker.terminate();
    repairWorker = null;
  }

  function stopSearchWorkers() {
    for (const w of searchWorkers) w.terminate();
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
    if (repairWorker && target.coveredRatio <= repairedCoverage) return;
    stopRepair();
    repairedCoverage = target.coveredRatio;
    const rw = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
    repairWorker = rw;
    rw.onmessage = ({ data }: MessageEvent<FillResponse>) => {
      if (closed || repairWorker !== rw) return;
      if (data.type === 'error' || data.type === 'done') {
        const candidate = data.type === 'done' ? data.result : null;
        if (!gate && candidate && best && isBetterRepair(candidate, best)) {
          best = candidate;
          if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        }
        stopRepair();
        return;
      }
      const candidate = data.progress.best;
      if (candidate && best && (gate?gate.publish(candidate,data.proof):isBetterRepair(candidate, best))) {
        best = candidate;
        diagnostic = data.progress.diagnostic ?? diagnostic;
        if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        if (!hasRepairableDefects(best, request.options.targetCoverage)) stopRepair();
      }
    };
    rw.onerror = () => {
      if (repairWorker === rw) stopRepair();
    };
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

  function handleWorkerError(idx: number, message: string | null) {
    if (closed || workerDone[idx]) return;
    workerDone[idx] = true;
    activeCount -= 1;
    failedCount += 1;
    searchWorkers[idx]?.terminate();
    if (failedCount >= workerCount && !best) {
      fail(message);
    } else if (activeCount <= 0) {
      stopRepair();
    }
  }

  try {
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
      searchWorkers.push(w);
      w.onmessage = ({ data }: MessageEvent<FillResponse>) => {
        if (closed || workerDone[i]) return;
        if (data.type === 'error') {
          handleWorkerError(i, data.message);
          return;
        }
        if (data.type === 'done') {
          workerDone[i] = true;
          activeCount -= 1;
          if (data.result && !gate && (!best || data.result.coveredRatio > best.coveredRatio || isBetterRepair(data.result, best))) {
            best = data.result;
          }
          w.terminate();
          if (activeCount <= 0) {
            stopRepair();
            if (!best) fail(null);
          }
          return;
        }
        workerLayouts[i] = data.progress.layouts;
        workerPasses[i] = data.progress.pass;
        const incoming = data.progress.best;
        if (incoming && (gate?gate.publish(incoming,data.proof):(!best || incoming.coveredRatio > best.coveredRatio || isBetterRepair(incoming, best)))) {
          best = incoming;
          diagnostic = data.progress.diagnostic ?? diagnostic;
          maybeStartRepair(best);
        } else if (!gate || !best) {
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
      w.onerror = event => handleWorkerError(i, event.message);
      const rgba = request.atlas.rgba.slice();
      w.postMessage(
        { ...request, mode: 'search', searchOffset: i, searchStride: workerCount, atlas: { ...request.atlas, rgba } },
        [rgba.buffer]
      );
    }
  } catch (error) {
    if (searchWorkers.length === 0) {
      cancel();
      throw error;
    }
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
