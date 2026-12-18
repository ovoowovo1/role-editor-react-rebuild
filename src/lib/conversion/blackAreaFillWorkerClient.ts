import type { FillResponse } from '../../workers/blackAreaFill.worker';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';

export interface FillSession {
  cancel(): void;
  stopAndApply(): BlackFillV2Result | null;
}

function hasRepairableDefects(result: BlackFillV2Result): boolean {
  return result.leakSamples > 0 || (result.visibleColorSamples ?? 0) > 0 || result.exposedSamples > 0;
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

export function startBlackFillV2(
  request: FillRequest,
  onProgress: (progress: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void
): FillSession {
  const worker = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
  let repairWorker: Worker | null = null;
  let lastProgress: BlackFillV2Progress | null = null;
  let best: BlackFillV2Result | null = null;
  let diagnostic: BlackFillV2Progress['diagnostic'];
  let repairedCoverage = -1;
  let closed = false;

  function stopRepair() {
    if (!repairWorker) return;
    repairWorker.terminate();
    repairWorker = null;
  }

  function cancel() {
    closed = true;
    stopRepair();
    worker.terminate();
  }

  function fail(message: string | null) {
    if (closed) return;
    cancel();
    onFailure(message);
  }

  function maybeStartRepair(target: BlackFillV2Result) {
    if (closed) return;
    if (!hasRepairableDefects(target)) {
      stopRepair();
      return;
    }
    if (target.coveredRatio < 0.85) return;
    if (repairWorker && target.coveredRatio <= repairedCoverage) return;
    stopRepair();
    repairedCoverage = target.coveredRatio;
    const rw = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
    repairWorker = rw;
    rw.onmessage = ({ data }: MessageEvent<FillResponse>) => {
      if (closed || repairWorker !== rw) return;
      if (data.type === 'error' || data.type === 'done') {
        const candidate = data.type === 'done' ? data.result : null;
        if (candidate && best && isBetterRepair(candidate, best)) {
          best = candidate;
          if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        }
        stopRepair();
        return;
      }
      const candidate = data.progress.best;
      if (candidate && best && isBetterRepair(candidate, best)) {
        best = candidate;
        diagnostic = data.progress.diagnostic ?? diagnostic;
        if (lastProgress) onProgress({ ...lastProgress, best, diagnostic });
        if (!hasRepairableDefects(best)) stopRepair();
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

  worker.onmessage = ({ data }: MessageEvent<FillResponse>) => {
    if (closed) return;
    if (data.type === 'error') return fail(data.message);
    if (data.type === 'done') {
      if (!data.result) return fail(null);
      if (!best || data.result.coveredRatio >= best.coveredRatio) best = data.result;
      stopRepair();
      worker.terminate();
      return;
    }
    const incoming = data.progress.best;
    if (incoming && (!best || incoming.coveredRatio > best.coveredRatio || isBetterRepair(incoming, best))) {
      best = incoming;
      diagnostic = data.progress.diagnostic ?? diagnostic;
      maybeStartRepair(best);
    } else {
      diagnostic = data.progress.diagnostic ?? diagnostic;
    }
    lastProgress = { ...data.progress, best, diagnostic };
    onProgress(lastProgress);
  };
  worker.onerror = event => fail(event.message);
  try {
    const rgba = request.atlas.rgba.slice();
    worker.postMessage({ ...request, mode: 'search', atlas: { ...request.atlas, rgba } }, [rgba.buffer]);
  } catch (error) {
    cancel();
    throw error;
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
